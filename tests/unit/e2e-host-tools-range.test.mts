import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startHarness } from '../../scripts/dsh-harness.mts';
import { chrome, toBrowserLoopbackUrl } from '../../skills/autoskill/app/autoskill/browser-config.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { closeHttpServer, startHttpServer } from '../support/http-harness.mts';

const ENV_CHROMIUM = process.env.AUTOSKILL_CHROMIUM;
const CHROMIUM_OFF = ENV_CHROMIUM === 'off' || ENV_CHROMIUM === '0';
const CHROMIUM_PATH = !CHROMIUM_OFF ? (ENV_CHROMIUM || chrome() || '/usr/bin/chromium') : '';
const SKIP_REASON = CHROMIUM_OFF
  ? 'AUTOSKILL_CHROMIUM=off'
  : (!CHROMIUM_PATH || !existsSync(CHROMIUM_PATH) ? '需安装 Chromium' : false);

interface ToolCallResult {
  isError?: boolean;
  text: string;
  value?: unknown;
  code?: unknown;
}

interface ParsedEnvelope {
  request_state?: string;
  status?: string;
  ok?: boolean;
  error?: { code?: string; message?: string } | string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseEnvelope(res: ToolCallResult): ParsedEnvelope {
  if (res.value && typeof res.value === 'object') {
    return res.value as ParsedEnvelope;
  }
  const firstLine = res.text.trim().split('\n')[0] ?? '{}';
  try {
    return JSON.parse(firstLine) as ParsedEnvelope;
  } catch {
    return { text: res.text };
  }
}

function assertOk(res: ToolCallResult, label: string): ParsedEnvelope {
  assert.equal(res.isError, false, `${label} failed: ${res.text}`);
  return parseEnvelope(res);
}

async function startRangeServer() {
  const { url: rawUrl, server } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const html = (body: string) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${u.pathname}</title></head><body>${body}</body></html>`);
    };

    if (u.pathname === '/alerts.html') {
      html(`
        <h1>Native Dialogs Range</h1>
        <button id="alert" type="button">Trigger Alert</button>
        <button id="confirm" type="button">Trigger Confirm</button>
        <a id="confirm-nav" href="/resultPage.html" onclick="return window.confirm('Navigate to result page?');">Confirm And Navigate</a>
        <button id="prompt" type="button">Trigger Prompt</button>
        <div id="dialog-result">idle</div>
        <div id="text">idle</div>
        <script>
          const out = document.getElementById('dialog-result');
          const textOut = document.getElementById('text');
          document.getElementById('alert').addEventListener('click', () => {
            window.alert('Hello Alert');
            out.textContent = 'alert:accepted';
          });
          document.getElementById('confirm').addEventListener('click', () => {
            const ok = window.confirm('Proceed?');
            const label = ok ? 'confirm:accepted' : 'confirm:dismissed';
            out.textContent = label;
            textOut.textContent = String(ok);
          });
          document.getElementById('prompt').addEventListener('click', () => {
            const val = window.prompt('Enter note', 'default');
            out.textContent = val === null ? 'prompt:dismissed' : ('prompt:' + val);
            textOut.textContent = val === null ? 'null' : val;
          });
        </script>
      `);
      return;
    }

    if (u.pathname === '/resultPage.html') {
      html('<h1>Result Page</h1><div id="greeting">Success!</div>');
      return;
    }

    if (u.pathname === '/scrolling-child.html') {
      html(`
        <div style="height:1200px;background:linear-gradient(#f5f7fa,#dde5f0);padding:12px;">
          <p>Scroll down inside iframe to reach the checkbox.</p>
        </div>
        <div style="padding:16px;">
          <label><input id="nested-check" type="checkbox" /> 接受嵌套条款</label>
          <div id="nested-status">unchecked</div>
        </div>
        <script>
          const cb = document.getElementById('nested-check');
          const st = document.getElementById('nested-status');
          cb.addEventListener('change', () => {
            st.textContent = cb.checked ? 'checked' : 'unchecked';
          });
        </script>
      `);
      return;
    }

    if (u.pathname === '/scrolling-iframe.html') {
      html(`
        <h1>Scrolling Iframe Range</h1>
        <div style="height:900px;padding:12px;">Top filler before iframe</div>
        <iframe id="scroll-frame" title="scroll-child" src="/scrolling-child.html" style="width:600px;height:280px;border:1px solid #333;"></iframe>
        <div style="height:400px;">Bottom filler</div>
      `);
      return;
    }

    if (u.pathname === '/large-form.html') {
      const checks = ['c1', 'c2', 'c3', 'c4']
        .map((id) => `<label><input id="${id}" name="${id}" type="checkbox" /> 选项 ${id}</label>`)
        .join('\n');
      const inputs = Array.from({ length: 60 }, (_, idx) => {
        const n = idx + 1;
        return `<label>字段 ${n} <input id="field-${n}" name="field_${n}" type="text" placeholder="请输入超长描述字段用于测试精简发现体积_${n}_${'x'.repeat(240)}" /></label>`;
      }).join('\n');
      html(`<form id="large-form">${checks}<br/>${inputs}</form>`);
      return;
    }

    if (u.pathname === '/large-iframe.html') {
      html(`
        <h1>Large Iframe Form Range</h1>
        <iframe id="large-frame" title="large-form" src="/large-form.html" style="width:900px;height:600px;border:1px solid #333;"></iframe>
      `);
      return;
    }

    if (u.pathname === '/mouse.html') {
      html(`
        <h1>Mouse Drag Range</h1>
        <style>
          #drag-src { width: 120px; height: 48px; background: #2b6cb0; color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: grab; user-select: none; }
          #drop-zone { width: 240px; height: 120px; border: 2px dashed #4a5568; margin-top: 24px; display: flex; align-items: center; justify-content: center; }
        </style>
        <div id="drag-src" draggable="true">拖拽源</div>
        <div id="drop-zone">目标落点</div>
        <div id="drop-status">waiting</div>
        <script>
          const src = document.getElementById('drag-src');
          const zone = document.getElementById('drop-zone');
          const status = document.getElementById('drop-status');
          src.addEventListener('dragstart', (e) => {
            e.dataTransfer?.setData('text/plain', 'drag-src');
          });
          zone.addEventListener('dragover', (e) => e.preventDefault());
          zone.addEventListener('drop', (e) => {
            e.preventDefault();
            zone.textContent = 'dropped';
            status.textContent = 'dropped';
          });
          src.addEventListener('pointerdown', () => {
            const onUp = (ev) => {
              window.removeEventListener('pointerup', onUp);
              const rect = zone.getBoundingClientRect();
              if (ev.clientX >= rect.left && ev.clientX <= rect.right && ev.clientY >= rect.top && ev.clientY <= rect.bottom) {
                zone.textContent = 'dropped';
                status.textContent = 'dropped';
              }
            };
            window.addEventListener('pointerup', onUp);
          });
        </script>
      `);
      return;
    }

    if (u.pathname === '/controls.html') {
      html(`
        <h1>Independent Controls Range</h1>
        <select id="sel-a"><option value="Foo" selected>Foo</option><option value="Bar">Bar</option></select>
        <select id="sel-b"><option value="Foo" selected>Foo</option><option value="Bar">Bar</option></select>
        <button id="change-title" type="button">Change the page title!</button>
        <div id="updatediv">initial</div>
        <script>
          document.getElementById('change-title').addEventListener('click', () => {
            document.title = 'Changed';
            document.getElementById('updatediv').textContent = 'title-changed';
          });
        </script>
      `);
      return;
    }

    html('<h1>Range Index</h1>');
  });
  return {
    baseUrl: toBrowserLoopbackUrl(rawUrl),
    close: () => closeHttpServer(server),
  };
}

void describe('Relay Leg 39: local real-Chromium host-tools E2E range gate', () => {
  if (SKIP_REASON) {
    void it.skip(SKIP_REASON, () => {});
    return;
  }
  let workspace = '';
  let site: Awaited<ReturnType<typeof startRangeServer>> | null = null;
  let harness: Awaited<ReturnType<typeof startHarness>> | null = null;
  let projectId = '';
  let lastRunId = '';

  before(async () => {
    workspace = mkdtempSync(join(tmpdir(), 'autoskill-range-e2e-'));
    site = await startRangeServer();
    projectId = 'range-e2e';
    projects.createProject(projectId, site.baseUrl, '', projectId, workspace);
    harness = await startHarness({
      workspace,
      headed: false,
      env: {
        AUTOSKILL_BROWSER: 'system',
        AUTOSKILL_CHROMIUM: CHROMIUM_PATH,
        AUTOSKILL_HEADED: '0',
      },
    });
  });

  after(async () => {
    await harness?.close().catch(() => null);
    await site?.close().catch(() => null);
    if (workspace) {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  async function ensureProjectAndFrozenDesign(tag: string, targetUrl: string, featureId: string, scenarios: Array<Record<string, unknown>>) {
    assert.ok(harness && site);
    const scanRes = assertOk(
      await harness.call('autoskill_task', {
        operation: 'inventory.scan',
        request_id: `range-scan-${tag}`,
        payload: {
          project_id: projectId,
          pages: [
            {
              url: targetUrl,
              module: '靶场回归',
              visible_controls: [{ feature_id: featureId, role: 'button', label: `靶场动作_${tag}`, selector: 'body' }],
            },
          ],
        },
      }),
      `inventory.scan:${tag}`,
    );
    assert.equal(scanRes.request_state, 'completed', `inventory.scan failed: ${JSON.stringify(scanRes)}`);

    const hasFailure = scenarios.some((s) => String(s.type || '') === '失败');
    const completeScenarios = hasFailure
      ? scenarios
      : [
          ...scenarios,
          {
            scenario_id: `S_${tag.toUpperCase()}_FAIL`,
            feature_id: featureId,
            type: '失败',
            method: 'equivalence',
            expect_outcome: 'reject',
            expected: `异常或取消时 ${tag} 不误判为成功`,
          },
        ];

    const appendRes = assertOk(
      await harness.call('autoskill_task', {
        operation: 'design.append',
        request_id: `range-design-${tag}`,
        payload: {
          project_id: projectId,
          features: [{ feature_id: featureId, module: '靶场回归', name: `靶场功能_${tag}`, kind: 'action' }],
          scenarios: completeScenarios,
        },
      }),
      `design.append:${tag}`,
    );

    const revRes = assertOk(
      await harness.call('autoskill_task', {
        operation: 'design.review',
        request_id: `range-review-${tag}`,
        payload: { project_id: projectId, freeze: true, full: true },
      }),
      `design.review:${tag}`,
    );
    const revData = asRecord(revRes.data);
    assert.equal(revData.approved, true, `design.review not approved: ${JSON.stringify(revData)}`);
    const appendData = asRecord(appendRes.data);
    const freezeData = asRecord(revData.freeze);
    const gapItems = Array.isArray(asRecord(revData.gaps).items) ? (asRecord(revData.gaps).items as unknown[]) : [];
    const candidateLists = [revData.cases, freezeData.cases, appendData.cases, asRecord(appendData.design_plan).cases, gapItems];
    const cases = (candidateLists.find((l) => Array.isArray(l) && l.length > 0) ?? []) as unknown[];
    const matched = cases.find((c) => {
      const rec = asRecord(c);
      return rec.feature_id === featureId && (rec.case_id || rec.category === 'unexecuted_case');
    }) ?? cases.find((c) => asRecord(c).feature_id === featureId);
    const planCaseId = String(asRecord(matched).case_id || asRecord(matched).id || '');
    return { planCaseId, cases };
  }

  async function browserCall(args: string[], label: string): Promise<ParsedEnvelope> {
    assert.ok(harness);
    return assertOk(
      await harness.call('autoskill_browser', { args, project_id: projectId }),
      label,
    );
  }

  void it('Case 1 (large-iframe.html): compact discover preserves iframe_count >= 1, visible_count >= 4, and child checkboxes', async () => {
    assert.ok(harness && site);
    assertOk(await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/large-iframe.html`] }), 'open large-iframe');
    let summary: Record<string, unknown> = {};
    let controls: unknown[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const disc = assertOk(await harness.call('autoskill_browser', { args: ['discover'] }), 'discover large-iframe');
      const data = asRecord(disc.data);
      summary = asRecord(data.summary);
      controls = Array.isArray(data.visible_controls) ? data.visible_controls : [];
      if (Number(summary.iframe_count ?? 0) >= 1 && Number(summary.visible_count ?? 0) >= 4) break;
      await new Promise<void>((r) => setTimeout(r, 150));
    }
    assert.ok(Number(summary.iframe_count ?? 0) >= 1, `expected iframe_count >= 1, got ${JSON.stringify(summary)}`);
    assert.ok(Number(summary.visible_count ?? 0) >= 4, `expected visible_count >= 4, got ${JSON.stringify(summary)}`);
    const hasChildCheckbox = controls.some((item) => {
      const rec = asRecord(item);
      const raw = JSON.stringify(rec);
      return (rec.in_frame === true || (Array.isArray(rec.frame_path) && rec.frame_path.length > 0))
        && /checkbox|\bc[1-4]\b/i.test(raw);
    });
    assert.ok(hasChildCheckbox, `expected child iframe checkbox in visible_controls, got sample: ${JSON.stringify(controls.slice(0, 6))}`);
  });

  void it('Case 2 (alerts.html): native confirm dismiss, prompt accept, and post-navigation multi-case sequence all succeed without "already closed" error', async () => {
    assert.ok(harness && site);
    const alertsUrl = `${site.baseUrl}/alerts.html`;
    await browserCall(['open', alertsUrl], 'open alerts');
    await ensureProjectAndFrozenDesign('alerts', alertsUrl, 'F_ALERTS_CONFIRM', [
      { scenario_id: 'S_ALERTS_1', feature_id: 'F_ALERTS_CONFIRM', type: '成功', method: 'equivalence', expected: '原生确认框 dismiss 与 accept 均可正常处理并更新结果' },
    ]);

    // Step 1: confirm accept navigates to /resultPage.html where #text does not exist.
    // The failing assertion invokes AttachedPage.open() via secondary connectOverCDP.
    await browserCall(['click', 'css=#confirm-nav'], 'click confirm-nav (accept)');
    const navAcceptRes = await harness.call('autoskill_browser', { args: ['dialog', 'accept'], project_id: projectId });
    assert.equal(navAcceptRes.isError, false, `dialog accept (nav) failed: ${navAcceptRes.text}`);
    const missingTextRes = await harness.call('autoskill_browser', { args: ['assert', 'contains', 'css=#text', 'true'], project_id: projectId });
    const missingTextEnv = parseEnvelope(missingTextRes);
    assert.equal(missingTextEnv.code, 'assertion_failed', `expected assertion_failed on missing #text after nav, got: ${missingTextRes.text}`);

    // Step 2: immediately reopen /alerts.html in the SAME session; confirm dismiss must not hit "already closed".
    await browserCall(['open', alertsUrl], 'reopen alerts for confirm dismiss');
    await browserCall(['click', 'css=#confirm'], 'click confirm (dismiss)');
    const dismissRes = await harness.call('autoskill_browser', { args: ['dialog', 'dismiss'], project_id: projectId });
    assert.equal(dismissRes.isError, false, `dialog dismiss failed: ${dismissRes.text}`);
    assert.doesNotMatch(dismissRes.text, /已关闭|已被处理/);
    await browserCall(['assert', 'contains', 'css=#text', 'false'], 'assert #text false');
    await browserCall(['assert', 'contains', 'css=#dialog-result', 'confirm:dismissed'], 'assert confirm:dismissed');

    // Step 3: same session prompt accept("hello") must also succeed without "already closed".
    await browserCall(['click', 'css=#prompt'], 'click prompt (accept hello)');
    const promptAcceptRes = await harness.call('autoskill_browser', { args: ['dialog', 'accept', 'hello'], project_id: projectId });
    assert.equal(promptAcceptRes.isError, false, `dialog accept hello failed: ${promptAcceptRes.text}`);
    assert.doesNotMatch(promptAcceptRes.text, /已关闭|已被处理/);
    await browserCall(['assert', 'contains', 'css=#text', 'hello'], 'assert #text hello');
    await browserCall(['assert', 'contains', 'css=#dialog-result', 'prompt:hello'], 'assert prompt:hello');

    // Step 4: non-navigating confirm accept continues to work cleanly.
    await browserCall(['click', 'css=#confirm'], 'click confirm (accept)');
    const acceptRes = await harness.call('autoskill_browser', { args: ['dialog', 'accept'], project_id: projectId });
    assert.equal(acceptRes.isError, false, `dialog accept failed: ${acceptRes.text}`);
    await browserCall(['assert', 'contains', 'css=#dialog-result', 'confirm:accepted'], 'assert confirm:accepted');
  });

  void it('Case 3 (scrolling-iframe.html): scroll + toggle nested iframe checkbox -> case.submit -> run.start replay passes without state inversion', async () => {
    assert.ok(harness && site);
    await harness.call('autoskill_browser', { args: ['restart'], project_id: projectId });
    const url = `${site.baseUrl}/scrolling-iframe.html`;
    await browserCall(['open', url], 'open scrolling-iframe');
    const scrollDesign = await ensureProjectAndFrozenDesign('scroll', url, 'F_SCROLL_CB', [
      { scenario_id: 'S_SCROLL_1', feature_id: 'F_SCROLL_CB', type: '成功', method: 'equivalence', expected: '滚动后勾选嵌套复选框并回显 checked' },
    ]);
    assert.ok(scrollDesign.planCaseId, 'expected planCaseId from scroll design.review');

    await browserCall(['click', 'css=#nested-check'], 'toggle nested-check');
    await browserCall(['assert', 'checked', 'css=#nested-check'], 'assert nested-check checked');
    await browserCall(['assert', 'contains', 'css=#nested-status', 'checked'], 'assert nested-status checked');

    const sub = assertOk(
      await harness.call('autoskill_task', {
        operation: 'case.submit',
        request_id: 'range-submit-scroll',
        payload: {
          project_id: projectId,
          no_login: true,
          plan: scrollDesign.planCaseId,
          feature_id: 'F_SCROLL_CB',
          covers: ['S_SCROLL_1'],
          module: '靶场回归',
          title: '验证滚动嵌套 iframe 内复选框切换后状态回显正确',
          steps: ['1. 打开滚动 iframe 页面并勾选底部复选框'],
          expected: ['1. 复选框处于勾选状态且状态回显为 checked'],
        },
      }),
      'case.submit scroll',
    );
    assert.equal(sub.request_state, 'completed', `case.submit scroll failed: ${JSON.stringify(sub)}`);
    const publishedIds = (asRecord(sub.data).published_ids ?? []) as string[];
    assert.ok(publishedIds.length >= 1, `expected published case id, got ${JSON.stringify(sub)}`);

    const runRes = assertOk(
      await harness.call('autoskill_task', {
        operation: 'run.start',
        request_id: 'range-run-scroll',
        payload: {
          project_id: projectId,
          family: 'replay',
          case_ids: publishedIds,
        },
      }),
      'run.start scroll',
    );
    assert.equal(runRes.request_state, 'completed', `run.start scroll failed: ${JSON.stringify(runRes)}`);
    const runData = asRecord(runRes.data);
    lastRunId = String(runData.run_id || asRecord(runData.run).run_id || '');
    assert.ok(lastRunId, `expected run_id from run.start, got ${JSON.stringify(runData)}`);

    // Poll until the replay run finishes
    let finalRunData: Record<string, unknown> = {};
    for (let i = 0; i < 60; i += 1) {
      const poll = assertOk(
        await harness.call('autoskill_read', { resource: 'run', query: { run_id: lastRunId } }),
        'poll run',
      );
      finalRunData = asRecord(poll.data);
      const status = String(finalRunData.status || asRecord(finalRunData.run).status || '').toLowerCase();
      if (status && !['queued', 'pending', 'running', 'in_progress'].includes(status)) break;
      await new Promise<void>((r) => setTimeout(r, 300));
    }
    const failedCount = Number(
      finalRunData.failed_count
      ?? asRecord(finalRunData.summary).failed
      ?? asRecord(finalRunData.counts).failed
      ?? 0,
    );
    const finalStatus = String(finalRunData.status || asRecord(finalRunData.run).status || '').toLowerCase();
    assert.ok(['passed', 'pass', 'completed', 'succeeded'].includes(finalStatus) || failedCount === 0, `expected replay pass, got ${JSON.stringify(finalRunData)}`);
    assert.equal(failedCount, 0, `expected replay pass with 0 failures, got ${JSON.stringify(finalRunData)}`);
  });

  void it('Case 4 (mouse.html): weak body contains is blocked by submit gate while scoped #drop-zone assertion passes', async () => {
    assert.ok(harness && site);
    await harness.call('autoskill_browser', { args: ['restart'], project_id: projectId });
    const url = `${site.baseUrl}/mouse.html`;
    await browserCall(['open', url], 'open mouse');
    const mouseDesign = await ensureProjectAndFrozenDesign('mouse', url, 'F_MOUSE_DRAG', [
      { scenario_id: 'S_MOUSE_1', feature_id: 'F_MOUSE_DRAG', type: '成功', method: 'equivalence', expected: '拖拽源元素至目标落点后显示 dropped' },
    ]);
    assert.ok(mouseDesign.planCaseId, 'expected planCaseId from mouse design.review');

    await browserCall(['drag', 'css=#drag-src', 'css=#drop-zone'], 'drag src to zone');
    await browserCall(['assert', 'contains', 'css=body', 'drop'], 'weak body contains');

    const weakSubmit = await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'range-submit-mouse-weak',
      payload: {
        project_id: projectId,
        no_login: true,
        plan: mouseDesign.planCaseId,
        feature_id: 'F_MOUSE_DRAG',
        covers: ['S_MOUSE_1'],
        module: '靶场回归',
        title: '验证仅使用整页文本包含的拖拽弱断言被拦截',
        steps: ['1. 拖拽源元素至落点并仅断言整页文本'],
        expected: ['1. 门禁应拦截整页弱断言'],
      },
    });
    const weakEnv = parseEnvelope(weakSubmit);
    const weakRejected = weakSubmit.isError === true || weakEnv.request_state === 'failed';
    assert.equal(weakRejected, true, `expected weak body contains submit to be rejected, got: ${weakSubmit.text}`);
    assert.equal(asRecord(weakEnv.error).code, 'UNSCOPED_BODY_CONTAINS', `expected UNSCOPED_BODY_CONTAINS, got: ${JSON.stringify(weakEnv)}`);

    await harness.call('autoskill_browser', { args: ['restart'], project_id: projectId });
    await browserCall(['open', url], 'reopen mouse');
    assertOk(
      await harness.call('autoskill_task', {
        operation: 'design.review',
        request_id: 'range-review-mouse-reopen',
        payload: { project_id: projectId, freeze: true, full: true },
      }),
      'design.review mouse reopen',
    );
    await browserCall(['drag', 'css=#drag-src', 'css=#drop-zone'], 'drag src to zone (scoped)');
    await browserCall(['assert', 'contains', 'css=#drop-zone', 'dropped'], 'scoped drop-zone assert');

    const scopedSubmit = await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'range-submit-mouse-scoped',
      payload: {
        project_id: projectId,
        no_login: true,
        plan: mouseDesign.planCaseId,
        feature_id: 'F_MOUSE_DRAG',
        covers: ['S_MOUSE_1'],
        module: '靶场回归',
        title: '验证带目标落点作用域断言的拖拽提交通过',
        steps: ['1. 拖拽源元素至目标落点并校验落点文本'],
        expected: ['1. 目标落点文本更新为 dropped'],
      },
    });
    const scopedEnv = parseEnvelope(scopedSubmit);
    assert.equal(scopedSubmit.isError, false, `expected scoped drag submit to pass, got: ${scopedSubmit.text}`);
    assert.equal(scopedEnv.request_state, 'completed', `expected scoped drag submit completed, got: ${JSON.stringify(scopedEnv)}`);
  });

  void it('Case 5 (autoskill_read run): rendered receipt stays < 4000 B with run_id, status, and compact: true', async () => {
    assert.ok(harness && site);
    assert.ok(lastRunId, 'Case 3 must produce a run_id before Case 5 can inspect it');
    const readRes = await harness.call('autoskill_read', {
      resource: 'run',
      query: { run_id: lastRunId },
    });
    assert.equal(readRes.isError, false, `autoskill_read(run) failed: ${readRes.text}`);
    const byteLen = Buffer.byteLength(readRes.text, 'utf8');
    assert.ok(byteLen < 4000, `expected autoskill_read(run) < 4000 B, got ${byteLen} B`);
    assert.ok(readRes.text.includes(lastRunId), `expected run_id ${lastRunId} in rendered output: ${readRes.text}`);
    assert.match(readRes.text, /"status"\s*:/, `expected status field in rendered output: ${readRes.text}`);
    assert.match(readRes.text, /"compact"\s*:\s*true/, `expected compact: true in rendered output: ${readRes.text}`);
  });
});
