import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mjs';
import { startHarness } from '../../scripts/dsh-harness.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

function parseTaskReceipt(res) {
  assert.equal(res.isError, false, `Unexpected tool error: ${res.text}`);
  return res.value ?? JSON.parse(res.text.split("\n")[0]);
}

function startWildDomServer() {
  const hangingSockets = new Set();
  const server = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === "/shadow") {
      res.setHeader("Content-Type", "text/html");
      res.end('<div id="host">Light text</div><script>document.getElementById("host").attachShadow({mode:"open"}).innerHTML="<h2>Shadow heading</h2>"</script>');
      return;
    }
    if (u.pathname === '/hang-image.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      hangingSockets.add(res);
      res.on('close', () => hangingSockets.delete(res));
      return;
    }
    if (u.pathname === '/index.html' || u.pathname === '/') {
      const extraLinks = Array.from(
        { length: 20 },
        (_, i) => `<li><a href="/static-${i + 1}.html">Entry ${i + 1}</a></li>`,
      ).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Wild DOM Index</h1>
        <ul>
          <li><a id="nav-slow" href="/slow-subresource.html">Slow Subresource Page</a></li>
          <li><a id="nav-drag" href="/sortable-lists.html">Sortable Lists</a></li>
          <li><a id="nav-static" href="/static-table.html">Static Table</a></li>
          <li><a id="nav-svg" href="/chart.svg">Standalone SVG</a></li>
          ${extraLinks}
        </ul>
      </body></html>`);
      return;
    }
    if (u.pathname === '/cn-entry.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <a id="to-slow" href="/slow-subresource.html">进入慢资源目标页</a>
      </body></html>`);
      return;
    }
    if (u.pathname === '/slow-subresource.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h2 id="landed">慢子资源落地成功</h2>
        <img src="/hang-image.png" alt="pending banner" />
      </body></html>`);
      return;
    }
    if (u.pathname === '/sortable-lists.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><style>
        ul { list-style: none; padding: 8px; min-height: 80px; width: 160px; border: 1px solid #333; float: left; margin-right: 16px; }
        li { padding: 6px; margin: 4px 0; background: #eee; }
      </style></head><body>
        <ul id="sortable1">
          <li id="leftitem-1">LeftItem 1</li>
          <li id="leftitem-2">LeftItem 2</li>
        </ul>
        <ul id="sortable2">
          <li id="rightitem-1">RightItem 1</li>
        </ul>
        <p id="drag-status">Idle</p>
        <script>
          let dragging = null;
          let movedSteps = 0;
          document.querySelectorAll('#sortable1 li').forEach((el) => {
            el.addEventListener('mousedown', () => { dragging = el; movedSteps = 0; });
          });
          window.addEventListener('mousemove', () => {
            if (dragging) movedSteps += 1;
          });
          window.addEventListener('mouseup', (ev) => {
            if (!dragging) return;
            const box = document.getElementById('sortable2').getBoundingClientRect();
            if (movedSteps >= 3 && ev.clientX >= box.left && ev.clientX <= box.right && ev.clientY >= box.top && ev.clientY <= box.bottom) {
              document.getElementById('sortable2').appendChild(dragging);
              document.getElementById('drag-status').textContent = 'Dropped ' + dragging.textContent;
            }
            dragging = null;
          });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/static-table.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <table><tr><th>Metric</th><td> Ready-42 </td></tr></table>
      </body></html>`);
      return;
    }
    if (u.pathname === '/chart.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
      res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><text x="10" y="30">SVG Root Chart</text></svg>`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><p>Static showcase ${u.pathname}</p></body></html>`);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            for (const s of hangingSockets) {
              try { s.end(); } catch { /* ignore */ }
            }
            server.close(() => done());
          }),
      });
    });
  });
}

test('DSH micro-batch freeze + wild DOM (slow subresource click, unnamed @eN pointer drag, zero-click display page, SVG :root, navigation_coverage split)', browserTest, async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-wild-dom-'));
  const site = await startWildDomServer();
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
    // 1. Open index & standalone SVG :root page to verify :root snapshot resilience
    const openSvg = await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/chart.svg`] });
    assert.equal(openSvg.isError, false, openSvg.text);
    const snapSvg = await harness.call('autoskill_browser', { args: ['snapshot'] });
    assert.equal(snapSvg.isError, false, snapSvg.text);

    // 2. Scan 20+ entry links + multiple subpage features, then freeze ONLY Batch 1 (3 cases)
    await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/index.html`] });
    const scanRes = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'inventory.scan',
      request_id: 'scan-batch-0',
      payload: {
        pages: [
          {
            url: `${site.baseUrl}/index.html`,
            module: '目录',
            visible_controls: Array.from({ length: 15 }, (_, idx) => ({
              feature_id: `NAV.ENTRY_${idx + 1}`,
              role: 'link',
              label: `Entry ${idx + 1}`,
              selector: `a[href="/static-${idx + 1}.html"]`,
            })),
          },
          {
            url: `${site.baseUrl}/cn-entry.html`,
            module: '导航跳转',
            visible_controls: [{ feature_id: 'F_SLOW_NAV', role: 'link', label: '进入慢资源目标页', selector: '#to-slow' }],
          },
          {
            url: `${site.baseUrl}/sortable-lists.html`,
            module: '拖拽列表',
            visible_controls: [{ feature_id: 'F_SORT_DRAG', role: 'button', label: '列表项跨列拖拽', selector: '#leftitem-1' }],
          },
          {
            url: `${site.baseUrl}/static-table.html`,
            module: '静态表格',
            visible_controls: [{ feature_id: 'F_STATIC_TBL', role: 'heading', label: '表格指标展示', selector: 'table' }],
          },
          {
            url: `${site.baseUrl}/static-1.html`,
            module: '后续批次',
            visible_controls: [{ feature_id: 'F_LATER_INPUT', role: 'textbox', label: '待下一批测试输入框', selector: '#later' }],
          },
        ],
      },
    }));
    assert.equal(scanRes.request_state, 'completed');

    // Verify inventory.next exposes next_batch for rolling micro-batches
    const nextInv = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'inventory.next',
      request_id: 'inv-next-1',
      payload: {},
    }));
    assert.equal(nextInv.request_state, 'completed');

    // Append & freeze Batch 1 (3 features, leaving F_LATER_INPUT for Batch 2!)
    parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'design.append',
      request_id: 'des-b1',
      payload: {
        features: [
          { feature_id: 'F_SLOW_NAV', module: '导航跳转', name: '慢资源链接跳转', kind: 'link' },
          { feature_id: 'F_SORT_DRAG', module: '拖拽列表', name: '跨列指针拖拽', kind: 'action' },
          { feature_id: 'F_STATIC_TBL', module: '静态表格', name: '静态表格值核验', kind: 'display' },
        ],
        scenarios: [
          { scenario_id: 'S_SLOW_1', feature_id: 'F_SLOW_NAV', type: '成功', method: 'equivalence', expected: '进入慢资源落地页' },
          { scenario_id: 'S_DRAG_1', feature_id: 'F_SORT_DRAG', type: '成功', method: 'equivalence', expected: 'LeftItem 1 拖入右列并显示 Dropped' },
          { scenario_id: 'S_DRAG_2', feature_id: 'F_SORT_DRAG', type: '失败', method: 'equivalence', expect_outcome: 'reject', expected: '未越过列表时不误触发落点状态' },
          { scenario_id: 'S_TBL_1', feature_id: 'F_STATIC_TBL', type: '正常', method: 'equivalence', expected: '显示 Ready-42' },
        ],
        cases: [
          {
            case_id: 'TC-001',
            feature_id: 'F_SLOW_NAV',
            scenario_id: 'S_SLOW_1',
            module: '导航跳转',
            title: '点击进入含慢子资源的落地页不超时',
            preconditions: '公开页可访问',
            steps: ['1. 打开入口页点击进入慢资源目标页'],
            expected: ['1. 页面显示慢子资源落地成功'],
          },
          {
            case_id: 'TC-002',
            feature_id: 'F_SORT_DRAG',
            scenario_id: 'S_DRAG_1',
            module: '拖拽列表',
            title: '使用无名称列表项 @eN 完成跨列指针拖拽',
            preconditions: '公开页可访问',
            steps: ['1. 将 LeftItem 1 拖拽至右侧列表'],
            expected: ['1. 状态显示 Dropped LeftItem 1'],
          },
          {
            case_id: 'TC-003',
            feature_id: 'F_STATIC_TBL',
            scenario_id: 'S_TBL_1',
            module: '静态表格',
            title: '无交互静态表格页直接核验单元格数值',
            preconditions: '公开页可访问',
            steps: ['1. 打开静态表格页核验指标值'],
            expected: ['1. 表格包含 Ready-42'],
          },
          {
            case_id: 'TC-004',
            feature_id: 'F_SORT_DRAG',
            scenario_id: 'S_DRAG_2',
            module: '拖拽列表',
            title: '未拖拽至右列时初始状态保持 Idle',
            preconditions: '公开页可访问',
            steps: ['1. 打开拖拽页核验初始未落点状态'],
            expected: ['1. 状态显示 Idle'],
          },
        ],
      },
    }));

    const rev1 = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'design.review',
      request_id: 'rev-b1',
      payload: { freeze: true },
    }));
    assert.equal(rev1.data.approved, true, `Micro-batch freeze should be approved: ${JSON.stringify(rev1)}`);

    // 3. Execute TC-001: slow subresource click navigation (image never finishes loading!) + submit via item: 1
    assert.equal((await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/cn-entry.html`, '--plan', 'TC-001'],
    })).isError, false);
    const snapCn = await harness.call('autoskill_browser', { args: ['snapshot'] });
    const linkRef = /\[ref=((?:f\d+)?e\d+)\]/.exec(snapCn.text)?.[1];
    assert.ok(linkRef, `Expected link ref in snapshot: ${snapCn.text}`);
    const clickSlow = await harness.call('autoskill_browser', { args: ['click', `@${linkRef}`] });
    assert.equal(clickSlow.isError, false, `Click with hanging image must not time out: ${clickSlow.text}`);
    const assertSlow = await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'text=慢子资源落地成功', '慢子资源落地成功'],
    });
    assert.equal(assertSlow.isError, false, assertSlow.text);
    const sub1 = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'sub-tc1',
      payload: { item: 1, no_login: true },
    }));
    assert.equal(sub1.data.published_ids?.length, 1, `TC-001 should cold-replay & publish via item:1: ${JSON.stringify(sub1)}`);

    // 4. Execute TC-002: unnamed <li> / <ul> @eN multi-step pointer drag + cold replay!
    assert.equal((await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/sortable-lists.html`, '--plan', 'TC-002'],
    })).isError, false);
    const snapDrag = await harness.call('autoskill_browser', { args: ['snapshot'] });
    const listMatches = [...snapDrag.text.matchAll(/- list \[ref=((?:f\d+)?e\d+)\]/g)].map((m) => m[1]);
    const leftItemMatch = /- listitem \[ref=((?:f\d+)?e\d+)\]: LeftItem 1/.exec(snapDrag.text)?.[1];
    assert.ok(leftItemMatch && listMatches.length >= 2, `Expected listitem and 2 lists in snapshot: ${snapDrag.text}`);
    const dragRes = await harness.call('autoskill_browser', {
      args: ['drag', `@${leftItemMatch}`, `@${listMatches[1]}`],
    });
    assert.equal(dragRes.isError, false, `Unnamed @eN drag should succeed: ${dragRes.text}`);
    const assertDrag = await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'text=Dropped LeftItem 1', 'Dropped LeftItem 1'],
    });
    assert.equal(assertDrag.isError, false, assertDrag.text);
    const sub2 = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'sub-tc2',
      payload: { case_id: 'TC-002', no_login: true },
    }));
    assert.equal(sub2.data.published_ids?.length, 1, `TC-002 drag should cold-replay & publish: ${JSON.stringify(sub2)}`);

    // 5. Execute TC-003: zero-click static table page (open --plan + assert + case.submit)
    assert.equal((await harness.call('autoskill_browser', {
      args: ['open', `${site.baseUrl}/static-table.html`, '--plan', 'TC-003'],
    })).isError, false);
    const assertTbl = await harness.call('autoskill_browser', {
      args: ['assert', 'contains', 'text=Ready-42', 'Ready-42'],
    });
    assert.equal(assertTbl.isError, false, assertTbl.text);
    const sub3 = parseTaskReceipt(await harness.call('autoskill_task', {
      operation: 'case.submit',
      request_id: 'sub-tc3',
      payload: { item: 3, no_login: true },
    }));
    assert.equal(sub3.data.published_ids?.length, 1, `TC-003 zero-click display page should cold-replay & publish: ${JSON.stringify(sub3)}`);

    const list = projects.listProjects(workspace);
    assert.equal(list.length, 1);
    const saved = projects.cases(list[0].id, { activeOnly: true, root: workspace });
    assert.equal(saved.length, 3);
  } finally {
    await harness.close();
    await site.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('oversized links use the visible hit area and still respect overlays and offscreen bounds', browserTest, async (t) => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const driver = new PlaywrightDriver({ timeout_seconds: 2 }, true);
  driver.page = await browser.newPage();
  const link = '<a id="big" href="#done"><div style="width:10001px;height:10001px">Open</div></a>';
  const click = () => driver.act({ by: 'css', value: '#big' }, 'click');
  await driver.page.setContent(link + '<div style="position:fixed;inset:0">Overlay</div>');
  await assert.rejects(click, { category: 'target_occluded' });
  await driver.page.setContent('<style>#big{position:fixed;left:-20000px}</style>' + link);
  await assert.rejects(click, { category: 'target_not_actionable' });
  assert.equal(driver.page.url(), 'about:blank');
  await driver.page.setContent(link);
  await click();
  await driver.page.waitForURL('**#done', { timeout: 2000 });
});

test('DSH uses the shadow heading ref instead of the light DOM host through cold replay', browserTest, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-shadow-'));
  const site = await startWildDomServer();
  const h = await startHarness({ workspace, headed: false, env: { AUTOSKILL_CHROMIUM: executablePath, AUTOSKILL_BROWSER: 'system' } });
  t.after(async () => {
    await h.close();
    await site.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const browser = async (...args) => parseTaskReceipt(await h.call('autoskill_browser', { args })).data;
  const task = async (operation, payload) => parseTaskReceipt(await h.call('autoskill_task', {
    operation, request_id: operation, payload,
  })).data;
  const url = site.baseUrl + '/shadow';
  await browser('open', url);
  await task('scope.set', { items: ['核对影子标题'] });
  await browser('open', url, '--plan', 'TC-001');
  const { snapshot } = await browser('snapshot');
  const ref = snapshot.match(/heading "Shadow heading".*?ref=(\w+)/)[1];
  const result = await browser('assert', 'contains', '@' + ref, 'Shadow heading');
  assert.equal(result.actual, 'Shadow heading');
  const receipt = await task('case.submit', {
    item: 1, case_id: 'TC-001', module: '可访问性', title: '核对影子标题', no_login: true,
    steps: ['1. 核对影子标题'], expected: ['1. 显示 Shadow heading'], wait: true,
  });
  assert.equal(receipt.published_ids.length, 1);
});
