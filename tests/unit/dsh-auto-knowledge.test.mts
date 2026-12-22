import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHarness } from '../../scripts/dsh-harness.mts';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

function parseJsonResult(res: { isError?: boolean; text: string; value?: unknown }) {
  assert.equal(res.isError, false, `Unexpected tool error: ${res.text}`);
  if (res.value) return res.value;
  const idx = res.text.indexOf('\n[');
  return JSON.parse(idx > 0 ? res.text.slice(0, idx) : res.text);
}

async function startDemoApp() {
  const { url: baseUrl, close } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/orders.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>订单中心</h1>
        <select id="tier" onchange="document.getElementById('status').textContent='已选档位:'+this.value">
          <option value="1">One</option>
          <option value="2">Two</option>
        </select>
        <button id="broken-export" type="button">导出报表</button>
        <p id="status">Order-Ready</p>
      </body></html>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <h1>测试首页</h1>
      <a id="go-orders" href="/orders.html">进入订单中心</a>
    </body></html>`);
  });
  return { baseUrl, close };
}

void test('Auto-knowledge closed loop: Chat 1 auto-distills routes/flows/bugs & AI upserts scrubbed rules -> Chat 2 discovers & reads on demand', browserTest, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-auto-kb-'));
  const site = await startDemoApp();
  const harness = await startHarness({
    workspace,
    sessionId: 'dsh-chat-1',
    agentId: 'agent-chat-1',
    env: {
      AUTOSKILL_BROWSER: 'system',
      AUTOSKILL_CHROMIUM: executablePath,
      AUTOSKILL_HEADED: '0',
    },
  });

  try {
    const openFirst = parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/orders.html`],
    }));
    assert.equal(openFirst.data.knowledge, undefined);

    parseJsonResult(await harness.call('autoskill_task', {
      operation: 'inventory.scan',
      request_id: 'kb-scan-1',
      payload: {
        pages: [{
          url: `${site.baseUrl}/orders.html`,
          module: '订单中心',
          visible_controls: [
            { feature_id: 'F_TIER', role: 'combobox', label: '档位选择', selector: '#tier' },
            { feature_id: 'F_EXPORT', role: 'button', label: '导出报表', selector: '#broken-export' },
          ],
        }],
      },
    }));

    parseJsonResult(await harness.call('autoskill_task', {
      operation: 'design.append',
      request_id: 'kb-des-1',
      payload: {
        features: [
          { feature_id: 'F_TIER', module: '订单中心', name: '档位选择', kind: 'select' },
          { feature_id: 'F_EXPORT', module: '订单中心', name: '导出报表', kind: 'action' },
        ],
        scenarios: [
          { scenario_id: 'S_TIER_OK', feature_id: 'F_TIER', type: '选项', method: 'equivalence', expected: '选中档位2' },
          { scenario_id: 'S_EXP_OK', feature_id: 'F_EXPORT', type: '成功', method: 'equivalence', expected: '显示导出完成' },
          { scenario_id: 'S_EXP_FAIL', feature_id: 'F_EXPORT', type: '失败', method: 'equivalence', expect_outcome: 'reject', expected: '无权限拦截' },
        ],
        cases: [
          {
            case_id: 'TC-KB-1',
            feature_id: 'F_TIER',
            scenario_id: 'S_TIER_OK',
            module: '订单中心',
            title: '选择档位 Two 验证实际值为 2',
            preconditions: '公开页',
            steps: ['1. 选择 Two'],
            expected: ['1. 状态显示已选档位:2'],
          },
          {
            case_id: 'TC-KB-2',
            feature_id: 'F_EXPORT',
            scenario_id: 'S_EXP_OK',
            module: '订单中心',
            title: '点击导出报表应提示导出成功',
            preconditions: '公开页',
            steps: ['1. 点击导出报表'],
            expected: ['1. 显示导出成功'],
          },
          {
            case_id: 'TC-KB-3',
            feature_id: 'F_EXPORT',
            scenario_id: 'S_EXP_FAIL',
            module: '订单中心',
            title: '未点击导出时保持初始就绪状态',
            preconditions: '公开页',
            steps: ['1. 打开订单中心'],
            expected: ['1. 显示 Order-Ready'],
          },
        ],
      },
    }));

    const rev = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'kb-rev-1',
      payload: { freeze: true },
    }));
    assert.equal(rev.data.approved, true);

    await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/orders.html`, '--plan', 'TC-KB-1'] });
    await harness.call('autoskill_browser', { args: ['select', 'css=#tier', '2'] });
    await harness.call('autoskill_browser', { args: ['assert', 'contains', 'css=#status', '已选档位:2'] });
    const subOk = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'kb-sub-1',
      payload: { case_id: 'TC-KB-1', no_login: true },
    }));
    assert.equal(subOk.data.published_ids?.length, 1);

    await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/orders.html`, '--plan', 'TC-KB-2'] });
    await harness.call('autoskill_browser', { args: ['click', 'css=#broken-export'] });
    await harness.call('autoskill_browser', { args: ['assert', 'contains', 'css=#status', '导出成功', '--timeout', '0.5'] });
    parseJsonResult(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'kb-sub-2',
      payload: {
        case_id: 'TC-KB-2',
        no_login: true,
        bug: '点击导出报表按钮后状态仍停留在 Order-Ready，未触发导出成功提示',
      },
    }));

    const upserted = parseJsonResult(await harness.call('autoskill_task', {
      operation: 'knowledge.upsert',
      request_id: 'kb-up-1',
      payload: {
        file: 'business-rules.md',
        module: '订单中心',
        route: '/orders.html',
        title: '档位下拉显示名与值映射',
        content: '档位下拉框显示文本 Two 的真实 value 为 2；测试凭据 password=mock-secret-pass 不得落盘',
      },
    }));
    assert.equal(upserted.data.file, 'knowledge/business-rules.md');

    const openChat2 = parseJsonResult(await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/orders.html`],
    }, {
      sessionId: 'dsh-chat-2',
      agentId: 'agent-chat-2',
    }));
    assert.ok(Array.isArray(openChat2.data.saved_cases) && openChat2.data.saved_cases.length >= 1);
    assert.ok(openChat2.data.knowledge?.total >= 4, `Expected >=4 auto-distilled knowledge files: ${JSON.stringify(openChat2.data.knowledge)}`);
    const fileNames = openChat2.data.knowledge.files.map((f: { file?: string }) => f.file);
    for (const expectedFile of ['routes.md', 'flows.md', 'quirks.md', 'business-rules.md']) {
      assert.ok(fileNames.includes(expectedFile), `Missing ${expectedFile} in ${fileNames}`);
    }

    const searchRes = parseJsonResult(await harness.call('autoskill_read', {
      resource: 'knowledge',
      query: { q: '档位下拉' },
    }, {
      sessionId: 'dsh-chat-2',
      agentId: 'agent-chat-2',
    }));
    assert.ok(searchRes.data.matches?.some((m: { path?: string }) => m.path === 'business-rules.md'));

    const ruleFile = parseJsonResult(await harness.call('autoskill_read', {
      resource: 'knowledge',
      query: { file: 'business-rules.md' },
    }, {
      sessionId: 'dsh-chat-2',
      agentId: 'agent-chat-2',
    }));
    assert.match(ruleFile.data.content, /真实 value 为 2/);
    assert.doesNotMatch(ruleFile.data.content, /mock-secret-pass/);
    assert.match(ruleFile.data.content, /\[REDACTED\]/);

    const quirksFile = parseJsonResult(await harness.call('autoskill_read', {
      resource: 'knowledge',
      query: { file: 'quirks.md' },
    }, {
      sessionId: 'dsh-chat-2',
      agentId: 'agent-chat-2',
    }));
    assert.match(quirksFile.data.content, /导出报表按钮后状态仍停留在 Order-Ready/);
  } finally {
    await harness.close();
    await site.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
