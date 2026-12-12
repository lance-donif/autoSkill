// Build the Pages application entries and their isolated, browser-local sample data.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as caseFolders from '../skills/autoskill/app/autoskill/case-folders.mjs';
import * as dataPreferences from '../skills/autoskill/app/autoskill/data-preferences.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as demo from '../skills/autoskill/app/autoskill/demo.mjs';
import * as domain from '../skills/autoskill/app/autoskill/domain.mjs';
import * as plan from '../skills/autoskill/app/autoskill/plan.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';
import * as scheduler from '../skills/autoskill/app/autoskill/server/scheduler.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import * as sessions from '../skills/autoskill/app/autoskill/sessions.mjs';
import { enrichWorkbooks } from './preview-workbooks.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const _ORIGIN = 'http://127.0.0.1:8787';
const PAGES = {
  'runs?view=results': 'results',
  dashboard: 'dashboard',
  cases: 'cases',
  schedules: 'schedules',
  'project-materials': 'project-materials',
  'load-tests': 'load-tests',
  diagnostics: 'diagnostics',
  data: 'data',
};

function escapeHtmlAttr(str) {
  return String(str).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function startHostMock(routes, postLogin = false) {
  const server = createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (postLogin && req.method === 'POST' && pathname === '/api/login') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ role: 'viewer' }));
      return;
    }
    if (req.method === 'GET' && Object.hasOwn(routes, pathname)) {
      const [status, body] = routes[pathname];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unexpected preview fixture request: ${req.method} ${pathname}` }));
  });
  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveListen({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((resolveClose) => server.close(resolveClose)),
      });
    });
  });
}

async function startSampleMockServers() {
  const ticketsMock = await startHostMock({
    '/api/tickets': [401, { code: 'UNAUTHENTICATED' }],
    '/api/categories': [200, { items: ['售后', '咨询'] }],
    '/api/health': [200, { status: 'ok' }],
  });
  const stockMock = await startHostMock({
    '/api/stock': [200, { available: 18, threshold: 10 }],
    '/api/warehouses': [200, { items: ['上海一仓', '杭州二仓'] }],
    '/api/health': [200, { status: 'ok' }],
  }, true);
  return {
    ticketsUrl: ticketsMock.baseUrl,
    stockUrl: stockMock.baseUrl,
    close: async () => {
      await ticketsMock.close();
      await stockMock.close();
    },
  };
}

async function seed(root, mocks) {
  const tickets = 'ticket-desk';
  const stock = 'stock-room';
  database.init();
  const examples = {
    [tickets]: [
      '示例工单系统',
      '工单',
      mocks.ticketsUrl,
      [
        ...demo.cases().filter((c) => c.id === 'TC-API-006' || c.id === 'TC-UI-005'),
        builder.api_case('TC-API-007', '校验未登录提示', 'GET', '/api/tickets', { status: 401, json_equals: { '/code': 'LOGIN_REQUIRED' } }, { module: '登录' }),
        builder.api_case('TC-API-008', '查看指定工单', 'GET', '/api/tickets/{{ticket_id}}', { status: 200 }, { module: '工单' }),
        builder.api_case('TC-API-009', '查询公开工单分类', 'GET', '/api/categories', { status: 200, json_equals: { '/items/0': '售后' } }, { module: '工单' }),
        builder.api_case('TC-API-010', '工单服务健康检查', 'GET', '/api/health', { status: 200 }, { module: '服务' }),
      ],
    ],
    [stock]: [
      '示例库存中心',
      '供应链',
      mocks.stockUrl,
      [
        builder.api_case('ST-API-001', '读取可售库存', 'GET', '/api/stock', { status: 200, json_equals: { '/available': 18 } }, { module: '库存查询' }),
        builder.api_case('ST-API-002', '核对安全库存阈值', 'GET', '/api/stock', { status: 200, json_equals: { '/threshold': 20 } }, { module: '库存预警' }),
        builder.api_case('ST-API-003', '读取指定仓库', 'GET', '/api/warehouses/{{warehouse_id}}', { status: 200 }, { module: '仓库' }),
        builder.api_case('ST-API-004', '读取仓库列表', 'GET', '/api/warehouses', { status: 200, json_equals: { '/items/0': '上海一仓' } }, { module: '仓库' }),
        builder.api_case('ST-API-006', '登录库存系统', 'POST', '/api/login', { status: 200, json_equals: { '/role': 'viewer' } }, { json: { user: 'demo-viewer' }, module: '账户' }),
        builder.api_case('ST-API-005', '库存服务健康检查', 'GET', '/api/health', { status: 200 }, { module: '服务' }),
        builder.ui_case('ST-UI-001', '显示库存搜索框', {
          start_url: '/stock',
          actions: [],
          assertions: [{ assertion: 'visible', locators: [{ by: 'testid', value: 'stock-search' }] }],
        }, { module: '库存查询', risk: 'read' }),
      ],
    ],
  };

  for (const [pid, [title, category, mockUrl, cases]] of Object.entries(examples)) {
    projects.createProject(title, mockUrl, category, pid);
    projects.saveCases(pid, cases);
    const source = join(root, `${pid}.json`);
    const rows = cases.map((c) => ({ id: c.id, title: c.title, module: c.module, steps: c.steps, expected: c.expected }));
    writeFileSync(source, JSON.stringify(rows), 'utf8');
    plan.useFolder(join(root, 'data/.local/designs', pid), () => {
      plan.write(pid, source);
    });
  }

  projects.setAuth(stock, { api_case: 'ST-API-006' });
  sessions.save(stock, { variables: { role: 'viewer' } });

  const folder = (pid, name, caseIds = [], parent = null) => {
    const tree = caseFolders.create(pid, name, { parentId: parent, expectedRevision: caseFolders.listFolders(pid).revision });
    const key = tree.folders.find((item) => item.name === name).id;
    if (caseIds.length) {
      caseFolders.moveCases(pid, caseIds, key, { expectedRevision: tree.revision });
    }
    return key;
  };

  const login = folder(tickets, '登录验证', ['TC-UI-005']);
  folder(tickets, '接口校验', ['TC-API-006', 'TC-API-007'], login);
  folder(tickets, '工单查询', ['TC-API-008', 'TC-API-009']);
  folder(tickets, '待整理');
  const inventory = folder(stock, '库存管理', ['ST-UI-001']);
  folder(stock, '可售库存', ['ST-API-001', 'ST-API-002'], inventory);
  folder(stock, '仓库管理', ['ST-API-003', 'ST-API-004']);
  folder(stock, '待补用例');

  for (const [pid, cid] of [[tickets, 'TC-API-010'], [stock, 'ST-API-005']]) {
    caseFolders.moveCases(pid, [cid], null, { expectedRevision: caseFolders.listFolders(pid).revision });
  }

  const hourly = scheduler.create({
    project_id: tickets,
    title: '登录接口巡检',
    case_ids: ['TC-API-006'],
    rule: { kind: 'interval', minutes: 60 },
  });
  scheduler.create({
    project_id: stock,
    title: '库存每日检查',
    case_ids: ['ST-API-001', 'ST-API-004'],
    rule: { kind: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
  });
  const paused = scheduler.create({
    project_id: stock,
    title: '库存预警复查',
    case_ids: ['ST-API-002'],
    rule: { kind: 'interval', minutes: 30 },
  });
  scheduler.update(paused.id, { enabled: false, expected_revision: paused.revision });

  const nowMs = Date.now();
  const samples = [
    [7, tickets, 'TC-API-010', 'Pass', 'baseline', '', null],
    [4, stock, 'ST-API-003 ST-API-004 ST-API-002', 'Fail', 'midweek', '', null],
    [4, tickets, 'TC-API-008', 'Blocked', 'midweek', 'run-blocked', null],
    [2, tickets, 'TC-API-009 TC-API-006', 'Pass', 'checks', 'run-pass', hourly],
    [1, stock, 'ST-API-005 ST-API-003', 'Blocked', 'inventory', '', null],
    [0, tickets, 'TC-API-006', 'Pass', 'acceptance', '', null],
    [0, stock, 'ST-API-001 ST-API-002', 'Fail', 'acceptance', 'run-fail', null],
  ];
  const details = {};
  for (let idx = 0; idx < samples.length; idx += 1) {
    const [days, pid, ids, expected, batch, alias, task] = samples[idx];
    const stamp = new Date(nowMs - days * 86_400_000 - (samples.length - 1 - idx) * 1000).toISOString().replace(/Z$/, '+00:00');
    const prepared = await plan.useFolder(join(root, 'data/.local/designs', pid), () => runner.prepare(pid, ids.split(' '), 'playwright', {
      headed: false,
      planPath: join(root, 'data/.local/designs', pid),
      batchId: `batch-${batch}`,
      trigger: task ? 'schedule' : 'manual',
      taskId: task ? task.id : null,
    }));
    prepared.id = `run-demo-${String(idx + 1).padStart(2, '0')}`;
    const run = await runner.enqueue(prepared);
    const result = await runner.execute(run.id);
    if (result.status !== expected) {
      throw new Error(`Sample ${ids} produced ${result.status}, expected ${expected}`);
    }
    database.update('runs', run.id, { created_at: stamp, started_at: stamp, finished_at: stamp });
    if (task) database.update('tasks', task.id, { last_run_id: run.id });
    if (alias) details[`runs/${run.id}`] = alias;
  }

  // Rewrite synthetic URLs back to portable .example.invalid hosts after execution.
  for (const [pid, domain] of [[tickets, 'tickets'], [stock, 'stock']]) {
    const portable = `https://${domain}.example.invalid`;
    projects.updateProject(pid, { url: portable });
    const cfg = projects.config(pid);
    cfg.base_url = portable;
    cfg.allowed_origins = [portable];
    projects.setConfig(pid, cfg);
  }
  return details;
}

function registerObservedCases(source) {
  const project = source.project_id;
  projects.createProject(source.project_name, 'https://docs.example.invalid', '公开站点实测', project);
  const previous = {};
  const records = [...(source.previous_cases || []), ...source.cases].sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  for (const obs of records) {
    const c = builder.ui_case(obs.case_id, obs.title, obs.automation, { module: '公开页面', risk: 'read', source: obs.url });
    Object.assign(c, { steps: obs.steps, expected: obs.expected, revision: obs.revision });
    const cid = c.id;
    projects.saveCases(project, [c], { expectedHashes: { [cid]: previous[cid] ?? null } });
    previous[cid] = domain.contentHash(projects.getCase(project, cid));
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function observationDetail(observation) {
  const timeline = observation.timeline || [];
  const checks = observation.checks;
  const detail = {
    assertions: checks,
    steps: timeline,
    artifact_hashes: observation.artifact_hashes,
    attempts: (observation.attempts || []).map((a) => ({
      ...a,
      outcome: observation.outcome,
      case_id: observation.case_id,
      kind: 'case',
    })),
  };
  if (observation.screenshot_path) {
    const digest = observation.artifact_hashes.screenshot_sha256;
    const image = resolve(ROOT, observation.screenshot_path);
    if (!image.startsWith(ROOT) || !image.endsWith('.png') || sha256Hex(readFileSync(image)) !== digest) {
      throw new Error(`Invalid screenshot for ${observation.run_id}/${observation.case_id}`);
    }
    detail.screenshots = [`${digest}.png`];
  }
  const automation = observation.automation;
  const start = automation.start_url;
  const navigation = start ? ir.describe({ action: 'goto', url: start }) : null;
  if (timeline.length) {
    const first = timeline[0];
    if (timeline.length !== 1 || checks.length || first.text !== navigation || first.status !== 'failed') {
      return detail;
    }
  }
  const [key, status] = timeline.length ? ['pending_steps', 'not_run'] : ['definition_steps', 'definition_only'];
  const planned = [];
  if (!timeline.length && navigation) planned.push({ text: navigation, status });
  for (const step of [...(automation.actions || []), ...(automation.assertions || [])]) {
    const entry = { text: step.name || ir.describe(step), status };
    if (Object.hasOwn(step, 'assertion')) entry.check = true;
    planned.push(entry);
  }
  if (planned.length) detail[key] = planned;
  return detail;
}

export function refreshObservationDetails(data, source) {
  data[`/observations/${source.project_id}`] = source;
  const records = [...(source.previous_cases || []), ...source.cases];
  const details = {};
  const runIds = new Set();
  for (const r of records) {
    details[`${r.run_id}\0${r.case_id}\0${r.revision}`] = observationDetail(r);
    runIds.add(r.run_id);
  }
  const listings = [...runIds].map((id) => data[`/runs/${id}`].results);
  for (const [path, val] of Object.entries(data)) {
    if (path === '/results' || path.startsWith('/results?')) listings.push(val.items);
  }
  for (const rows of listings) {
    for (const row of rows) {
      const key = `${row.run_id}\0${row.case_id}\0${row.case_revision}`;
      if (row.project_id === source.project_id && Object.hasOwn(details, key)) {
        row.detail = details[key];
      }
    }
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function addObservations(data, source) {
  const project = source.project_id;
  const labels = { pass: 'Pass', fail: 'Fail', not_run: 'NotRun' };
  data[`/observations/${project}`] = source;
  const observedRuns = {};
  const records = [...(source.previous_cases || []), ...source.cases].sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  for (const obs of records) {
    const outcome = obs.outcome;
    const { case_id: cid, run_id: runId, checked_at: checkedAt, started_at: startedAt } = obs;
    const label = obs.source_kind === 'historical' ? '历史实测' : '现场实测';
    const provenance = {
      source_kind: obs.source_kind,
      observed_at: checkedAt,
      source_url: obs.source_url || obs.url,
    };
    const actual = `${label}（${checkedAt}） · ${obs.actual}`;
    const reason = outcome === 'pass' ? '' : actual;
    const scope = { project_id: project, run_id: runId, case_id: cid };
    const state = {
      phase: 'settled',
      lifecycle: 'completed',
      outcome,
      scope,
      checks: {
        business: obs.checks?.length ? outcome : 'not_applicable',
        performance: 'not_applicable',
        quality: 'not_applicable',
      },
      evidence: 'valid',
      report: 'ready',
      delivery: 'not_applicable',
      reason,
    };
    const item = data['/cases'].items.find((it) => it.project_id === project && it.case_id === cid);
    const revision = obs.revision;
    const row = {
      ...scope,
      ...provenance,
      id: `${runId}/${cid}`,
      kind: 'ui',
      case_title: obs.title,
      case_revision: revision,
      category: obs.category || '',
      project_name: source.project_name,
      engine: obs.engine,
      reason,
      actual,
      status: labels[outcome],
      history_status: labels[outcome],
      prerequisite: false,
      started_at: startedAt,
      duration_ms: obs.duration_ms,
      state,
      detail: observationDetail(obs),
    };
    if (!observedRuns[runId]) observedRuns[runId] = [];
    observedRuns[runId].push(row);
    const current = {
      state,
      current_status: labels[outcome],
      current: true,
      last_status: labels[outcome],
      last_state: state,
      last_run_at: startedAt,
      ...provenance,
    };
    Object.assign(item, current, { revision });
    Object.assign(data[`/projects/${project}/cases/${cid}`], current);
  }

  const appendHistory = (key, entity) => {
    const status = entity.history_status;
    for (const path of [key, `${key}?status=${status}`]) {
      const response = data[path];
      response.items.push(entity);
      response.total += 1;
      response.state_counts[entity.state.outcome] += 1;
    }
  };

  for (const [runId, rows] of Object.entries(observedRuns)) {
    const counts = {
      pass: rows.filter((r) => r.state.outcome === 'pass').length,
      fail: rows.filter((r) => r.state.outcome === 'fail').length,
      not_run: rows.filter((r) => r.state.outcome === 'not_run').length,
    };
    const outcome = counts.fail ? 'fail' : counts.pass === rows.length ? 'pass' : 'not_run';
    const last = rows.reduce((a, b) => (b.observed_at > a.observed_at ? b : a));
    const started = rows.map((r) => r.started_at).sort()[0];
    const reportId = `run_${runId}`;
    const link = `/api/task-reports/${reportId}`;
    const report = {
      report_id: reportId,
      status: 'ready',
      download_url: `${link}/excel`,
      markdown_download_url: `${link}/markdown`,
      bugs_download_url: `${link}/bugs`,
    };
    const state = { ...last.state, scope: { project_id: project, run_id: runId }, outcome };
    const reason = rows.find((r) => r.reason)?.reason || '';
    const run = {
      id: runId,
      source_kind: last.source_kind,
      observed_at: last.observed_at,
      source_url: last.source_url,
      project_id: project,
      project_name: source.project_name,
      trigger: 'manual',
      family: 'replay',
      engine: last.engine,
      case_ids: rows.map((r) => r.case_id),
      total: rows.length,
      done: rows.length - counts.not_run,
      passed: counts.pass,
      failed: counts.fail,
      not_run: counts.not_run,
      state_counts: counts,
      status: labels[outcome],
      history_status: labels[outcome],
      state,
      reason,
      created_at: started,
      started_at: started,
      finished_at: last.observed_at,
      test_report: report,
    };
    data[`/runs/${runId}`] = { ...run, results: rows };
    data[`/task-reports/${reportId}`] = report;
    appendHistory('/runs', run);
    for (const row of rows) appendHistory('/results', row);
  }
  for (const [path, response] of Object.entries(data)) {
    if (path === '/runs' || path === '/results' || path.startsWith('/runs?status=') || path.startsWith('/results?status=')) {
      response.items.sort((a, b) => String(b.created_at || b.started_at || '').localeCompare(String(a.created_at || a.started_at || '')));
    }
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
async function fetchFixtures(baseUrl) {
  const data = {};
  const read = async (path) => {
    const res = await fetch(`${baseUrl}/api${path}`);
    if (!res.ok) throw new Error(`GET /api${path} failed: ${res.status}`);
    const val = await res.json();
    data[path] = val;
    return val;
  };
  const file = async (path, filename) => {
    const res = await fetch(`${baseUrl}/api${path}`);
    if (!res.ok) throw new Error(`GET /api${path} failed: ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    data[path] = {
      filename,
      media_type: res.headers.get('content-type') || 'application/octet-stream',
      base64: buf.toString('base64'),
    };
  };
  for (const path of ['/status', '/state-revision', '/settings', '/data/status', '/summary', '/dashboard',
    '/dashboard?current=true', '/projects', '/cases', '/runs', '/runs?limit=1&status=active',
    '/results', '/tasks', '/secrets', '/load-tests', '/load-tests/options', '/project-materials']) {
    await read(path);
  }
  for (const task of data['/tasks']) await read(`/tasks/${task.id}`);
  for (const status of ['Pass', 'Fail', 'NotRun']) {
    for (const listing of ['/runs', '/results']) await read(`${listing}?status=${status}`);
  }
  const reportFiles = async (reportId) => {
    const report = `/task-reports/${reportId}`;
    await read(report);
    for (const [name, suffix] of [['excel', 'xlsx'], ['markdown', 'md'], ['bugs', 'md']]) {
      await file(`${report}/${name}`, `${reportId}-${name}.${suffix}`);
    }
  };
  for (const entry of data['/runs'].items) {
    const run = await read(`/runs/${entry.id}`);
    await reportFiles(run.test_report.report_id);
  }
  for (const project of data['/projects']) {
    const pid = encodeURIComponent(project.id);
    const source = `/projects/${pid}`;
    for (const p of [source, `${source}/folders`, `/case-definitions/${pid}`, `/case-plans/${pid}/deliveries`, `${source}/knowledge`]) {
      await read(p);
    }
    const design = await read(`/case-plans/${pid}`);
    if (design.exists) await file(`/case-plans/${pid}/excel`, `${pid}-design.xlsx`);
    if (design.test_report?.report_id) await reportFiles(design.test_report.report_id);
    for (const item of (await read(`/project-materials/${pid}`)).items) {
      await file(item.download_url.replace(/^\/api/, ''), item.name.split('/').pop());
      if (item.category === 'knowledge' && item.text) {
        await read(`/project-materials/${pid}/knowledge/${encodeURIComponent(item.id)}?all=1`);
      }
    }
    if (project.cases.api) {
      for (const part of ['collection', 'environment']) await read(`${source}/postman?part=${part}`);
    }
    for (const listing of ['/cases', '/load-tests/options']) await read(`${listing}?projects=${pid}`);
  }
  for (const c of data['/cases'].items) {
    const pid = encodeURIComponent(c.project_id);
    const cid = encodeURIComponent(c.case_id);
    const path = `/projects/${pid}/cases/${cid}`;
    await read(path);
    await read(`/case-definitions/${pid}/${cid}`);
    if (c.kind === 'ui' && c.replayable) {
      for (const engine of ['playwright', 'selenium']) {
        const scriptPath = `${path}/script?engine=${engine}`;
        const res = await fetch(`${baseUrl}/api${scriptPath}`);
        if (!res.ok) throw new Error(`GET /api${scriptPath} failed: ${res.status}`);
        data[scriptPath] = await res.text();
      }
    }
  }
  return data;
}

async function render(root, pages, observed, mocks) {
  const output = join(ROOT, 'preview');
  let app;
  const server = createServer((req, res) => {
    void app.handle(req, res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  app = createApp(port, { startWorker: false });
  const teardown = await app.lifespan();
  let data;
  try {
    data = await fetchFixtures(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await teardown();
  }
  data = JSON.parse(
    JSON.stringify(data)
      .replaceAll(mocks.ticketsUrl, 'https://tickets.example.invalid')
      .replaceAll(mocks.stockUrl, 'https://stock.example.invalid')
      .replaceAll(dataPreferences.DEFAULT_JEV_URL, 'https://jev.example.invalid/v1/systemone'),
  );
  if (observed) addObservations(data, observed);
  addSampleEnvironmentsAndSync(data);
  enrichWorkbooks(data);
  const sanitizePaths = (jsonText) => {
    let cleaned = jsonText;
    for (const [rawPath, label] of [[root, '/示例/autoSkill'], [ROOT, '/示例/程序'], [homedir(), '/示例']]) {
      cleaned = cleaned
        .replaceAll(JSON.stringify(rawPath).slice(1, -1), label)
        .replaceAll(rawPath.replaceAll('\\', '/'), label)
        .replaceAll(rawPath, label);
    }
    return cleaned.replace(/(\/示例(?:\/autoSkill|\/程序)?)(?:\\\\[^"\\]*)*/g, (match) => match.replaceAll('\\\\', '/'));
  };
  writeFixtureBundles(output, data, sanitizePaths);

  const uiDir = join(ROOT, 'skills/autoskill/app/ui');
  const inlineCss = [
    ...['tokens.css', 'base.css', 'components.css', 'views.css'].map((f) => readFileSync(join(uiDir, 'css', f), 'utf8').trimEnd()),
    readFileSync(join(output, 'preview.css'), 'utf8').trimEnd(),
  ].join('\n');
  let template = readFileSync(join(uiDir, 'index.html'), 'utf8');
  template = template.replace('<html ', '<html data-role="center" ');
  let styleInlined = false;
  template = template.replace(/^[ \t]*<link\s+rel="stylesheet"\s+href="\/css\/[^"]+"\s*>\n?/gm, () => {
    if (styleInlined) return '';
    styleInlined = true;
    return `  <style data-autoskill-css>\n${inlineCss}\n  </style>\n`;
  });
  template = template
    .replaceAll('href="/js/', 'href="../skills/autoskill/app/ui/js/')
    .replaceAll('href="/vendor/', 'href="../skills/autoskill/app/ui/vendor/');
  const importmap = JSON.stringify({ imports: { '../skills/autoskill/app/ui/js/pages/data.js': './data-page.js' } });
  const digest = createHash('sha256').update(importmap).digest('base64');
  const policy = `default-src 'self'; script-src 'self' 'sha256-${digest}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob: data:; object-src 'none'; base-uri 'none'`;
  template = template.replace(
    '<title>autoSkill</title>',
    [
      `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
      '  <title>autoSkill 仪表盘 · 交互预览</title>',
      '  <link rel="preload" as="fetch" crossorigin href="./fixtures-boot.json">',
      `  <script type="importmap">${importmap}</script>`,
    ].join('\n'),
  );
  template = template.replace(
    '<link rel="modulepreload" href="../skills/autoskill/app/ui/js/main.js">',
    [
      '<link rel="modulepreload" href="./app.js">',
      '  <link rel="modulepreload" href="../skills/autoskill/app/ui/js/main.js">',
      '  <link rel="modulepreload" href="../skills/autoskill/app/ui/js/workspace-events.js">',
      '  <link rel="modulepreload" href="../skills/autoskill/app/ui/js/run-launcher.js">',
      '  <link rel="modulepreload" href="../skills/autoskill/app/ui/js/start-operation.js">',
    ].join('\n'),
  );
  template = template.replace(
    '<script type="module" src="/js/main.js"></script>',
    '<script type="module" src="./app.js"></script>',
  );
  const entries = { index: 'dashboard' };
  for (const [route, name] of Object.entries(pages)) entries[name] = route;
  const latestNonRunoobMs = Math.max(
    ...(data['/runs']?.items || [])
      .filter((r) => r.project_id !== 'runoob')
      .map((r) => Date.parse(r.finished_at || r.created_at))
      .filter(Number.isFinite),
  );
  for (const [name, route] of Object.entries(entries)) {
    const routeLinks = routeModulePreloads(route)
      .map((href) => `  <link rel="modulepreload" href="${href}">`)
      .join('\n');
    let pageHtml = routeLinks ? template.replace('</head>', `${routeLinks}\n</head>`) : template;
    if (route.startsWith('runs/') && data[`/${route}`]) {
      const projectsSummary = (data['/projects'] || []).map((summary) => {
        const detail = data[`/projects/${summary.id}`] || {};
        const envs = detail.environments || [];
        const env = envs.find((e) => e.id === detail.active_environment_id) || envs.find((e) => e.is_default) || envs[0] || null;
        return env ? { ...summary, environments: envs, active_environment_id: env.id, environment: env } : summary;
      });
      const seedPayload = {
        seed_ms: latestNonRunoobMs,
        run: data[`/${route}`],
        status: data['/status'],
        settings: { ...data['/settings'], legacy_dashboard_import_eligible: false },
        projects: projectsSummary,
      };
      const seedJson = sanitizePaths(JSON.stringify(seedPayload)).replaceAll('<', '\u003c');
      pageHtml = pageHtml
        .replace('\n  <link rel="preload" as="fetch" crossorigin href="./fixtures-boot.json">', '')
        .replace(
          '<script type="module" src="./app.js"></script>',
          `<script type="application/json" id="autoskill-preview-run">${seedJson}</script>\n  <script type="module" src="./app.js"></script>`,
        );
    }
    const html = pageHtml.replace('<body>', `<body data-route="${escapeHtmlAttr(route)}">`);
    writeFileSync(join(output, `${name}.html`), html, 'utf8');
  }
}

const UI_JS = '../skills/autoskill/app/ui/js';
const CASES_API_GRAPH = ['./cases-api.js', './verdicts.js', './workspace.js'];
const RUNS_API_GRAPH = [...CASES_API_GRAPH, './runs-api.js', './schedules-api.js', './load-simulation.js', './simulated-details.js'];
const ROUTE_PRELOADS = {
  dashboard: [`${UI_JS}/pages/dashboard.js`, `${UI_JS}/charts.js`, `${UI_JS}/status-view.js`, ...RUNS_API_GRAPH],
  cases: [`${UI_JS}/pages/cases.js`, `${UI_JS}/folders.js`, `${UI_JS}/status-view.js`, ...CASES_API_GRAPH],
  runs: [
    `${UI_JS}/pages/runs.js`, `${UI_JS}/charts.js`, `${UI_JS}/status-view.js`,
    `${UI_JS}/pages/run-export.js`, `${UI_JS}/pages/run-actions.js`, `${UI_JS}/pages/report-controls.js`,
    ...RUNS_API_GRAPH,
  ],
  'load-tests': [
    `${UI_JS}/pages/load-tests.js`, `${UI_JS}/pages/load-dashboard.js`, `${UI_JS}/status-view.js`,
    `${UI_JS}/pages/run-export.js`, `${UI_JS}/pages/run-actions.js`, `${UI_JS}/pages/report-controls.js`,
    ...RUNS_API_GRAPH,
  ],
  schedules: [`${UI_JS}/pages/schedules.js`, `${UI_JS}/status-view.js`, ...CASES_API_GRAPH, './schedules-api.js'],
  data: ['./data-page.js', './store.js', ...CASES_API_GRAPH],
  diagnostics: [`${UI_JS}/pages/diagnostics.js`, ...CASES_API_GRAPH],
  'project-materials': [`${UI_JS}/pages/project-materials.js`, `${UI_JS}/pages/knowledge-panel.js`, ...CASES_API_GRAPH, './files-api.js'],
};

const RUN_DETAIL_UI = [
  `${UI_JS}/pages/runs.js`, `${UI_JS}/charts.js`, `${UI_JS}/status-view.js`,
  `${UI_JS}/pages/run-export.js`, `${UI_JS}/pages/run-actions.js`, `${UI_JS}/pages/report-controls.js`,
];

function routeModulePreloads(route) {
  const clean = String(route || 'dashboard');
  if (clean.startsWith('runs/')) return RUN_DETAIL_UI;
  const page = clean.split(/[/?]/, 1)[0] || 'dashboard';
  return ROUTE_PRELOADS[page] || ROUTE_PRELOADS.dashboard;
}

function addSampleEnvironmentsAndSync(data) {
  if (data['/projects/stock-room']) {
    Object.assign(data['/projects/stock-room'], {
      environments: [
        { id: 'dev', name: '开发环境', base_url: 'https://stock-dev.example.invalid', variables: { warehouse_id: 'WH-DEV' }, is_default: true },
        { id: 'test', name: '测试环境', base_url: 'https://stock-test.example.invalid', variables: { warehouse_id: 'WH-TEST' }, is_default: false },
      ],
      active_environment_id: 'dev',
    });
  }
  if (data['/projects/ticket-desk']) {
    Object.assign(data['/projects/ticket-desk'], {
      environments: [
        { id: 'test', name: '测试环境', base_url: 'https://tickets-test.example.invalid', variables: { tenant: 'demo' }, is_default: true },
        { id: 'staging', name: '预发环境', base_url: 'https://tickets-staging.example.invalid', variables: { tenant: 'preview' }, is_default: false },
      ],
      active_environment_id: 'test',
    });
  }
  data['/sync'] = {
    sync_dir: '/srv/autoskill-sync（示例）',
    error_dir: '/srv/autoskill-errors（示例）',
    last_scan: { at: '2026-11-20T09:30:00+08:00', path: '/srv/autoskill-sync（示例）', files: 3, imported: 1, failed: 1 },
    files: [
      {
        file: 'release/stock-room.cases.json',
        sha256: '8c650b36a441ef169c6e87efca20932887d62fac04ccdd23bea3b82907e00373',
        at: '2026-11-20T09:30:00+08:00',
        status: 'imported',
        project_id: 'stock-room',
        cases: ['ST-API-001', 'ST-API-002'],
        reason: '',
      },
      {
        file: 'release/ticket-desk.zip',
        sha256: 'a1d4f0d6b8ef0f8a2b5d0f1d9b6b8a2f6c0d7e3f4a5b6c7d8e9f0a1b2c3d4e5f',
        at: '2026-11-20T09:29:00+08:00',
        status: 'skipped',
        projects: [],
        cases: [],
        reason: '本机已有同名项目；已有项目请用 JSON 用例文件增量更新',
      },
      {
        file: 'release/broken.json',
        sha256: 'b7c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1',
        at: '2026-11-20T09:28:00+08:00',
        status: 'failed',
        reason: '不是有效的 JSON',
      },
    ],
  };
}

const COLD_PREFIXES = ['/project-materials/', '/case-plans/', '/task-reports/', '/workbook-sources/'];
const REDUNDANT_BOOT_KEYS = new Set(['/dashboard', '/dashboard?current=true', '/summary', '/load-tests/options', '/project-materials', '/workbook-template']);
const REDUNDANT_BOOT_PREFIXES = ['/cases?', '/load-tests/options?', '/runs?', '/results?'];

function isColdFixtureEntry(key, value) {
  if (value && typeof value === 'object' && typeof value.base64 === 'string') return true;
  if (key.includes('/script?engine=') || key.includes('/postman')) return true;
  if (REDUNDANT_BOOT_KEYS.has(key)) return true;
  return COLD_PREFIXES.some((prefix) => key.startsWith(prefix))
    || REDUNDANT_BOOT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function buildBootFixtures(data) {
  const boot = {};
  for (const [key, value] of Object.entries(data)) {
    if (!isColdFixtureEntry(key, value)) boot[key] = value;
  }
  return boot;
}

function writeFixtureBundles(output, data, transform = (text) => text) {
  writeFileSync(join(output, 'fixtures.json'), transform(JSON.stringify(data)) + '\n', 'utf8');
  writeFileSync(join(output, 'fixtures-boot.json'), transform(JSON.stringify(buildBootFixtures(data))) + '\n', 'utf8');
}

export async function main(argv = process.argv.slice(2)) {
  const workbooksOnly = argv.includes('--workbooks-only');
  const observationsOnly = argv.includes('--observations-only');
  if (workbooksOnly || observationsOnly) {
    const output = join(ROOT, 'preview');
    const data = JSON.parse(readFileSync(join(output, 'fixtures.json'), 'utf8'));
    if (observationsOnly) {
      const source = JSON.parse(readFileSync(join(ROOT, 'scripts/fixtures/runoob-observations.json'), 'utf8'));
      refreshObservationDetails(data, source);
    }
    enrichWorkbooks(data);
    writeFixtureBundles(output, data);
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'autoskill-preview-'));
  const keys = ['AUTOSKILL_WORKSPACE', 'AUTOSKILL_CASE_SKILL', 'AUTOSKILL_BRIDGE', 'AUTOSKILL_HEADED',
    'AUTOSKILL_RUNTIME_CONTEXT', 'AUTOSKILL_SESSION', 'AUTOSKILL_WORKFLOW_BINDING'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const mocks = await startSampleMockServers();
  try {
    process.env.AUTOSKILL_WORKSPACE = join(root, 'data');
    process.env.AUTOSKILL_CASE_SKILL = join(root, 'design');
    process.env.AUTOSKILL_BRIDGE = 'off';
    process.env.AUTOSKILL_HEADED = '0';
    process.env.AUTOSKILL_RUNTIME_CONTEXT = '';
    process.env.AUTOSKILL_SESSION = '';
    process.env.AUTOSKILL_WORKFLOW_BINDING = '';
    const pages = { ...PAGES, ...(await seed(root, mocks)) };
    const evidence = join(ROOT, 'scripts/fixtures/runoob-observations.json');
    const observed = existsSync(evidence) ? JSON.parse(readFileSync(evidence, 'utf8')) : null;
    if (observed) registerObservedCases(observed);
    await render(root, pages, observed, mocks);
  } finally {
    await mocks.close();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
