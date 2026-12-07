// Batch gridline audit: open every dashboard page and overlay, draw guides with probe.js and collect misses.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = join(ROOT, 'scripts', 'gridlines', 'probe.js');
const WIDTHS = [[1440, 900], [390, 844]];
const READY_TIMEOUT_MS = 15_000;
const SETTLE_MS = 600;
const PAGE_READY = '#view:not([aria-busy="true"]) .page-head';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export const SCENARIOS = [
  { name: 'dashboard', label: '总览', route: 'dashboard?range=all', ready: '#view .kpis', steps: [], widths: [1440, 390], focus: null },
  { name: 'cases', label: '测试用例', route: 'cases?range=all', ready: '#view .project-folders', steps: [], widths: [1440, 390], focus: null },
  { name: 'load-tests', label: '压测记录', route: 'load-tests', ready: '#view .load-mode-tabs', steps: [], widths: [1440, 390], focus: null },
  { name: 'project-materials', label: '知识库', route: 'project-materials', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'case-plans', label: '测试用例表', route: 'case-plans?projects=stock-room', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'diagnostics', label: '运行诊断', route: 'diagnostics', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'runs', label: '执行记录', route: 'runs?range=all', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'schedules', label: '定时任务', route: 'schedules', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'data', label: '数据管理', route: 'data', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
  { name: 'run-detail', label: '执行详情', route: 'runs/run-demo-05?range=all', ready: '#view .result', steps: [], widths: [1440, 390], focus: null },
  { name: 'load-report-performance', label: '性能测试报告', route: 'load-tests/load-demo-performance', ready: '#view .load-dashboard', steps: [], widths: [1440, 390], focus: null },
  { name: 'load-report-stress', label: '压力测试报告', route: 'load-tests/load-demo-stress', ready: '#view .load-dashboard', steps: [], widths: [1440, 390], focus: null },
  {
    name: 'case-inspector-ui',
    label: '页面用例详情',
    route: 'cases?range=all&projects=runoob',
    ready: '#layer .drawer',
    steps: ['#view button:text-is("读者从首页进入Python3基础语法章节")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'case-inspector-api',
    label: '接口用例详情',
    route: 'cases?range=all&projects=stock-room',
    ready: '#layer .drawer',
    steps: ['#view button:text-is("读取可售库存")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'case-editor',
    label: '编辑用例',
    route: 'cases?range=all&projects=stock-room',
    ready: '#layer .drawer',
    steps: ['#view button[aria-label="更多操作 ST-API-001"]', '[role="menuitem"]:text-is("编辑")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'confirm-delete',
    label: '删除确认',
    route: 'cases?range=all&projects=stock-room',
    ready: '#layer [role="alertdialog"]',
    steps: ['#view button[aria-label="更多操作 ST-API-001"]', '[role="menuitem"]:text-is("删除")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'replay-settings',
    label: '回放设置',
    route: 'dashboard?range=all',
    ready: '#scope .menu.settings',
    steps: ['#scope button:has-text("回放设置")'],
    widths: [1440, 390],
    focus: '#scope .pop',
  },
  {
    name: 'project-menu',
    label: '项目范围菜单',
    route: 'dashboard?range=all',
    ready: '#scope .menu',
    steps: ['#scope button[aria-label="筛选项目"]'],
    widths: [1440, 390],
    focus: '#scope .pop',
  },
  {
    name: 'range-menu',
    label: '时间范围菜单',
    route: 'dashboard?range=all',
    ready: '#scope .menu',
    steps: ['#scope button[aria-label="筛选时间范围"]'],
    widths: [1440, 390],
    focus: '#scope .pop',
  },
  {
    name: 'schedule-new',
    label: '新建定时任务',
    route: 'schedules',
    ready: '#layer .drawer',
    steps: ['#view .page-head button:has-text("新建定时任务")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'load-launcher',
    label: '新建压测',
    route: 'load-tests',
    ready: '#layer .drawer',
    steps: ['#view button:has-text("新建压测")'],
    widths: [1440, 390],
    focus: '#layer',
  },
  {
    name: 'run-launch',
    label: '启动后的执行详情',
    route: 'cases?range=all&projects=stock-room',
    ready: '#view .run-summary',
    steps: ['#view tbody button:text-is("运行") >> nth=0'],
    widths: [1440, 390],
    focus: null,
  },
  {
    name: 'nav-drawer',
    label: '手机导航',
    route: 'dashboard?range=all',
    ready: '.side[data-nav-open="true"] .side-panel',
    steps: ['.side .nav-toggle'],
    widths: [390],
    focus: '.side',
  },
];

const SETTLED = `() => document.fonts.ready.then(() => !document.getAnimations().some((a) => {
  const timing = a.effect && a.effect.getComputedTiming();
  return a.playState === 'running' && timing && Number.isFinite(timing.endTime);
}))`;

const REGIONS = `(selector) => {
  const shown = (el) => {
    if (getComputedStyle(el).visibility === 'hidden') return false;
    for (let a = el; a; a = a.parentElement) if (parseFloat(getComputedStyle(a).opacity) === 0) return false;
    return true;
  };
  return [...new Set(document.querySelectorAll(selector))].filter((c) => {
    const r = c.getBoundingClientRect();
    return r.width > 120 && r.height > 24 && shown(c);
  }).map((c) => ({
    region: c.closest('#layer, .menu, .side[data-nav-open="true"] .side-panel') ? 'overlay' : c.closest('.side, .scope') ? 'shell' : 'page',
    hint: c.tagName.toLowerCase() + [...c.classList].slice(0, 2).map((n) => '.' + n).join(''),
  }));
}`;

const CONTAINERS = `(focus) => {
  const all = window.__gridlines.containers.join(', ');
  return focus ? \`:is(\${focus}, \${focus} *):is(\${all})\` : all;
}`;

async function startPreviewServer() {
  const server = createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0];
    const target = resolve(ROOT, cleanUrl.replace(/^\/+/, ''));
    if (!target.startsWith(ROOT) || !existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' });
    res.end(readFileSync(target));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/preview/dashboard.html`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function parseArgs(argv) {
  const args = { url: null, chromium: null, scheme: 'light', only: null, out: '.gridlines', failOnMiss: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url') args.url = argv[++i];
    else if (a === '--chromium') args.chromium = argv[++i];
    else if (a === '--scheme') args.scheme = argv[++i];
    else if (a === '--only') args.only = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--fail-on-miss') args.failOnMiss = true;
    else throw new Error(`未知参数：${a}`);
  }
  const names = new Set(SCENARIOS.map((s) => s.name));
  args.selected = args.only ? args.only.split(',').map((s) => s.trim()).filter(Boolean) : [...names].sort();
  const unknown = args.selected.filter((n) => !names.has(n)).sort();
  if (unknown.length) {
    throw new Error(`未知场景：${unknown.join('、')}`);
  }
  return args;
}

function captureName(scenario, width, scheme) {
  return `${scenario.name}-${width}${scheme === 'dark' ? '-dark' : ''}`;
}

async function openState(page, base, scenario, scheme) {
  await page.goto(`${base}#/${scenario.route}`, { waitUntil: 'domcontentloaded' });
  for (const step of scenario.steps) {
    await page.locator(step).first().click({ timeout: READY_TIMEOUT_MS });
  }
  await page.locator(scenario.ready).first().waitFor({ state: 'visible', timeout: READY_TIMEOUT_MS });
  await page.evaluate((s) => { document.documentElement.dataset.theme = s; }, scheme);
  await page.waitForFunction(SETTLED, null, { timeout: READY_TIMEOUT_MS });
  await new Promise((r) => setTimeout(r, SETTLE_MS));
}

async function measure(audit, context, base, scenario, width, scheme) {
  const name = captureName(scenario, width, scheme);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  let containers;
  let regions;
  try {
    await openState(page, base, scenario, scheme);
    await page.addScriptTag({ path: PROBE });
    const selector = await page.evaluate(CONTAINERS, scenario.focus);
    containers = await page.evaluate((c) => window.__gridlines({ containers: c }), selector);
    regions = await page.evaluate(REGIONS, selector);
    await page.screenshot({ path: join(audit.out, `${name}.png`) });
  } catch (error) {
    audit.uncovered.push({
      capture: name,
      scenario: scenario.name,
      label: scenario.label,
      width,
      scheme,
      error: String(error?.message || error).split(/\r?\n/)[0],
    });
    return;
  } finally {
    await page.close();
  }
  for (const [idx, c] of containers.entries()) Object.assign(c, regions[idx] || {});
  const capture = {
    capture: name,
    scenario: scenario.name,
    label: scenario.label,
    width,
    scheme,
    route: scenario.route,
    page_errors: errors,
    containers,
  };
  writeFileSync(join(audit.out, `${name}.json`), JSON.stringify(capture, null, 1), 'utf8');
  audit.captures.push(capture);
}

async function runAudit(args, base, executablePath) {
  const audit = { out: resolve(args.out), captures: [], uncovered: [] };
  mkdirSync(audit.out, { recursive: true });
  const schemes = args.scheme === 'both' ? ['light', 'dark'] : [args.scheme];
  const selected = new Set(args.selected);
  const scenarios = SCENARIOS.filter((s) => selected.has(s.name));
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    for (const scheme of schemes) {
      for (const [width, height] of WIDTHS) {
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: 2,
          colorScheme: scheme,
          bypassCSP: true,
        });
        for (const scenario of scenarios) {
          if (scenario.widths.includes(width)) {
            await measure(audit, context, base, scenario, width, scheme);
          }
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  return audit;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function writeReport(audit, args, target) {
  const rows = audit.captures.map((c) => ({
    capture: c.capture,
    scenario: c.scenario,
    width: c.width,
    scheme: c.scheme,
    misses: c.containers.reduce((acc, item) => acc + item.outliers.length, 0),
    shell_misses: c.containers.filter((i) => i.region === 'shell').reduce((acc, i) => acc + i.outliers.length, 0),
  }));
  const grouped = {};
  for (const c of audit.captures) {
    for (const cont of c.containers) {
      const region = cont.region || 'page';
      const title = `${cont.container} (${cont.hint || '?'})`;
      for (const miss of cont.outliers) {
        grouped[region] ||= {};
        grouped[region][title] ||= {};
        grouped[region][title][miss.edge] ||= new Map();
        const key = `${miss.px}\0${miss.line}\0${miss.item}`;
        if (!grouped[region][title][miss.edge].has(key)) {
          grouped[region][title][miss.edge].set(key, { px: miss.px, line: miss.line, item: miss.item, captures: [] });
        }
        const entry = grouped[region][title][miss.edge].get(key);
        if (!entry.captures.includes(c.capture)) entry.captures.push(c.capture);
      }
    }
  }
  const misses = {};
  for (const [region, containers] of Object.entries(grouped)) {
    misses[region] = {};
    for (const [title, edges] of Object.entries(containers)) {
      misses[region][title] = {};
      for (const [edge, map] of Object.entries(edges)) {
        misses[region][title][edge] = [...map.values()].sort((a, b) => b.captures.length - a.captures.length);
      }
    }
  }
  const report = {
    target,
    scheme: args.scheme,
    scenarios: args.selected,
    captures: rows,
    misses,
    uncovered: audit.uncovered,
    page_errors: audit.captures.filter((c) => c.page_errors.length).map((c) => ({ capture: c.capture, errors: c.page_errors })),
    probe_sha256: createHash('sha256').update(readFileSync(PROBE)).digest('hex'),
  };
  writeFileSync(join(audit.out, 'report.json'), JSON.stringify(report, null, 1), 'utf8');
  return rows;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const exe = args.chromium || process.env.AUTOSKILL_CHROMIUM;
  if (!exe || !existsSync(exe)) {
    process.stderr.write('找不到 Chromium：请用 --chromium 或 AUTOSKILL_CHROMIUM 指定浏览器可执行文件。\n');
    return 2;
  }
  let audit;
  let target;
  if (args.url) {
    target = args.url.replace(/\/+$/, '') + '/';
    audit = await runAudit(args, target, exe);
  } else {
    const srv = await startPreviewServer();
    try {
      target = srv.url;
      audit = await runAudit(args, target, exe);
    } finally {
      await srv.close();
    }
  }
  const rows = writeReport(audit, args, target);
  const total = rows.reduce((acc, r) => acc + r.misses, 0);
  const shell = rows.reduce((acc, r) => acc + r.shell_misses, 0);
  process.stdout.write(`参考线检查完成：${rows.length} 张截图，偏离 ${total} 条（外壳 ${shell} 条），未覆盖 ${audit.uncovered.length} 个状态。\n`);
  return args.failOnMiss && total ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
