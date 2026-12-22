import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startHarness } from '../../scripts/dsh-harness.mts';
import { one } from '../../skills/autoskill/app/autoskill/database.mts';
import { read as readEvidence } from '../../skills/autoskill/app/autoskill/failure-context.mts';
import { contentHash } from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import * as taskReports from '../../skills/autoskill/app/autoskill/task-reports.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

interface ToolCallResponse {
  isError: boolean;
  text: string;
  value?: unknown;
}

interface DiscoveredControl {
  label: string;
  in_frame?: boolean;
  draggable?: boolean;
}

interface SavedPathEntry {
  case_id: string;
  route: string;
}

interface GeneratedScenario {
  feature_id: string;
  scenario_id: string;
}

interface GeneratedCase {
  case_id: string;
  scenario_id: string;
}

interface NextBatchItem {
  feature_id: string;
}

interface ToolJsonResult {
  identity: { project_id: string };
  data: {
    summary: {
      visible_count: number;
      iframe_count: number;
      features: number;
      published_cases: number;
    };
    metrics: { boundary_coverage: number };
    next_batch: NextBatchItem[];
    scenarios: GeneratedScenario[];
    cases: GeneratedCase[];
    validation: { ok: boolean };
    ready: boolean;
    batch_ready: boolean;
    batch_approved: boolean;
    approved: boolean;
    design_gate: { passed: boolean };
    design_gate_passed: boolean | null;
    full_gate_passed: boolean | null;
    gate_scope: string;
    lifecycle: { phase: string };
    design_version: number;
    published_ids: string[];
    visible_controls: DiscoveredControl[];
    saved_paths: SavedPathEntry[];
    run_id?: string;
    run?: { id?: string };
    status: string;
    report_id: string;
    incomplete_reasons: string[];
  };
  request_state?: string;
  error?: unknown;
}

function parseJsonResult(res: ToolCallResponse): ToolJsonResult {
  assert.equal(res.isError, false, `Unexpected tool error: ${res.text}`);
  if (res.value) {
    const val = res.value as ToolJsonResult;
    if (val.request_state === 'failed') throw new Error(`Task failed: ${JSON.stringify(val.error)}`);
    return val;
  }
  const idx = res.text.indexOf('\n[');
  return JSON.parse(idx > 0 ? res.text.slice(0, idx) : res.text) as ToolJsonResult;
}

async function startUpgradeArena() {
  const state = { healButtonId: 'btn-v1' };
  const { url: baseUrl, close } = await startHttpServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

    if (u.pathname === '/auto-design.html') {
      res.end(`<!doctype html><html><body>
        <h1>智能配额配置</h1>
        <label for="quota">配额上限</label>
        <input id="quota" name="quota" type="number" min="1" max="10" required value="5" />
        <label for="plan-tier">套餐档位</label>
        <select id="plan-tier" name="plan_tier">
          <option value="basic">基础版</option>
          <option value="pro">旗舰版</option>
        </select>
        <label><input id="auto-renew" name="auto_renew" type="checkbox" />自动续费</label>
        <button id="save-quota" type="button">保存配置</button>
        <p id="quota-msg">待提交</p>
        <script>
          document.getElementById('save-quota').addEventListener('click', () => {
            const v = Number(document.getElementById('quota').value);
            const msg = (Number.isFinite(v) && v >= 1 && v <= 10) ? ('保存成功:' + v) : '配额越界拒绝';
            document.getElementById('quota-msg').textContent = msg;
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/home.html') {
      res.end(`<!doctype html><html><body>
        <h1>门户首页</h1>
        <button id="go-deep" type="button">进入核销中心</button>
        <script>
          document.getElementById('go-deep').addEventListener('click', () => {
            sessionStorage.setItem('nav_unlocked', '1');
            location.href = '/deep.html';
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/deep.html') {
      res.end(`<!doctype html><html><body>
        <h1 id="deep-ready">核销中心</h1>
        <label for="voucher">核销码</label>
        <input id="voucher" type="text" />
        <button id="submit-deep" type="button">立即核销</button>
        <p id="deep-result">等待核销</p>
        <script>
          document.getElementById('submit-deep').addEventListener('click', () => {
            const ok = sessionStorage.getItem('nav_unlocked') === '1';
            const val = document.getElementById('voucher').value;
            document.getElementById('deep-result').textContent = ok ? ('核销通过:' + val) : '缺少前置导航';
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/frameset.html') {
      res.end(`<!doctype html><html>
        <frameset cols="35%,65%">
          <frame id="left-frame" name="navFrame" src="/frame-left.html" />
          <frame id="right-frame" name="workFrame" src="/frame-right.html" />
        </frameset>
      </html>`);
      return;
    }

    if (u.pathname === '/frame-left.html') {
      res.end(`<!doctype html><html><body>
        <button id="nav-item-a" type="button">子帧菜单A</button>
      </body></html>`);
      return;
    }

    if (u.pathname === '/frame-right.html') {
      res.end(`<!doctype html><html><body>
        <label for="frame-input">子帧输入</label>
        <input id="frame-input" type="text" />
      </body></html>`);
      return;
    }

    if (u.pathname === '/drag-icons.html') {
      res.end(`<!doctype html><html><body>
        <img id="drag-badge" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" draggable="true" style="width:48px;height:48px;border:1px solid #333;display:block;" />
        <img id="icon-trash" src="/icons/delete-row.svg" onclick="document.getElementById('drag-status').textContent='图标已点击'" style="width:32px;height:32px;cursor:pointer;display:block;margin-top:12px;" />
        <div id="drop-zone" style="width:160px;height:90px;border:2px dashed #555;margin-top:20px;">放置区</div>
        <p id="drag-status">未拖拽</p>
        <script>
          const src = document.getElementById('drag-badge');
          const dst = document.getElementById('drop-zone');
          let dragging = false;
          src.addEventListener('dragstart', () => { dragging = true; });
          src.addEventListener('mousedown', () => { dragging = true; });
          dst.addEventListener('dragover', (e) => { e.preventDefault(); });
          dst.addEventListener('drop', (e) => {
            e.preventDefault();
            document.getElementById('drag-status').textContent = '拖拽完成';
          });
          dst.addEventListener('mouseup', () => {
            if (dragging) document.getElementById('drag-status').textContent = '拖拽完成';
          });
        </script>
      </body></html>`);
      return;
    }

    if (u.pathname === '/heal.html') {
      res.end(`<!doctype html><html><body>
        <h1>定位器自愈靶场</h1>
        <button id="${state.healButtonId}" type="button">确认核销入账</button>
        <p id="heal-out">未执行</p>
        <script>
          document.getElementById('${state.healButtonId}').addEventListener('click', () => {
            document.getElementById('heal-out').textContent = '核销入账完成';
          });
        </script>
      </body></html>`);
      return;
    }

    res.end('<!doctype html><html><body>OK</body></html>');
  });

  return { state, baseUrl, close };
}

void describe('DSH Intelligence Upgrades 1-5', { concurrency: true }, () => {
  let site: Awaited<ReturnType<typeof startUpgradeArena>>;

  before(async () => {
    site = await startUpgradeArena();
  });

  after(async () => {
    await site?.close();
  });

  void test('Upgrades 1, 2 & 4: zero-friction design.generate -> design.review(freeze), multi-agent lease claims, real published_cases count & single-case multi-scenario covers', browserTest, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-upg-124-'));
  const harness = await startHarness({
    workspace,
    sessionId: 'dsh-upg-main',
    agentId: 'agent-alpha',
    env: {
      AUTOSKILL_BROWSER: 'system',
      AUTOSKILL_CHROMIUM: executablePath,
      AUTOSKILL_HEADED: '0',
    },
  });

  try {
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/auto-design.html`],
    }));
    const disc = parseJsonResult(await harness.call('autoskill_browser', {
      args: ['discover'],
    }));
    assert.ok(disc.data.summary.visible_count >= 4);

    const scan = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'inventory.scan',
      request_id: 'upg-scan-1',
      payload: {
        url: `${site.baseUrl}/auto-design.html`,
        title: '智能配额配置',
        module: '配额中心',
        visible_controls: [
          { feature_id: 'feat-quota', tag: 'input', role: 'spinbutton', label: '配额上限', selector: '#quota', constraints: { required: true, min: 1, max: 10, step: 1 } },
          { feature_id: 'feat-tier', tag: 'select', role: 'combobox', label: '套餐档位', selector: '#plan-tier', options: [{ value: 'basic', label: '基础版' }, { value: 'pro', label: '旗舰版' }] },
          { feature_id: 'feat-renew', tag: 'input', role: 'checkbox', label: '自动续费', selector: '#auto-renew' },
          { feature_id: 'feat-save', tag: 'button', role: 'button', label: '保存配置', selector: '#save-quota' },
        ],
      },
    }));
    const projectId = scan.identity.project_id;
    assert.equal(scan.data.summary.features, 4);

    const claimAlpha = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'inventory.next',
      request_id: 'claim-alpha-1',
      payload: { project_id: projectId, limit: 2 },
    }, { agentId: 'agent-alpha', sessionId: 'dsh-upg-main' }));

    const claimBeta = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'inventory.next',
      request_id: 'claim-beta-1',
      payload: { project_id: projectId, limit: 2 },
    }, { agentId: 'agent-beta', sessionId: 'dsh-upg-peer' }));

    const alphaIds = claimAlpha.data.next_batch.map((f) => f.feature_id);
    const betaIds = claimBeta.data.next_batch.map((f) => f.feature_id);
    assert.equal(alphaIds.length, 2);
    assert.equal(betaIds.length, 2);
    assert.equal(alphaIds.filter((id) => betaIds.includes(id)).length, 0);

    const claimAlphaRepeat = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'inventory.next',
      request_id: 'claim-alpha-repeat',
      payload: { project_id: projectId, limit: 2 },
    }, { agentId: 'agent-alpha', sessionId: 'dsh-upg-main' }));
    assert.deepEqual(claimAlphaRepeat.data.next_batch.map((f) => f.feature_id), alphaIds);

    const gen = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'design.generate',
      request_id: 'upg-gen-1',
      payload: {},
    }));
    assert.ok(gen.data.scenarios.length >= 10);
    assert.equal(gen.data.validation.ok, true);

    const rev = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'upg-rev-1',
      payload: { freeze: true, full: true },
    }));
    assert.equal(rev.data.ready, true);
    assert.equal(rev.data.batch_ready, true);
    assert.equal(rev.data.batch_approved, true);
    assert.equal(rev.data.approved, true);
    assert.equal(rev.data.design_gate.passed, true);
    assert.equal(rev.data.design_gate_passed, true);
    assert.equal(rev.data.full_gate_passed, true);
    assert.equal(rev.data.gate_scope, 'full');
    assert.equal(rev.data.lifecycle.phase, 'READY');
    assert.equal(rev.data.design_version, 1);

    const quotaScenarios = gen.data.scenarios
      .filter((s) => String(s.feature_id).toUpperCase().includes('FEAT_QUOTA'))
      .map((s) => s.scenario_id);
    assert.ok(quotaScenarios.length >= 3);
    const firstQuotaCase = gen.data.cases.find((c) => quotaScenarios.includes(c.scenario_id));
    assert.ok(firstQuotaCase);

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['fill', 'css=#quota', '1'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#save-quota'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#quota-msg', '保存成功:1'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['fill', 'css=#quota', '10'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#save-quota'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#quota-msg', '保存成功:10'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['fill', 'css=#quota', '0'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#save-quota'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#quota-msg', '配额越界拒绝'],
    }));

    const sub = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'upg-sub-1',
      payload: {
        no_login: true,
        plan: firstQuotaCase.case_id,
        feature_id: 'feat-quota',
        covers: quotaScenarios,
        module: '配额中心',
        title: '验证配额正常值与上下边界值综合校验',
        steps: ['1. 输入最小值 1、最大值 10 与越界值 0 依次保存'],
        expected: ['1. 合法边界保存成功，越界值被拒绝'],
      },
    }));
    assert.equal(sub.data.published_ids.length, 1);

    const statusRaw = await harness.call('autoskill_task', {
      operation: 'coverage.status',
      request_id: 'upg-cov-peer',
      payload: { project_id: projectId, full: true },
    }, { agentId: 'agent-beta', sessionId: 'dsh-upg-peer' });
    const statusParsed = parseJsonResult(statusRaw);
    assert.equal(statusParsed.data.summary.published_cases, 1);
    assert.match(statusRaw.text, /用例库:1条/);

    const mainCov = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'coverage.status',
      request_id: 'upg-cov-main',
      payload: { full: true },
    }));
    assert.equal(mainCov.data.metrics.boundary_coverage, 1);
  } finally {
    await harness.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  });

  void test('Upgrades 3 & 5: cross-conversation navigation path auto-reuse, <frameset> + draggable icon discovery, css= drag, and replay locator self-healing promotion', browserTest, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-upg-35-'));
  const harness = await startHarness({
    workspace,
    sessionId: 'dsh-conv-1',
    agentId: 'agent-conv-1',
    env: {
      AUTOSKILL_BROWSER: 'system',
      AUTOSKILL_CHROMIUM: executablePath,
      AUTOSKILL_HEADED: '0',
    },
  });

  try {
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/frameset.html`],
    }));
    let frameDiscRes = await harness.call('autoskill_browser', {
      args: ['discover'],
    });
    let frameDisc = parseJsonResult(frameDiscRes);
    const isInChildFrame = (c: { in_frame?: unknown; frame_path?: unknown }): boolean =>
      c.in_frame === true || (Array.isArray(c.frame_path) && c.frame_path.length > 0);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const hasMenuA = frameDisc.data.visible_controls.some(
        (c) => c.label.includes('子帧菜单A') && isInChildFrame(c),
      );
      const hasInput = frameDisc.data.visible_controls.some(
        (c) => c.label.includes('子帧输入') && isInChildFrame(c),
      );
      if (frameDisc.data.summary.iframe_count >= 2 && hasMenuA && hasInput) break;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      frameDiscRes = await harness.call('autoskill_browser', {
        args: ['discover'],
      });
      frameDisc = parseJsonResult(frameDiscRes);
    }
    assert.ok(frameDisc.data.summary.iframe_count >= 2);
    assert.ok(frameDisc.data.visible_controls.some((c) => c.label.includes('子帧菜单A') && isInChildFrame(c)));
    assert.ok(frameDisc.data.visible_controls.some((c) => c.label.includes('子帧输入') && isInChildFrame(c)));
    assert.match(frameDiscRes.text, /子帧菜单A/);

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/home.html`],
    }));
    parseJsonResult(await harness.call('autoskill_task', {
      operation: 'scope.set',
      request_id: 'conv1-scope-1',
      payload: {
        items: ['进入核销中心前置路径'],
      },
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#go-deep'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#deep-ready', '核销中心'],
    }));
    const navSub = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'conv1-nav-1',
      payload: {
        item: 1,
        no_login: true,
        module: '核销中心',
        title: '进入核销中心前置路径',
        steps: ['1. 从门户首页点击进入核销中心'],
        expected: ['1. 成功进入核销中心页面'],
      },
    }));
    assert.equal(navSub.data.published_ids.length, 1);
    const navCaseId = navSub.data.published_ids[0];
    const projectId = navSub.identity.project_id;

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/drag-icons.html`],
    }));
    const dragDiscRes = await harness.call('autoskill_browser', {
      args: ['discover'],
    });
    const dragDisc = parseJsonResult(dragDiscRes);
    assert.ok(dragDisc.data.visible_controls.some((c) => c.label.includes('drag-badge') && c.draggable === true));
    assert.ok(dragDisc.data.visible_controls.some((c) => c.label.includes('icon-trash')));
    assert.match(dragDiscRes.text, /drag-badge/);

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['drag', 'css=#drag-badge', 'css=#drop-zone'],
    }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#drag-status', '拖拽完成'],
    }));
    const openConv2 = parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/deep.html`],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    assert.ok(Array.isArray(openConv2.data.saved_paths));
    assert.ok(openConv2.data.saved_paths.some((p) => p.case_id === navCaseId && p.route === '/deep.html'));

    parseJsonResult(await harness.call('autoskill_task', {
      operation: 'scope.set',
      request_id: 'conv2-scope-1',
      payload: {
        project_id: projectId,
        items: ['新对话自动复用历史前置导航提交核销码', '验证核销入账按钮点击与定位器自愈晋升', '验证过期核销码被拒绝'],
      },
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['eval', '--stdin'],
      stdin: "sessionStorage.setItem('nav_unlocked', '1')",
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['fill', 'css=#voucher', 'V-888'],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#submit-deep'],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#deep-result', '核销通过:V-888'],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));

    const deepSub = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'conv2-deep-1',
      payload: {
        item: 1,
        no_login: true,
        module: '核销中心',
        title: '新对话自动复用历史前置导航提交核销码',
        steps: ['1. 输入核销码 V-888 并立即核销'],
        expected: ['1. 显示核销通过:V-888'],
      },
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    assert.equal(deepSub.data.published_ids.length, 1);

    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/heal.html`],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['click', 'css=#btn-v1'],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    parseJsonResult(await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'css=#heal-out', '核销入账完成'],
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    const healSub = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'conv2-heal-1',
      payload: {
        item: 2,
        no_login: true,
        module: '核销中心',
        title: '验证核销入账按钮点击与定位器自愈晋升',
        steps: ['1. 点击确认核销入账按钮'],
        expected: ['1. 显示核销入账完成'],
      },
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    assert.equal(healSub.data.published_ids.length, 1);
    const healCaseId = healSub.data.published_ids[0];

    site.state.healButtonId = 'btn-v2-refactored';
    projects.updateProject(projectId, { timeout_seconds: 3 }, workspace);

    const replayStart = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'run.start',
      request_id: 'conv2-heal-run',
      payload: {
        project_id: projectId,
        request: {
          family: 'replay',
          case_ids: [healCaseId],
        },
      },
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    const runId = replayStart.data.run_id ?? replayStart.data.run?.id;
    assert.ok(runId);

    let runData = null;
    for (let i = 0; i < 200; i += 1) {
      const polled = parseJsonResult(await harness.call('autoskill_read', {
        resource: 'run',
        query: { project_id: projectId, run_id: runId },
      }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
      if (['Pass', 'Fail', 'Blocked', 'Cancelled'].includes(polled.data.status)) {
        runData = polled.data;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(runData);
    assert.equal(runData.status, 'Pass');

    const built = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'report.build',
      request_id: 'conv2-report',
      payload: { project_id: projectId, reason: '测试限定于第二会话的已执行项目' },
    }, { sessionId: 'dsh-conv-2', agentId: 'agent-conv-2' }));
    const report = taskReports.get(built.data.report_id, { root: workspace });
    assert.ok(report.run_ids?.includes(runId), 'checklist report must retain the replay in this task');
    assert.equal(built.data.status, 'incomplete');
    assert.ok(built.data.incomplete_reasons.some((reason) => reason.startsWith('scope_remaining')));

    const savedCase = projects.findCase(projectId, healCaseId, workspace);
    assert.ok(savedCase);
    const result = one('SELECT case_content_hash, detail FROM results WHERE run_id = ? AND case_id = ? AND prerequisite = 0',
      [runId, healCaseId], workspace);
    assert.ok(result);
    const detail = typeof result.detail === 'string' ? result.detail : '';
    const attempt = (JSON.parse(detail) as { attempts: Array<{ id: string; sha256: string }> }).attempts.at(-1);
    assert.ok(attempt);
    assert.ok(healCaseId);
    const evidence = readEvidence(projectId, { root: workspace, runId, caseId: healCaseId, executionAttemptId: attempt.id });
    assert.equal(evidence.receipt_sha256, attempt.sha256);
    assert.notEqual(result.case_content_hash, contentHash(savedCase), 'the promoted locator still needs a new replay');
    const automation = savedCase.extensions?.automation as { actions?: Array<{ action?: string; locators?: unknown[] }> } | undefined;
    const clickStep = automation?.actions?.find((a) => a.action === 'click');
    assert.ok(clickStep?.locators);
    assert.notEqual(JSON.stringify(clickStep.locators[0]).includes('btn-v1'), true);
  } finally {
    await harness.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  });

  void test('Regression (P1): compact discover preserves iframe_count and checkbox controls on large iframe forms (>16KB)', browserTest, async () => {
    const manyInputs = Array.from({ length: 60 }, (_, i) => `<input type="text" id="field_${i}" name="field_${i}" value="val_${i}" />`).join('');
    const bigSite = await startHttpServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/iframes.html') {
        res.end(`<!DOCTYPE html><html><head><title>iframes</title></head><body>
          <h1>Iframes</h1>
          <iframe id="iframe1" name="iframe1" src="/formPage.html" width="800" height="600"></iframe>
        </body></html>`);
        return;
      }
      if (req.url === '/formPage.html') {
        res.end(`<!DOCTYPE html><html><head><title>Form</title></head><body>
          <form>
            <input type="checkbox" name="c1" id="c1">
            <input type="checkbox" name="c2" id="c2">
            <input type="checkbox" name="c3" id="c3">
            <input type="checkbox" name="c4" id="c4">
            ${manyInputs}
          </form>
        </body></html>`);
        return;
      }
      res.end('ok');
    });
    const workspace = mkdtempSync(join(tmpdir(), 'autoskill-iframe-big-'));
    const harness = await startHarness({
      workspace,
      sessionId: 'dsh-iframe-big',
      agentId: 'agent-iframe-big',
      env: {
        AUTOSKILL_BROWSER: 'system',
        AUTOSKILL_CHROMIUM: executablePath,
        AUTOSKILL_HEADED: '0',
      },
    });
    try {
      parseJsonResult(await harness.call('autoskill_browser', {
        args: ['open', `${bigSite.url}/iframes.html`],
      }));
      const discRes = await harness.call('autoskill_browser', {
        args: ['discover'],
      });
      const disc = JSON.parse(discRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: {
          url: string;
          controls?: string[];
          summary: { iframe_count: number; visible_count: number };
        };
      };
      assert.equal(disc.ok, true);
      assert.equal(disc.data.url, `${bigSite.url}/iframes.html`);
      assert.equal(disc.data.summary.iframe_count, 1);
      assert.ok(disc.data.summary.visible_count >= 4, `expected >= 4 visible controls, got ${disc.data.summary.visible_count}`);
      const controls = Array.isArray(disc.data.controls) ? disc.data.controls : [];
      assert.ok(controls.some((c) => c.includes('checkbox "c1"')));
      assert.ok(controls.some((c) => c.includes('checkbox "c4"')));
    } finally {
      await harness.close();
      await bigSite.close();
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  void test('Relay Leg 41: repeated unchanged snapshot returns compact unchanged:true receipt with hash while --full/--force and DOM changes return full snapshot', browserTest, async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'autoskill-leg41-snap-'));
    const harness = await startHarness({
      workspace,
      sessionId: 'dsh-leg41-snap',
      agentId: 'agent-leg41',
      headed: false,
      env: {
        AUTOSKILL_BROWSER: 'system',
        AUTOSKILL_CHROMIUM: executablePath,
        AUTOSKILL_HEADED: '0',
      },
    });
    try {
      const targetUrl = `${site.baseUrl}/auto-design.html`;
      parseJsonResult(await harness.call('autoskill_browser', {
        args: ['open', targetUrl],
      }));

      const firstRes = await harness.call('autoskill_browser', { args: ['snapshot'] });
      assert.equal(firstRes.isError, false, firstRes.text);
      const firstBytes = Buffer.byteLength(firstRes.text, 'utf8');
      const firstParsed = JSON.parse(firstRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: { snapshot?: string; unchanged?: boolean };
      };
      assert.equal(firstParsed.ok, true);
      assert.ok(typeof firstParsed.data.snapshot === 'string' && firstParsed.data.snapshot.length > 0);
      assert.notEqual(firstParsed.data.unchanged, true);

      const secondRes = await harness.call('autoskill_browser', { args: ['snapshot'] });
      assert.equal(secondRes.isError, false, secondRes.text);
      const secondBytes = Buffer.byteLength(secondRes.text, 'utf8');
      const secondParsed = JSON.parse(secondRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: {
          unchanged?: boolean;
          url?: string;
          snapshot_hash?: string;
          visible_count?: number;
          message?: string;
          snapshot?: string;
        };
      };
      assert.equal(secondParsed.ok, true);
      assert.equal(secondParsed.data.unchanged, true);
      assert.equal(typeof secondParsed.data.snapshot_hash, 'string');
      assert.ok((secondParsed.data.snapshot_hash ?? '').length >= 8);
      assert.equal(typeof secondParsed.data.visible_count, 'number');
      assert.ok(typeof secondParsed.data.url === 'string' && secondParsed.data.url.length > 0);
      assert.ok(typeof secondParsed.data.message === 'string' && secondParsed.data.message.includes('--full'));
      assert.equal(secondParsed.data.snapshot, undefined);
      assert.ok(secondBytes < firstBytes, `expected unchanged receipt (${secondBytes} B) < first snapshot (${firstBytes} B)`);

      const fullRes = await harness.call('autoskill_browser', { args: ['snapshot', '--full'] });
      assert.equal(fullRes.isError, false, fullRes.text);
      const fullParsed = JSON.parse(fullRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: { snapshot?: string; unchanged?: boolean };
      };
      assert.equal(fullParsed.ok, true);
      assert.ok(typeof fullParsed.data.snapshot === 'string' && fullParsed.data.snapshot.length > 0);
      assert.notEqual(fullParsed.data.unchanged, true);

      const forceRes = await harness.call('autoskill_browser', { args: ['snapshot', '--force'] });
      assert.equal(forceRes.isError, false, forceRes.text);
      const forceParsed = JSON.parse(forceRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: { snapshot?: string; unchanged?: boolean };
      };
      assert.equal(forceParsed.ok, true);
      assert.ok(typeof forceParsed.data.snapshot === 'string' && forceParsed.data.snapshot.length > 0);
      assert.notEqual(forceParsed.data.unchanged, true);

      parseJsonResult(await harness.call('autoskill_browser', {
        args: ['eval', 'const b = document.createElement("button"); b.textContent = "Leg41 Added"; document.body.appendChild(b); "ok";'],
      }));
      const changedRes = await harness.call('autoskill_browser', { args: ['snapshot'] });
      assert.equal(changedRes.isError, false, changedRes.text);
      const changedParsed = JSON.parse(changedRes.text.split('\n')[0] ?? '{}') as {
        ok: boolean;
        data: { snapshot?: string; unchanged?: boolean };
      };
      assert.equal(changedParsed.ok, true);
      assert.ok(typeof changedParsed.data.snapshot === 'string' && changedParsed.data.snapshot.includes('Leg41 Added'));
      assert.notEqual(changedParsed.data.unchanged, true);
    } finally {
      await harness.close();
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
