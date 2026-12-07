// Cold-navigation CLS measurement and Chrome DevTools MCP diagnostic replay.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { findChromium, startDashboardServer } from './dashboard-helpers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const OBSERVER = join(ROOT, 'tests/fixtures/dashboard-cls.js');
export const VIEWPORTS = { 1440: 900, 390: 844 };
export const MARKERS = {
  overview: '#view .kpis',
  cases: '#view .project-folders',
  runs: '#view .page-head',
};
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const PAGES_ENTRY = { overview: 'dashboard.html', cases: 'cases.html', runs: 'results.html' };

export function windowedCls(entries = []) {
  const valid = entries
    .filter((entry) => entry && !entry.had_recent_input && Number.isFinite(entry.value))
    .sort((a, b) => a.time_ms - b.time_ms);
  let best = 0;
  let current = 0;
  let winStart = -Infinity;
  let prevTime = -Infinity;
  for (const entry of valid) {
    if (entry.time_ms - prevTime > 1000 || entry.time_ms - winStart > 5000) {
      current = 0;
      winStart = entry.time_ms;
    }
    current += entry.value;
    prevTime = entry.time_ms;
    if (current > best) best = current;
  }
  return Math.round(best * 1e6) / 1e6;
}

export function targetUrlFor(group, { dashboardOrigin, pagesBase, embedded = false } = {}) {
  const embedQuery = embedded ? '?embed=1' : '';
  if (group.target === 'pages') {
    const file = PAGES_ENTRY[group.scenario] || 'dashboard.html';
    return `${pagesBase}${file}${embedQuery}`;
  }
  const route = group.scenario === 'overview' ? 'dashboard' : group.scenario;
  return `${dashboardOrigin}/${embedQuery}#/${route}?range=all`;
}

const STATIC_COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

async function startPreviewServer() {
  const server = createServer((req, res) => {
    const clean = (req.url || '/').split('?')[0];
    let target = resolve(ROOT, clean.replace(/^\/+/, ''));
    if (target.startsWith(ROOT) && existsSync(target) && statSync(target).isDirectory()) {
      target = join(target, 'index.html');
    }
    if (!target.startsWith(ROOT) || !existsSync(target) || !statSync(target).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const ext = extname(target);
    const raw = readFileSync(target);
    const accept = String(req.headers['accept-encoding'] || '');
    if (raw.length >= 512 && STATIC_COMPRESSIBLE.has(ext) && /\bgzip\b/i.test(accept)) {
      const gz = gzipSync(raw);
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gz.length),
        Vary: 'Accept-Encoding',
      });
      res.end(gz);
      return;
    }
    res.writeHead(200, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' });
    res.end(raw);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    preview: `http://127.0.0.1:${server.address().port}/preview/`,
    close: () => new Promise((r) => { server.close(r); server.closeIdleConnections?.(); }),
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function measureCls({ outputDir = process.env.AUTOSKILL_VALIDATION_OUTPUT || null, runsPerGroup = 1, embedded = false } = {}) {
  const exe = findChromium();
  if (!exe) throw new Error('未找到可用于 CLS 测量的 Chromium 浏览器');
  const observerScript = readFileSync(OBSERVER, 'utf8');
  const cleanups = [];
  const ctx = { after: (fn) => cleanups.push(fn) };
  const srv = await startDashboardServer(ctx);
  const previewSrv = await startPreviewServer();
  cleanups.push(() => previewSrv.close());

  paths.withWorkspace(srv.workspace, () => {
    const p = projects.createProject('布局稳定性测试', 'http://127.0.0.1:9', '核心', 'cls-proj', srv.workspace);
    projects.saveCases(p.id, [
      builder.api_case('TC-CLS-001', '健康探活', 'GET', '/health', { status: 200 }, { module: '基础' }),
    ], { root: srv.workspace });
  });

  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
  cleanups.push(() => browser.close());
  const groups = [];
  let expectedRuns = 0;
  let completedRuns = 0;
  let overBudgetRuns = 0;

  try {
    for (const target of ['dashboard', 'pages']) {
      for (const scenario of ['overview', 'cases', 'runs']) {
        for (const [wStr, height] of Object.entries(VIEWPORTS)) {
          const width = Number(wStr);
          const group = { target, scenario, width };
          const url = targetUrlFor(group, { dashboardOrigin: srv.origin, pagesBase: previewSrv.preview, embedded });
          const runs = [];
          for (let i = 0; i < runsPerGroup; i += 1) {
            expectedRuns += 1;
            const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
            await context.addInitScript(observerScript);
            const page = await context.newPage();
            try {
              await page.goto(url, { waitUntil: 'domcontentloaded' });
              const raw = await page.evaluate((sel) => window.dashboardCLS(sel), MARKERS[scenario]);
              const cls = windowedCls(raw.entries);
              completedRuns += 1;
              if (cls > 0.1) overBudgetRuns += 1;
              runs.push({ cls, observed_ms: raw.observed_ms, entries: raw.entries.length });
            } finally {
              await context.close();
            }
          }
          const sorted = runs.map((r) => r.cls).sort((a, b) => a - b);
          groups.push({
            ...group,
            runs,
            min: sorted[0] ?? 0,
            median: sorted[Math.floor(sorted.length / 2)] ?? 0,
            max: sorted.at(-1) ?? 0,
          });
        }
      }
    }
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }

  const report = {
    complete: completedRuns === expectedRuns && expectedRuns > 0,
    expected_runs: expectedRuns,
    completed_runs: completedRuns,
    over_budget_runs: overBudgetRuns,
    groups,
  };
  if (outputDir) {
    const out = resolve(outputDir);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
    const lines = [
      '# Dashboard CLS Report',
      '',
      '| Target | Scenario | Width | Min | Median | Max |',
      '| --- | --- | ---: | ---: | ---: | ---: |',
      ...groups.map((g) => `| ${g.target} | ${g.scenario} | ${g.width} | ${g.min} | ${g.median} | ${g.max} |`),
    ];
    writeFileSync(join(out, 'summary.md'), lines.join('\n') + '\n', 'utf8');
  }
  return report;
}

export function diagnostic(cli, url, group, output, { embedded = false } = {}) {
  const { width, scenario, target } = group;
  if (!Object.hasOwn(VIEWPORTS, width)) {
    throw new Error(`不支持的 CLS 视口宽度：${width}`);
  }
  const fullUrl = embedded && !url.includes('embed=1') ? url.replace('/#/', '/?embed=1#/') : url;
  const directory = join(output, embedded ? 'devtools-embed' : 'devtools');
  mkdirSync(directory, { recursive: true });
  const command = [String(cli), '--sessionId', randomUUID().replaceAll('-', '')];
  const env = { ...process.env, TZ: 'UTC', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' };

  const call = (...args) => {
    const res = spawnSync(command[0], [...command.slice(1), ...args], {
      env,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    if (res.status !== 0) {
      throw new Error(`${args[0]} failed (${res.status}): ${res.stderr || res.stdout}`);
    }
    return res.stdout;
  };
  const data = (...args) => JSON.parse(call(...args, '--output-format', 'json'));

  const exe = browserConfig.chrome() || findChromium();
  if (!exe) throw new Error('未找到 Chrome/Chromium 可执行文件');
  call(
    'start', '--headless', '--isolated', '--executablePath', exe, '--chrome-arg=--no-sandbox',
    '--chrome-arg=--accept-lang=zh-CN', '--chrome-arg=--lang=zh-CN', '--proxyServer', 'http://127.0.0.1:9',
    '--no-performance-crux', '--no-usage-statistics', '--filesystemRoot', directory,
  );
  try {
    const pages = data('list_pages').pages || [];
    const selected = pages.find((p) => p.selected) || pages[0];
    if (!selected) throw new Error('DevTools MCP 未返回可用页面');
    const page = String(selected.id);
    call('emulate', page, '--viewport', `${width}x${VIEWPORTS[width]}x1`, '--colorScheme', 'light');
    call('performance_start_trace', page, '--reload=false', '--autoStop=false');
    call('navigate_page', page, '--type', 'url', '--url', fullUrl, '--initScript', readFileSync(OBSERVER, 'utf8'));
    const obsFile = join(directory, 'observation.json');
    call('evaluate_script', `() => window.dashboardCLS(${JSON.stringify(MARKERS[scenario] || '#view')})`, '--pageId', page, '--filePath', obsFile);
    const observation = JSON.parse(readFileSync(obsFile, 'utf8'));
    const trace = data('performance_stop_trace', page, '--filePath', join(directory, 'trace.json.gz'));
    writeFileSync(join(directory, 'performance_stop_trace.json'), JSON.stringify(trace, null, 2) + '\n', 'utf8');
    const sets = [...String(trace.traceSummary || '').matchAll(/^## insight set id: (\S+)\s+URL: ([^\n]+)/gm)];
    const insightSet = (sets.find((m) => m[2] === fullUrl) || sets[0])?.[1];
    if (insightSet) {
      const insight = data('performance_analyze_insight', page, insightSet, 'CLSCulprits');
      writeFileSync(join(directory, 'CLSCulprits.md'), `${insight.traceInsight}\n`, 'utf8');
    }
    call('take_screenshot', page, '--filePath', join(directory, 'viewport.png'));
    writeFileSync(obsFile, JSON.stringify({
      ...observation,
      windowed_cls: windowedCls(observation.entries),
      group: `${target}/${scenario}/${width}`,
      embedded,
      insight_set_id: insightSet || null,
      cli_version: call('--version').trim(),
    }, null, 2) + '\n', 'utf8');
  } finally {
    call('stop');
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function main(argv = process.argv.slice(2)) {
  let cli = null;
  let match = null;
  let embedded = false;
  let measure = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--cli') cli = resolve(argv[++i]);
    else if (argv[i] === '--match') match = argv[++i];
    else if (argv[i] === '--embedded') embedded = true;
    else if (argv[i] === '--measure') measure = true;
  }
  const output = process.env.AUTOSKILL_VALIDATION_OUTPUT ? resolve(process.env.AUTOSKILL_VALIDATION_OUTPUT) : null;
  if (measure) {
    if (!output) throw new Error('使用 --measure 必须设置 AUTOSKILL_VALIDATION_OUTPUT');
    await measureCls({ outputDir: output, runsPerGroup: 5, embedded });
    if (!cli) return;
  }
  if (!cli) throw new Error('必须指定 --cli 或 --measure');
  if (!output) throw new Error('必须设置 AUTOSKILL_VALIDATION_OUTPUT');
  const groups = JSON.parse(readFileSync(join(output, 'report.json'), 'utf8')).groups;
  const measured = Object.fromEntries(groups.filter((g) => g.runs?.length).map((g) => [`${g.target}/${g.scenario}/${g.width}`, g]));
  const group = embedded
    ? measured['dashboard/overview/1440']
    : match
      ? measured[match]
      : Object.values(measured).reduce((a, b) => (b.max > a.max ? b : a));
  const cleanups = [];
  const ctx = { after: (fn) => cleanups.push(fn) };
  const srv = await startDashboardServer(ctx);
  const previewSrv = await startPreviewServer();
  cleanups.push(() => previewSrv.close());
  try {
    const url = targetUrlFor(group, { dashboardOrigin: srv.origin, pagesBase: previewSrv.preview, embedded });
    await diagnostic(cli, url, group, output, { embedded });
  } finally {
    for (const fn of cleanups.reverse()) await fn();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
