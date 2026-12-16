import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHarness } from '../../scripts/dsh-harness.mjs';
import { parseAriaSnapshotRefs } from '../../skills/autoskill/app/autoskill/recorder/page-actions.mjs';

const executablePath =
  process.env.AUTOSKILL_CHROMIUM
  || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : '/usr/bin/chromium');
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium/Chrome' };

function parseReceipt(res) {
  assert.equal(res.isError, false, `Unexpected tool error: ${res.text}`);
  return res.value ?? JSON.parse(res.text.split('\n')[0]);
}

function startBatchFixtureServer() {
  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/index.html' || u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Batch Fixture Hub</h1>
        <ul>
          <li><a href="/form-flow.html">Form Flow</a></li>
          <li><a href="/nested-shadow.html">Nested Shadow</a></li>
          <li><a href="/blank-display.html">Blank Display</a></li>
        </ul>
      </body></html>`);
      return;
    }
    if (u.pathname === '/form-flow.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Order Checkout Form</h1>
        <form id="checkout-form" action="/submitted.html" method="get">
          <label for="customer">Customer</label>
          <input id="customer" name="customer" type="text" value="" />
          <label for="tier">Tier</label>
          <select id="tier" name="tier">
            <option value="standard">Standard</option>
            <option value="vip">VIP</option>
          </select>
          <label><input id="agree" name="agree" type="checkbox" /> Agree Terms</label>
          <button id="submit-btn" type="button">Place Order</button>
        </form>
        <div id="result-banner">Awaiting submission</div>
        <script>
          document.getElementById('submit-btn').addEventListener('click', () => {
            const name = document.getElementById('customer').value.trim();
            const tier = document.getElementById('tier').value;
            const agreed = document.getElementById('agree').checked;
            const out = document.getElementById('result-banner');
            if (!name) {
              out.textContent = 'Validation rejected: customer required';
              return;
            }
            out.textContent = 'Order confirmed: ' + name + ' [' + tier + '] agreed=' + agreed;
          });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/nested-shadow.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Two-Level Shadow Host</h1>
        <div id="outer-host"></div>
        <script>
          const outerRoot = document.getElementById('outer-host').attachShadow({ mode: 'open' });
          outerRoot.innerHTML = '<div id="inner-host"></div>';
          const innerRoot = outerRoot.getElementById('inner-host').attachShadow({ mode: 'open' });
          innerRoot.innerHTML = \`
            <input id="shadow-input" aria-label="Shadow Token" type="text" value="" />
            <button id="shadow-apply" type="button">Apply Token</button>
            <p id="shadow-out">Token idle</p>
          \`;
          innerRoot.getElementById('shadow-apply').addEventListener('click', () => {
            const v = innerRoot.getElementById('shadow-input').value.trim() || 'empty';
            innerRoot.getElementById('shadow-out').textContent = 'Shadow applied: ' + v;
          });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/blank-display.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Intentional Blank</title></head><body></body></html>');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('ARIA YAML parser resolves single-quoted pseudo-element lines with [ref=...]', () => {
  const yaml = [
    '- main:',
    '  - heading "Rating Widget" [level=1] [ref=e1]',
    '  - \'img "Rating: 4 of 5" [ref=f14e10]\': ★★★★☆',
    '  - \'button "Confirm: Ready" [ref=e9]\': Go',
  ].join('\n');
  const { refs } = parseAriaSnapshotRefs(yaml);
  assert.equal(refs.f14e10?.role, 'img');
  assert.equal(refs.f14e10?.name, 'Rating: 4 of 5');
  assert.equal(refs.e9?.role, 'button');
  assert.equal(refs.e9?.name, 'Confirm: Ready');
});

test('Batch inventory.scan(urls), effective multi-step causal gate, 2-level Shadow DOM, steps/run-cases batching, and cumulative multi-batch report.build', browserTest, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-eff-batch-'));
  const site = await startBatchFixtureServer();
  const harness = await startHarness({
    workspace,
    headed: false,
    env: {
      AUTOSKILL_BROWSER: 'system',
      AUTOSKILL_CHROMIUM: executablePath,
      AUTOSKILL_HEADED: '0',
    },
  });

  try {
    // 1. Open entry index and snapshot -> passively records all 3 subpage URLs in SQLite entry_ledger
    const openIdx = await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/index.html`] });
    assert.equal(openIdx.isError, false, openIdx.text);
    const snapIdx = await harness.call('autoskill_browser', { args: ['snapshot'] });
    assert.equal(snapIdx.isError, false, snapIdx.text);

    const nextBefore = parseReceipt(await harness.call('autoskill_task', {
      operation: 'inventory.next',
      request_id: 'inv-next-0',
      payload: {},
    }));
    const discoveredUrls = nextBefore?.data?.next_unscanned_urls ?? [];
    assert.ok(discoveredUrls.some((u) => u.endsWith('/form-flow.html')), `Expected /form-flow.html in ${JSON.stringify(discoveredUrls)}`);
    assert.ok(discoveredUrls.some((u) => u.endsWith('/nested-shadow.html')), `Expected /nested-shadow.html in ${JSON.stringify(discoveredUrls)}`);
    assert.ok(discoveredUrls.some((u) => u.endsWith('/blank-display.html')), `Expected /blank-display.html in ${JSON.stringify(discoveredUrls)}`);

    // 2. Concurrent batch scan of all 3 subpages via inventory.scan({ urls })
    const batchScan = parseReceipt(await harness.call('autoskill_task', {
      operation: 'inventory.scan',
      request_id: 'inv-scan-batch-1',
      payload: {
        urls: [
          `${site.baseUrl}/form-flow.html`,
          `${site.baseUrl}/nested-shadow.html`,
          `${site.baseUrl}/blank-display.html`,
        ],
      },
    }));
    assert.equal(batchScan.data.scanned_count, 3);
    const byUrl = new Map(batchScan.data.scanned.map((p) => [new URL(p.url).pathname, p]));
    assert.equal(byUrl.get('/form-flow.html')?.interaction_profile, 'form_workflow');
    assert.equal(byUrl.get('/nested-shadow.html')?.interaction_profile, 'stateful_widget');
    assert.equal(byUrl.get('/blank-display.html')?.interaction_profile, 'static_or_blank');

    // 3. Batch 1 Design & Freeze (Form valid + Form reject + Blank display)
    parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.generate',
      request_id: 'des-gen-1',
      payload: {
        features: [
          { feature_id: 'F_FORM', module: 'Checkout', title: '订单结算表单', kind: 'flow', page_url: `${site.baseUrl}/form-flow.html` },
          { feature_id: 'F_BLANK', module: 'Display', title: '空白占位页展示', kind: 'display', page_url: `${site.baseUrl}/blank-display.html` },
        ],
        scenarios: [
          { scenario_id: 'S_FORM_OK', feature_id: 'F_FORM', title: '完整填写多控件提交成功', type: 'happy_path', method: 'equivalence', expected: '横幅显示确认客户、VIP 等级与勾选协议状态' },
          { scenario_id: 'S_FORM_EMPTY', feature_id: 'F_FORM', title: '客户名为空提交被拦截', type: 'invalid_input', method: 'boundary', expect_outcome: 'reject', expected: '横幅提示 customer required' },
          { scenario_id: 'S_BLANK_OK', feature_id: 'F_BLANK', title: '空白展示页标题校验', type: 'happy_path', method: 'equivalence', expected: '页面标题为 Intentional Blank' },
        ],
        cases: [
          {
            case_id: 'TC-B1-001',
            feature_id: 'F_FORM',
            scenario_id: 'S_FORM_OK',
            module: 'Checkout',
            title: '验证完整填写客户、VIP等级与勾选协议后提交成功',
            preconditions: '结算表单页面可正常访问',
            steps: [
              '1. 打开结算表单页核对初始待提交提示',
              '2. 填写 Customer 为 Alice，切换 Tier 为 VIP，并勾选 Agree Terms',
              '3. 点击 Place Order 提交并核对确认结果横幅',
            ],
            expected: ['3. 结果横幅显示 Order confirmed: Alice [vip] agreed=true'],
          },
          {
            case_id: 'TC-B1-002',
            feature_id: 'F_FORM',
            scenario_id: 'S_FORM_EMPTY',
            module: 'Checkout',
            title: '验证空客户名提交触发必填拦截提示',
            preconditions: '结算表单页面可正常访问',
            steps: [
              '1. 打开结算表单页核对初始状态',
              '2. 保持 Customer 为空并切换 Tier 为 VIP',
              '3. 点击 Place Order 提交并核对必填拦截提示',
            ],
            expected: ['3. 结果横幅显示 Validation rejected: customer required'],
          },
          {
            case_id: 'TC-B1-003',
            feature_id: 'F_BLANK',
            scenario_id: 'S_BLANK_OK',
            module: 'Display',
            title: '验证空白占位页文档标题正常加载',
            preconditions: '空白页可访问',
            steps: [
              '1. 打开空白占位页面',
              '2. 等待主文档加载完成',
              '3. 校验页面标题为 Intentional Blank',
            ],
            expected: ['3. 页面标题精确匹配 Intentional Blank'],
          },
        ],
      },
    }));
    const rev1 = parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'des-rev-1',
      payload: { freeze: true },
    }));
    assert.equal(rev1.data.approved, true);

    // 4. Verify Effective-Test-Gate REJECTS shallow/tautological submissions via run-cases
    const badBatch = parseReceipt(await harness.call('autoskill_browser', {
      args: ['run-cases'],
      stdin: JSON.stringify([
        {
          // 0-action goto-only probe on interactive page -> must fail INTERACTIVE_PAGE_REQUIRES_ACTIONS
          case_id: 'TC-B1-001',
          start_url: `${site.baseUrl}/form-flow.html`,
          no_login: true,
          browser_steps: [['assert', 'contains', 'css=h1', 'Order Checkout Form']],
        },
        {
          // Tautological static heading assertion after action -> must fail TAUTOLOGICAL_STATIC_ASSERTION
          case_id: 'TC-B1-002',
          start_url: `${site.baseUrl}/form-flow.html`,
          no_login: true,
          browser_steps: [
            ['select', 'css=#tier', 'VIP'],
            ['click', 'css=#submit-btn'],
            ['assert', 'contains', 'css=h1', 'Order Checkout Form'],
          ],
        },
      ]),
    }));
    assert.equal(badBatch.data.published_count, 0, JSON.stringify(badBatch.data));
    assert.equal(badBatch.data.failed_count, 2, JSON.stringify(badBatch.data));
    assert.equal(badBatch.data.results[0].code, 'INTERACTIVE_PAGE_REQUIRES_ACTIONS');
    assert.equal(badBatch.data.results[1].code, 'TAUTOLOGICAL_STATIC_ASSERTION');

    // 5. Execute valid multi-step Batch 1 cases via run-cases (warm headless pool verifies in-process!)
    const goodBatch1 = parseReceipt(await harness.call('autoskill_browser', {
      args: ['run-cases'],
      stdin: JSON.stringify([
        {
          case_id: 'TC-B1-001',
          start_url: `${site.baseUrl}/form-flow.html`,
          no_login: true,
          browser_steps: [
            ['fill', 'css=#customer', 'Alice'],
            ['select', 'css=#tier', 'VIP'],
            ['check', 'css=#agree'],
            ['click', 'css=#submit-btn'],
            ['assert', 'contains', 'css=#result-banner', 'Order confirmed: Alice [vip] agreed=true'],
          ],
        },
        {
          case_id: 'TC-B1-002',
          start_url: `${site.baseUrl}/form-flow.html`,
          no_login: true,
          browser_steps: [
            ['fill', 'css=#customer', ''],
            ['select', 'css=#tier', 'VIP'],
            ['click', 'css=#submit-btn'],
            ['assert', 'contains', 'css=#result-banner', 'Validation rejected: customer required'],
          ],
        },
        {
          case_id: 'TC-B1-003',
          start_url: `${site.baseUrl}/blank-display.html`,
          no_login: true,
          browser_steps: [
            ['assert', 'title', 'Intentional Blank'],
          ],
        },
      ]),
    }));
    assert.equal(goodBatch1.data.failed_count, 0, JSON.stringify(goodBatch1.data.results));
    assert.equal(goodBatch1.data.published_count, 3);

    // 6. Batch 2: 2-level nested open Shadow DOM via ["steps"] + case.submit -> cumulative report.build
    parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.append',
      request_id: 'des-app-2',
      payload: {
        features: [
          { feature_id: 'F_SHADOW', module: 'ShadowDOM', title: '双层嵌套Shadow组件交互', kind: 'flow', page_url: `${site.baseUrl}/nested-shadow.html` },
        ],
        scenarios: [
          { scenario_id: 'S_SHADOW_OK', feature_id: 'F_SHADOW', title: '双层Shadow输入令牌并应用生效', type: 'happy_path', method: 'equivalence', expected: '内部Shadow状态更新为 Shadow applied: Neo-7' },
        ],
        cases: [
          {
            case_id: 'TC-B2-001',
            feature_id: 'F_SHADOW',
            scenario_id: 'S_SHADOW_OK',
            module: 'ShadowDOM',
            title: '验证双层嵌套Shadow输入框填写与按钮触发后状态变更',
            preconditions: '双层Shadow页面正常加载',
            steps: [
              '1. 打开双层Shadow组件页核对初始状态',
              '2. 在内部Shadow输入框填写 Neo-7',
              '3. 点击 Apply Token 按钮并核对内部状态文本',
            ],
            expected: ['3. 双层Shadow内部状态显示 Shadow applied: Neo-7'],
          },
        ],
      },
    }));
    const rev2 = parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'des-rev-2',
      payload: { freeze: true },
    }));
    assert.equal(rev2.data.approved, true);

    // Inspect snapshot on 2-level shadow page to grab @refs and run via ["steps"]
    await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/nested-shadow.html`, '--plan', 'TC-B2-001'] });
    const shadowSnap = parseReceipt(await harness.call('autoskill_browser', { args: ['snapshot'] }));
    const snapText = String(shadowSnap?.data?.snapshot || '');
    const inputRef = /textbox "Shadow Token" \[ref=([\w-]+)\]/.exec(snapText)?.[1];
    const btnRef = /button "Apply Token" \[ref=([\w-]+)\]/.exec(snapText)?.[1];
    assert.ok(inputRef && btnRef, `Expected 2-level shadow @refs in snapshot, got:\n${snapText}`);

    const stepsRes = parseReceipt(await harness.call('autoskill_browser', {
      args: ['steps'],
      stdin: JSON.stringify([
        ['fill', `@${inputRef}`, 'Neo-7'],
        ['click', `@${btnRef}`],
        ['assert', 'contains', 'css=#shadow-out', 'Shadow applied: Neo-7'],
      ]),
    }));
    assert.equal(stepsRes.data.completed_steps, 3);

    const sub2 = parseReceipt(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'sub-b2-1',
      payload: {
        case_id: 'TC-B2-001',
        no_login: true,
      },
    }));
    assert.equal(sub2.data.published_ids?.length, 1, JSON.stringify(sub2));

    // Also cover index.html entry so all discovered entry pages are covered before report.build
    parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.append',
      request_id: 'des-app-3',
      payload: {
        out_of_scope: [{ target: `${site.baseUrl}/index.html`, reason: '首页纯目录导航页已在各子页独立验证' }],
      },
    }));
    parseReceipt(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'des-rev-3',
      payload: { freeze: true },
    }));

    const rep = parseReceipt(await harness.call('autoskill_task', {
      operation: 'report.build',
      request_id: 'rep-final',
      payload: {},
    }));
    assert.equal(rep.data.status, 'complete', JSON.stringify(rep.data));
    assert.equal(rep.data.outcome?.in_library, 4);
    assert.equal(rep.data.outcome?.needs_fix?.length ?? 0, 0);

    const projDir = join(workspace, 'projects', rep.data.project_id);
    const savedFunctional = JSON.parse(readFileSync(join(projDir, 'testcases', 'functional-cases.json'), 'utf8'));
    const caseList = Array.isArray(savedFunctional) ? savedFunctional : savedFunctional.cases;
    assert.equal(caseList.length, 4);
  } finally {
    await harness.close();
    await site.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
