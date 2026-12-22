import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { startHttpServer } from '../support/http-harness.mts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { PlaywrightDriver } from '../../skills/autoskill/app/autoskill/replay/playwright-driver.mts';
import { startHarness } from '../../scripts/dsh-harness.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';

const executablePath = process.env.AUTOSKILL_CHROMIUM || '/usr/bin/chromium';
const browserTest = { skip: !existsSync(executablePath) && '需安装 Chromium' };

interface ToolResponse {
  isError?: boolean;
  text: string;
  value?: unknown;
}

interface TaskReceipt {
  request_state?: string;
  data: {
    approved?: boolean;
    failed_count?: number;
    published_count?: number;
    published_ids?: string[];
    results?: unknown;
    snapshot: string;
    actual?: string;
  };
}

function parseTaskReceipt(res: ToolResponse): TaskReceipt {
  assert.equal(res.isError, false, `Unexpected tool error: ${res.text}`);
  return (res.value ?? JSON.parse(res.text.split("\n")[0] ?? '{}')) as TaskReceipt;
}

async function startWildDomServer() {
  const hangingSockets = new Set<ServerResponse>();
  const { url: baseUrl, close: closeServer } = await startHttpServer((req: IncomingMessage, res: ServerResponse) => {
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

  return {
    baseUrl,
    close: () => {
      for (const s of hangingSockets) {
        try { s.end(); } catch { /* ignore */ }
      }
      return closeServer();
    },
  };
}

void test('DSH micro-batch freeze + wild DOM (slow subresource click, unnamed @eN pointer drag, zero-click display page, shadow heading ref, SVG :root, navigation_coverage split)', browserTest, async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-wild-dom-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const site = await startWildDomServer();
  t.after(() => site.close());
  const harness = await startHarness({
    workspace,
    headed: false,
    env: {
      AUTOSKILL_BROWSER: 'system',
      AUTOSKILL_CHROMIUM: executablePath,
      AUTOSKILL_HEADED: '0',
    },
  });
  t.after(() => harness.close());

  // 1. Open standalone SVG :root page to verify :root snapshot resilience
  const openSvg = await harness.call('autoskill_browser', { args: ['open', `${site.baseUrl}/chart.svg`] });
  assert.equal(openSvg.isError, false, openSvg.text);
  const snapSvg = await harness.call('autoskill_browser', { args: ['snapshot'] });
  assert.equal(snapSvg.isError, false, snapSvg.text);

  // 2. Scan 20+ entry links + multiple subpage features, then freeze ONLY Batch 1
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
          url: `${site.baseUrl}/shadow`,
          module: '可访问性',
          visible_controls: [{ feature_id: 'F_SHADOW', role: 'heading', label: '核对影子标题', selector: '#host' }],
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

  // Append & freeze Batch 1 (4 features, leaving F_LATER_INPUT for Batch 2!)
  parseTaskReceipt(await harness.call('autoskill_task', {
    operation: 'design.append',
    request_id: 'des-b1',
    payload: {
      features: [
        { feature_id: 'F_SLOW_NAV', module: '导航跳转', name: '慢资源链接跳转', kind: 'link' },
        { feature_id: 'F_SORT_DRAG', module: '拖拽列表', name: '跨列指针拖拽', kind: 'action' },
        { feature_id: 'F_STATIC_TBL', module: '静态表格', name: '静态表格值核验', kind: 'display' },
        { feature_id: 'F_SHADOW', module: '可访问性', name: '核对影子标题', kind: 'display' },
      ],
      scenarios: [
        { scenario_id: 'S_SLOW_1', feature_id: 'F_SLOW_NAV', type: '成功', method: 'equivalence', expected: '进入慢资源落地页' },
        { scenario_id: 'S_DRAG_1', feature_id: 'F_SORT_DRAG', type: '成功', method: 'equivalence', expected: 'LeftItem 1 拖入右列并显示 Dropped' },
        { scenario_id: 'S_DRAG_2', feature_id: 'F_SORT_DRAG', type: '失败', method: 'equivalence', expect_outcome: 'reject', expected: '未越过列表时不误触发落点状态' },
        { scenario_id: 'S_TBL_1', feature_id: 'F_STATIC_TBL', type: '正常', method: 'equivalence', expected: '显示 Ready-42' },
        { scenario_id: 'S_SHADOW_1', feature_id: 'F_SHADOW', type: '正常', method: 'equivalence', expected: '显示 Shadow heading' },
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
        {
          case_id: 'TC-005',
          feature_id: 'F_SHADOW',
          scenario_id: 'S_SHADOW_1',
          module: '可访问性',
          title: '核对影子标题',
          preconditions: '公开页可访问',
          steps: ['1. 核对影子标题'],
          expected: ['1. 显示 Shadow heading'],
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

  // 3. Verify interactive unnamed <li> / <ul> @eN multi-step pointer drag
  const openDrag = await harness.call('autoskill_browser', {
    args: ['open', `${site.baseUrl}/sortable-lists.html`],
  });
  assert.equal(openDrag.isError, false, openDrag.text);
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

  // 4. Verify & publish TC-001 (item: 1, slow subresource), TC-002 (drag), and TC-003 (item: 3, zero-click static table) via warm run-cases
  const warmBatch = parseTaskReceipt(await harness.call('autoskill_browser', {
    args: ['run-cases'],
    stdin: JSON.stringify([
      {
        item: 1,
        start_url: `${site.baseUrl}/cn-entry.html`,
        no_login: true,
        browser_steps: [
          ['click', 'css=#to-slow'],
          ['assert', 'contains', 'text=慢子资源落地成功', '慢子资源落地成功'],
        ],
      },
      {
        case_id: 'TC-002',
        start_url: `${site.baseUrl}/sortable-lists.html`,
        no_login: true,
        browser_steps: [
          ['drag', 'css=#leftitem-1', 'css=#sortable2'],
          ['assert', 'contains', 'text=Dropped LeftItem 1', 'Dropped LeftItem 1'],
        ],
      },
      {
        item: 3,
        start_url: `${site.baseUrl}/static-table.html`,
        no_login: true,
        browser_steps: [
          ['assert', 'contains', 'text=Ready-42', 'Ready-42'],
        ],
      },
    ]),
  }));
  assert.equal(warmBatch.data.failed_count, 0, JSON.stringify(warmBatch.data.results));
  assert.equal(warmBatch.data.published_count, 3, JSON.stringify(warmBatch.data));

  // 5. Execute TC-005 (single-level Shadow DOM heading ref) + representative cold replay via case.submit
  const openShadow = await harness.call('autoskill_browser', {
    args: ['open', `${site.baseUrl}/shadow`, '--plan', 'TC-005'],
  });
  assert.equal(openShadow.isError, false, openShadow.text);
  const snapShadow = parseTaskReceipt(await harness.call('autoskill_browser', { args: ['snapshot'] })).data;
  const shadowRef = snapShadow.snapshot.match(/heading "Shadow heading".*?ref=(\w+)/)?.[1];
  assert.ok(shadowRef, `Expected shadow heading ref in snapshot: ${snapShadow.snapshot}`);
  const shadowAssert = parseTaskReceipt(await harness.call('autoskill_browser', {
    args: ['assert', 'contains', '@' + shadowRef, 'Shadow heading'],
  })).data;
  assert.equal(shadowAssert.actual, 'Shadow heading');
  const subShadow = parseTaskReceipt(await harness.call('autoskill_task', {
    operation: 'case.submit',
    request_id: 'sub-tc5',
    payload: { case_id: 'TC-005', no_login: true, wait: true },
  }));
  assert.equal(subShadow.data.published_ids?.length, 1, `TC-005 shadow heading should cold-replay & publish: ${JSON.stringify(subShadow)}`);

  const list = projects.listProjects(workspace);
  assert.equal(list.length, 1);
  const firstProject = list[0];
  assert.ok(firstProject);
  const saved = projects.cases(String(firstProject.id), { activeOnly: true, root: workspace });
  assert.equal(saved.length, 4);
});

void test('oversized links use the visible hit area and still respect overlays and offscreen bounds', browserTest, async (t) => {
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const driver = new PlaywrightDriver({ timeout_seconds: 1.5 }, true);
  const page = await browser.newPage();
  driver.page = page;
  const setContentAndSettle = async (html: string): Promise<void> => {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))',
    );
  };
  const link = '<a id="big" href="#done"><div style="width:10001px;height:10001px">Open</div></a>';
  const click = () => driver.act({ by: 'css', value: '#big' }, 'click', undefined);
  await setContentAndSettle(link + '<div style="position:fixed;inset:0">Overlay</div>');
  await assert.rejects(click, { category: 'target_occluded' });
  await setContentAndSettle('<style>#big{position:fixed;left:-20000px}</style>' + link);
  await assert.rejects(click, { category: 'target_not_actionable' });
  assert.equal(page.url(), 'about:blank');
  await setContentAndSettle(link);
  await click();
  await page.waitForURL('**#done', { timeout: 5000 });
});
