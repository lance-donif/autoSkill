// Batch gridline audit: open every dashboard page and overlay, draw guides with probe.js and collect misses.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isInside } from './lib/path-utils.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = join(ROOT, 'scripts', 'gridlines', 'probe.js');
const WIDTHS = [[1440, 900], [390, 844]];
const READY_TIMEOUT_MS = 15_000;
const SETTLE_MS = 600;
const PAGE_READY = '#view:not([aria-busy="true"]) .page-head';

import type { BrowserContext, Page } from 'playwright-core';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

interface Scenario {
  name: string;
  label: string;
  route: string;
  ready: string;
  steps: string[];
  widths: number[];
  focus: string | null;
}

interface ParsedArgs {
  url: string | null;
  chromium: string | null;
  scheme: 'light' | 'dark' | 'both';
  only: string | null;
  out: string;
  failOnMiss: boolean;
  selected: string[];
}

interface OutlierItem {
  px: number;
  line: number;
  item: string;
}

interface ContainerResult {
  container: string;
  hint?: string;
  region?: string;
  outliers: OutlierItem[];
}

interface RegionHint {
  region: string;
  hint: string;
}

interface CaptureRecord {
  capture: string;
  scenario: string;
  label: string;
  width: number;
  scheme: 'light' | 'dark';
  route: string;
  page_errors: string[];
  containers: ContainerResult[];
}

interface UncoveredRecord {
  capture: string;
  scenario: string;
  label: string;
  width: number;
  scheme: 'light' | 'dark';
  error: string;
}

interface AuditState {
  out: string;
  captures: CaptureRecord[];
  uncovered: UncoveredRecord[];
}

interface MissGroupEntry {
  px: number;
  line: number;
  item: string;
  captures: string[];
}

interface GridlinesProbeGlobal {
  __gridlines: ((opts: { containers: string }) => ContainerResult[]) & {
    containers: string[];
  };
}

interface BrowserDomGlobal {
  document: {
    documentElement: {
      dataset: Record<string, string>;
    };
  };
}

export const SCENARIOS: Scenario[] = [
  { name: 'dashboard', label: '总览', route: 'dashboard?range=all', ready: '#view .kpis', steps: [], widths: [1440, 390], focus: null },
  { name: 'cases', label: '测试用例', route: 'cases?range=all', ready: '#view .project-folders', steps: [], widths: [1440, 390], focus: null },
  { name: 'load-tests', label: '压测记录', route: 'load-tests', ready: '#view .load-mode-tabs', steps: [], widths: [1440, 390], focus: null },
  { name: 'project-materials', label: '知识库', route: 'project-materials', ready: PAGE_READY, steps: [], widths: [1440, 390], focus: null },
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

async function startPreviewServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const cleanUrl = (req.url || '/').split('?')[0] ?? '/';
    const target = resolve(ROOT, cleanUrl.replace(/^\/+/, ''));
    if (!isInside(ROOT, target) || !existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' });
    res.end(readFileSync(target));
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/preview/dashboard.html`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    url: null,
    chromium: null,
    scheme: 'light',
    only: null,
    out: '.gridlines',
    failOnMiss: false,
    selected: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url') args.url = argv[++i] ?? null;
    else if (a === '--chromium') args.chromium = argv[++i] ?? null;
    else if (a === '--scheme') {
      const val = argv[++i] ?? 'light';
      args.scheme = val === 'dark' || val === 'both' ? val : 'light';
    } else if (a === '--only') args.only = argv[++i] ?? null;
    else if (a === '--out') args.out = argv[++i] ?? '.gridlines';
    else if (a === '--fail-on-miss') args.failOnMiss = true;
    else {
      throw new Error(`未知参数：${a ?? ''}`);
    }
  }
  const names = new Set(SCENARIOS.map((s) => s.name));
  args.selected = args.only ? args.only.split(',').map((s) => s.trim()).filter(Boolean) : [...names].sort();
  const unknown = args.selected.filter((n) => !names.has(n)).sort();
  if (unknown.length) {
    throw new Error(`未知场景：${unknown.join('、')}`);
  }
  return args;
}

function captureName(scenario: Scenario, width: number, scheme: 'light' | 'dark'): string {
  return `${scenario.name}-${width}${scheme === 'dark' ? '-dark' : ''}`;
}

async function openState(page: Page, base: string, scenario: Scenario, scheme: 'light' | 'dark'): Promise<void> {
  await page.goto(`${base}#/${scenario.route}`, { waitUntil: 'domcontentloaded' });
  for (const step of scenario.steps) {
    await page.locator(step).first().click({ timeout: READY_TIMEOUT_MS });
  }
  await page.locator(scenario.ready).first().waitFor({ state: 'visible', timeout: READY_TIMEOUT_MS });
  await page.evaluate((s: string) => {
    const dom = globalThis as unknown as BrowserDomGlobal;
    dom.document.documentElement.dataset.theme = s;
  }, scheme);
  await page.waitForFunction(SETTLED, null, { timeout: READY_TIMEOUT_MS });
  await new Promise((r) => setTimeout(r, SETTLE_MS));
}

async function measure(
  audit: AuditState,
  context: BrowserContext,
  base: string,
  scenario: Scenario,
  width: number,
  scheme: 'light' | 'dark',
): Promise<void> {
  const name = captureName(scenario, width, scheme);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  let containers: ContainerResult[];
  let regions: RegionHint[];
  try {
    await openState(page, base, scenario, scheme);
    await page.addScriptTag({ path: PROBE });
    const selector = (await page.evaluate(CONTAINERS, scenario.focus)) as string;
    containers = await page.evaluate((c: string) => {
      const g = globalThis as unknown as GridlinesProbeGlobal;
      return g.__gridlines({ containers: c });
    }, selector);
    regions = (await page.evaluate(REGIONS, selector)) as RegionHint[];
    await page.screenshot({ path: join(audit.out, `${name}.png`) });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    audit.uncovered.push({
      capture: name,
      scenario: scenario.name,
      label: scenario.label,
      width,
      scheme,
      error: msg.split(/\r?\n/)[0] ?? msg,
    });
    return;
  } finally {
    await page.close();
  }
  for (const [idx, c] of containers.entries()) {
    Object.assign(c, regions[idx] || {});
  }
  const capture: CaptureRecord = {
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

async function runAudit(args: ParsedArgs, base: string, executablePath: string): Promise<AuditState> {
  const audit: AuditState = { out: resolve(args.out), captures: [], uncovered: [] };
  mkdirSync(audit.out, { recursive: true });
  const schemes: Array<'light' | 'dark'> = args.scheme === 'both' ? ['light', 'dark'] : [args.scheme];
  const selected = new Set(args.selected);
  const scenarios = SCENARIOS.filter((s) => selected.has(s.name));
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    for (const scheme of schemes) {
      for (const pair of WIDTHS) {
        const width = pair[0] ?? 1440;
        const height = pair[1] ?? 900;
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

interface ReportRow {
  capture: string;
  scenario: string;
  width: number;
  scheme: 'light' | 'dark';
  misses: number;
  shell_misses: number;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function writeReport(audit: AuditState, args: ParsedArgs, target: string): ReportRow[] {
  const rows: ReportRow[] = audit.captures.map((c) => ({
    capture: c.capture,
    scenario: c.scenario,
    width: c.width,
    scheme: c.scheme,
    misses: c.containers.reduce((acc, item) => acc + item.outliers.length, 0),
    shell_misses: c.containers.filter((i) => i.region === 'shell').reduce((acc, i) => acc + i.outliers.length, 0),
  }));
  const grouped: Record<string, Record<string, Record<string, Map<string, MissGroupEntry>>>> = {};
  for (const c of audit.captures) {
    for (const cont of c.containers) {
      const region = cont.region || 'page';
      const title = `${cont.container} (${cont.hint || '?'})`;
      for (const miss of cont.outliers) {
        const edge = (miss as unknown as { edge: string }).edge;
        const regionBucket = (grouped[region] ??= {});
        const titleBucket = (regionBucket[title] ??= {});
        const edgeMap = (titleBucket[edge] ??= new Map<string, MissGroupEntry>());
        const key = `${miss.px}\0${miss.line}\0${miss.item}`;
        let entry = edgeMap.get(key);
        if (!entry) {
          entry = { px: miss.px, line: miss.line, item: miss.item, captures: [] };
          edgeMap.set(key, entry);
        }
        if (!entry.captures.includes(c.capture)) entry.captures.push(c.capture);
      }
    }
  }
  const misses: Record<string, Record<string, Record<string, MissGroupEntry[]>>> = {};
  for (const [region, containers] of Object.entries(grouped)) {
    const regionOut: Record<string, Record<string, MissGroupEntry[]>> = {};
    misses[region] = regionOut;
    for (const [title, edges] of Object.entries(containers)) {
      const titleOut: Record<string, MissGroupEntry[]> = {};
      regionOut[title] = titleOut;
      for (const [edge, map] of Object.entries(edges)) {
        titleOut[edge] = [...map.values()].sort((a, b) => b.captures.length - a.captures.length);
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

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  const exe = args.chromium || process.env.AUTOSKILL_CHROMIUM;
  if (!exe || !existsSync(exe)) {
    process.stderr.write('找不到 Chromium：请用 --chromium 或 AUTOSKILL_CHROMIUM 指定浏览器可执行文件。\n');
    return 2;
  }
  let audit: AuditState;
  let target: string;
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
  return args.failOnMiss && (total > 0 || audit.uncovered.length > 0) ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
