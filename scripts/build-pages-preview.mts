// Build the Pages application entries and their isolated, browser-local sample data.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, withTempDir } from './lib/fs-utils.mts';
import { sha256Hex } from './lib/hash.mts';
import { isInside } from './lib/path-utils.mts';
import * as builder from '../skills/autoskill/app/autoskill/builder.mts';
import * as caseFolders from '../skills/autoskill/app/autoskill/case-folders.mts';
import * as dataPreferences from '../skills/autoskill/app/autoskill/data-preferences.mts';
import * as database from '../skills/autoskill/app/autoskill/database.mts';
import * as demo from '../skills/autoskill/app/autoskill/demo.mts';
import * as domain from '../skills/autoskill/app/autoskill/domain.mts';
import * as plan from '../skills/autoskill/app/autoskill/plan.mts';
import * as projects from '../skills/autoskill/app/autoskill/projects.mts';
import * as ir from '../skills/autoskill/app/autoskill/replay/ir.mts';
import * as runner from '../skills/autoskill/app/autoskill/runner.mts';
import * as scheduler from '../skills/autoskill/app/autoskill/server/scheduler.mts';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mts';
import * as sessions from '../skills/autoskill/app/autoskill/sessions.mts';
import { enrichWorkbooks } from './preview-workbooks.mts';

type JsonRecord = Record<string, unknown>;
type FixtureMap = Record<string, unknown>;
type MockRoute = readonly [number, unknown];

interface HostMock {
  baseUrl: string;
  close(): Promise<void>;
}

interface SampleMocks {
  ticketsUrl: string;
  stockUrl: string;
  close(): Promise<void>;
}

interface ObservationAttempt extends JsonRecord {}

interface ObservationAutomation {
  start_url?: string;
  actions?: Array<{ name?: string; assertion?: unknown } & JsonRecord>;
  assertions?: Array<{ name?: string; assertion?: unknown } & JsonRecord>;
}

interface ObservationTimelineEntry {
  text?: string;
  status?: string;
  check?: boolean;
}

interface ObservationRecord {
  case_id: string;
  run_id: string;
  title: string;
  category?: string;
  checked_at: string;
  started_at: string;
  source_kind: string;
  source_url?: string;
  url: string;
  engine: string;
  outcome: 'pass' | 'fail' | 'not_run';
  actual: string;
  duration_ms: number;
  revision: unknown;
  steps: string[];
  expected: unknown;
  checks: unknown[];
  timeline?: ObservationTimelineEntry[];
  attempts?: ObservationAttempt[];
  artifact_hashes: { screenshot_sha256?: string } & JsonRecord;
  screenshot_path?: string;
  automation: ObservationAutomation;
}

interface ObservationSource {
  project_id: string;
  project_name: string;
  previous_cases?: ObservationRecord[];
  cases: ObservationRecord[];
}

interface ListingRow extends JsonRecord {
  project_id?: string;
  run_id?: string;
  case_id?: string;
  case_revision?: unknown;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  detail?: JsonRecord;
  state?: { outcome?: string };
}

interface ListingResponse {
  items: ListingRow[];
  total: number;
  state_counts: Record<string, number>;
}

interface ProjectSummary extends JsonRecord {
  id: string;
  cases: { api?: number };
}

interface RunSummary {
  id: string;
  test_report: { report_id: string };
}

interface CaseSummary extends JsonRecord {
  project_id: string;
  case_id: string;
  kind?: string;
  replayable?: boolean;
}

interface MaterialEntry {
  id: string;
  name: string;
  category: string;
  text?: unknown;
  download_url: string;
}

interface PlanDesignResponse {
  exists?: boolean;
  test_report?: { report_id?: string };
}

interface EnvEntry {
  id: string;
  is_default?: boolean;
}

interface ProjectDetail extends JsonRecord {
  environments?: EnvEntry[];
  active_environment_id?: string;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES: Record<string, string> = {
  'runs?view=results': 'results',
  dashboard: 'dashboard',
  cases: 'cases',
  schedules: 'schedules',
  'project-materials': 'project-materials',
  'load-tests': 'load-tests',
  diagnostics: 'diagnostics',
  data: 'data',
};

function escapeHtmlAttr(str: unknown): string {
  return String(str).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function startHostMock(routes: Record<string, MockRoute>, postLogin = false): Promise<HostMock> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url || '/').split('?')[0] ?? '/';
    if (postLogin && req.method === 'POST' && pathname === '/api/login') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ role: 'viewer' }));
      return;
    }
    const route = req.method === 'GET' && Object.hasOwn(routes, pathname) ? routes[pathname] : undefined;
    if (route) {
      const [status, body] = route;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Unexpected preview fixture request: ${req.method} ${pathname}` }));
  });
  return new Promise<HostMock>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolveListen({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); }),
      });
    });
  });
}

async function startSampleMockServers(): Promise<SampleMocks> {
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

interface SampleCaseLike extends JsonRecord {
  id: string;
  title: string;
  module?: string;
  steps?: unknown;
  expected?: unknown;
}

async function seed(root: string, mocks: SampleMocks): Promise<Record<string, string>> {
  const tickets = 'ticket-desk';
  const stock = 'stock-room';
  database.init();
  const examples: Record<string, readonly [string, string, string, SampleCaseLike[]]> = {
    [tickets]: [
      '示例工单系统',
      '工单',
      mocks.ticketsUrl,
      [
        ...(demo.cases() as unknown as SampleCaseLike[]).filter((c) => c.id === 'TC-API-006' || c.id === 'TC-UI-005'),
        builder.api_case('TC-API-007', '校验未登录提示', 'GET', '/api/tickets', { status: 401, json_equals: { '/code': 'LOGIN_REQUIRED' } }, { module: '登录' }) as unknown as SampleCaseLike,
        builder.api_case('TC-API-008', '查看指定工单', 'GET', '/api/tickets/{{ticket_id}}', { status: 200 }, { module: '工单' }) as unknown as SampleCaseLike,
        builder.api_case('TC-API-009', '查询公开工单分类', 'GET', '/api/categories', { status: 200, json_equals: { '/items/0': '售后' } }, { module: '工单' }) as unknown as SampleCaseLike,
        builder.api_case('TC-API-010', '工单服务健康检查', 'GET', '/api/health', { status: 200 }, { module: '服务' }) as unknown as SampleCaseLike,
      ],
    ],
    [stock]: [
      '示例库存中心',
      '供应链',
      mocks.stockUrl,
      [
        builder.api_case('ST-API-001', '读取可售库存', 'GET', '/api/stock', { status: 200, json_equals: { '/available': 18 } }, { module: '库存查询' }) as unknown as SampleCaseLike,
        builder.api_case('ST-API-002', '核对安全库存阈值', 'GET', '/api/stock', { status: 200, json_equals: { '/threshold': 20 } }, { module: '库存预警' }) as unknown as SampleCaseLike,
        builder.api_case('ST-API-003', '读取指定仓库', 'GET', '/api/warehouses/{{warehouse_id}}', { status: 200 }, { module: '仓库' }) as unknown as SampleCaseLike,
        builder.api_case('ST-API-004', '读取仓库列表', 'GET', '/api/warehouses', { status: 200, json_equals: { '/items/0': '上海一仓' } }, { module: '仓库' }) as unknown as SampleCaseLike,
        builder.api_case('ST-API-006', '登录库存系统', 'POST', '/api/login', { status: 200, json_equals: { '/role': 'viewer' } }, { json: { user: 'demo-viewer' }, module: '账户' } as unknown as Parameters<typeof builder.api_case>[5]) as unknown as SampleCaseLike,
        builder.api_case('ST-API-005', '库存服务健康检查', 'GET', '/api/health', { status: 200 }, { module: '服务' }) as unknown as SampleCaseLike,
        builder.ui_case('ST-UI-001', '显示库存搜索框', {
          start_url: '/stock',
          actions: [],
          assertions: [{ assertion: 'visible', locators: [{ by: 'testid', value: 'stock-search' }] }],
        }, { module: '库存查询', risk: 'read' }) as unknown as SampleCaseLike,
      ],
    ],
  };

  for (const [pid, [title, category, mockUrl, cases]] of Object.entries(examples)) {
    projects.createProject(title, mockUrl, category, pid);
    projects.saveCases(pid, cases as unknown as Parameters<typeof projects.saveCases>[1]);
    const source = join(root, `${pid}.json`);
    const rows = cases.map((c) => ({ id: c.id, title: c.title, module: c.module, steps: c.steps, expected: c.expected }));
    writeFileSync(source, JSON.stringify(rows), 'utf8');
    plan.useFolder(join(root, 'data/.local/designs', pid), () => {
      plan.write(pid, source);
    });
  }

  projects.setAuth(stock, { api_case: 'ST-API-006' });
  sessions.save(stock, { variables: { role: 'viewer' } } as unknown as Parameters<typeof sessions.save>[1]);

  const folder = (pid: string, name: string, caseIds: string[] = [], parent: string | null = null): string => {
    const listed = caseFolders.listFolders(pid) as unknown as { revision: number };
    const tree = caseFolders.create(pid, name, { parentId: parent, expectedRevision: listed.revision } as unknown as Parameters<typeof caseFolders.create>[2]) as unknown as {
      revision: number;
      folders: Array<{ id: string; name: string }>;
    };
    const found = tree.folders.find((item) => item.name === name);
    if (!found) throw new Error(`Folder not created: ${name}`);
    const key = found.id;
    if (caseIds.length) {
      caseFolders.moveCases(pid, caseIds, key, { expectedRevision: tree.revision } as unknown as Parameters<typeof caseFolders.moveCases>[3]);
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

  for (const [pid, cid] of [[tickets, 'TC-API-010'], [stock, 'ST-API-005']] as const) {
    const listed = caseFolders.listFolders(pid) as unknown as { revision: number };
    caseFolders.moveCases(pid, [cid], null, { expectedRevision: listed.revision } as unknown as Parameters<typeof caseFolders.moveCases>[3]);
  }

  const hourly = scheduler.create({
    project_id: tickets,
    title: '登录接口巡检',
    case_ids: ['TC-API-006'],
    rule: { kind: 'interval', minutes: 60 },
  }) as unknown as { id: string; revision: number };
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
  }) as unknown as { id: string; revision: number };
  scheduler.update(paused.id, { enabled: false, expected_revision: paused.revision });

  const nowMs = Date.now();
  const samples: ReadonlyArray<readonly [number, string, string, string, string, string, { id: string } | null]> = [
    [7, tickets, 'TC-API-010', 'Pass', 'baseline', '', null],
    [4, stock, 'ST-API-003 ST-API-004 ST-API-002', 'Fail', 'midweek', '', null],
    [4, tickets, 'TC-API-008', 'Blocked', 'midweek', 'run-blocked', null],
    [2, tickets, 'TC-API-009 TC-API-006', 'Pass', 'checks', 'run-pass', hourly],
    [1, stock, 'ST-API-005 ST-API-003', 'Blocked', 'inventory', '', null],
    [0, tickets, 'TC-API-006', 'Pass', 'acceptance', '', null],
    [0, stock, 'ST-API-001 ST-API-002', 'Fail', 'acceptance', 'run-fail', null],
  ];
  const details: Record<string, string> = {};
  for (let idx = 0; idx < samples.length; idx += 1) {
    const sample = samples[idx];
    if (!sample) continue;
    const [days, pid, ids, expected, batch, alias, task] = sample;
    const stamp = new Date(nowMs - days * 86_400_000 - (samples.length - 1 - idx) * 1000).toISOString().replace(/Z$/, '+00:00');
    const prepared = (await plan.useFolder(join(root, 'data/.local/designs', pid), () => runner.prepare(pid, ids.split(' '), 'playwright', {
      headed: false,
      planPath: join(root, 'data/.local/designs', pid),
      batchId: `batch-${batch}`,
      trigger: task ? 'schedule' : 'manual',
      taskId: task ? task.id : null,
    }))) as unknown as { id: string };
    prepared.id = `run-demo-${String(idx + 1).padStart(2, '0')}`;
    const run = (await runner.enqueue(prepared as unknown as Parameters<typeof runner.enqueue>[0])) as unknown as { id: string };
    const result = (await runner.execute(run.id)) as unknown as { status: string };
    if (result.status !== expected) {
      throw new Error(`Sample ${ids} produced ${result.status}, expected ${expected}`);
    }
    database.update('runs', run.id, { created_at: stamp, started_at: stamp, finished_at: stamp });
    if (task) database.update('tasks', task.id, { last_run_id: run.id });
    if (alias) details[`runs/${run.id}`] = alias;
  }

  // Rewrite synthetic URLs back to portable .example.invalid hosts after execution.
  for (const [pid, domainName] of [[tickets, 'tickets'], [stock, 'stock']] as const) {
    const portable = `https://${domainName}.example.invalid`;
    projects.updateProject(pid, { url: portable });
    const cfg = projects.config(pid) as unknown as JsonRecord;
    cfg.base_url = portable;
    cfg.allowed_origins = [portable];
    projects.setConfig(pid, cfg as unknown as Parameters<typeof projects.setConfig>[1]);
  }
  return details;
}

function registerObservedCases(source: ObservationSource): void {
  const project = source.project_id;
  projects.createProject(source.project_name, 'https://docs.example.invalid', '公开站点实测', project);
  const previous: Record<string, string | null> = {};
  const records = [...(source.previous_cases || []), ...source.cases].sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  for (const obs of records) {
    const c = builder.ui_case(
      obs.case_id,
      obs.title,
      obs.automation as unknown as Parameters<typeof builder.ui_case>[2],
      { module: '公开页面', risk: 'read', source: obs.url },
    ) as unknown as SampleCaseLike;
    Object.assign(c, { steps: obs.steps, expected: obs.expected, revision: obs.revision });
    const cid = c.id;
    projects.saveCases(
      project,
      [c] as unknown as Parameters<typeof projects.saveCases>[1],
      { expectedHashes: { [cid]: previous[cid] ?? null } } as unknown as Parameters<typeof projects.saveCases>[2],
    );
    previous[cid] = domain.contentHash(projects.getCase(project, cid) as unknown as Parameters<typeof domain.contentHash>[0]);
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function observationDetail(observation: ObservationRecord): JsonRecord {
  const timeline = observation.timeline || [];
  const checks = observation.checks;
  const detail: JsonRecord = {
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
    if (!isInside(ROOT, image) || !image.endsWith('.png') || sha256Hex(readFileSync(image)) !== digest) {
      throw new Error(`Invalid screenshot for ${observation.run_id}/${observation.case_id}`);
    }
    detail.screenshots = [`${digest}.png`];
  }
  const automation = observation.automation;
  const start = automation.start_url;
  const navigation = start ? ir.describe({ action: 'goto', url: start } as unknown as Parameters<typeof ir.describe>[0]) : null;
  if (timeline.length) {
    const first = timeline[0];
    if (timeline.length !== 1 || checks.length || first?.text !== navigation || first?.status !== 'failed') {
      return detail;
    }
  }
  const [key, status] = timeline.length ? ['pending_steps', 'not_run'] : ['definition_steps', 'definition_only'];
  const planned: ObservationTimelineEntry[] = [];
  if (!timeline.length && navigation) planned.push({ text: navigation, status });
  for (const step of [...(automation.actions || []), ...(automation.assertions || [])]) {
    const entry: ObservationTimelineEntry = {
      text: step.name || ir.describe(step as unknown as Parameters<typeof ir.describe>[0]),
      status,
    };
    if (Object.hasOwn(step, 'assertion')) entry.check = true;
    planned.push(entry);
  }
  if (planned.length) detail[key] = planned;
  return detail;
}

export function refreshObservationDetails(data: FixtureMap, source: ObservationSource): void {
  data[`/observations/${source.project_id}`] = source;
  const records = [...(source.previous_cases || []), ...source.cases];
  const details: Record<string, JsonRecord> = {};
  const runIds = new Set<string>();
  for (const r of records) {
    details[`${r.run_id}\0${r.case_id}\0${String(r.revision)}`] = observationDetail(r);
    runIds.add(r.run_id);
  }
  const listings: ListingRow[][] = [...runIds].map((id) => (data[`/runs/${id}`] as { results: ListingRow[] }).results);
  for (const [path, val] of Object.entries(data)) {
    if (path === '/results' || path.startsWith('/results?')) {
      listings.push((val as ListingResponse).items);
    }
  }
  for (const rows of listings) {
    for (const row of rows) {
      const key = `${String(row.run_id ?? '')}\0${String(row.case_id ?? '')}\0${String(row.case_revision ?? '')}`;
      if (row.project_id === source.project_id && Object.hasOwn(details, key)) {
        row.detail = details[key];
      }
    }
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
function addObservations(data: FixtureMap, source: ObservationSource): void {
  const project = source.project_id;
  const labels: Record<'pass' | 'fail' | 'not_run', string> = { pass: 'Pass', fail: 'Fail', not_run: 'NotRun' };
  data[`/observations/${project}`] = source;
  const observedRuns: Record<string, ListingRow[]> = {};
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
    const casesListing = data['/cases'] as ListingResponse;
    const item = casesListing.items.find((it) => it.project_id === project && it.case_id === cid);
    const revision = obs.revision;
    const row: ListingRow = {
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
    if (item) Object.assign(item, current, { revision });
    const caseEntry = data[`/projects/${project}/cases/${cid}`];
    if (caseEntry && typeof caseEntry === 'object') Object.assign(caseEntry, current);
  }

  const appendHistory = (key: string, entity: ListingRow): void => {
    const status = String(entity.history_status ?? '');
    for (const path of [key, `${key}?status=${status}`]) {
      const response = data[path] as ListingResponse;
      response.items.push(entity);
      response.total += 1;
      const outcome = entity.state?.outcome;
      if (outcome) {
        response.state_counts[outcome] = (response.state_counts[outcome] ?? 0) + 1;
      }
    }
  };

  for (const [runId, rows] of Object.entries(observedRuns)) {
    const first = rows[0];
    if (!first) continue;
    const counts = {
      pass: rows.filter((r) => r.state?.outcome === 'pass').length,
      fail: rows.filter((r) => r.state?.outcome === 'fail').length,
      not_run: rows.filter((r) => r.state?.outcome === 'not_run').length,
    };
    const outcome: 'pass' | 'fail' | 'not_run' = counts.fail ? 'fail' : counts.pass === rows.length ? 'pass' : 'not_run';
    const last = rows.reduce((a, b) => (String(b.observed_at ?? '') > String(a.observed_at ?? '') ? b : a));
    const started = rows.map((r) => String(r.started_at ?? '')).sort()[0];
    const reportId = `run_${runId}`;
    const link = `/api/task-reports/${reportId}`;
    const report = {
      report_id: reportId,
      status: 'ready',
      download_url: `${link}/excel`,
      markdown_download_url: `${link}/markdown`,
      bugs_download_url: `${link}/bugs`,
    };
    const state = { ...(last.state as JsonRecord), scope: { project_id: project, run_id: runId }, outcome };
    const reason = String(rows.find((r) => r.reason)?.reason ?? '');
    const run: ListingRow = {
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
      finished_at: String(last.observed_at ?? ''),
      test_report: report,
    };
    data[`/runs/${runId}`] = { ...run, results: rows };
    data[`/task-reports/${reportId}`] = report;
    appendHistory('/runs', run);
    for (const row of rows) {
      appendHistory('/results', row);
    }
  }
  for (const [path, response] of Object.entries(data)) {
    if (path === '/runs' || path === '/results' || path.startsWith('/runs?status=') || path.startsWith('/results?status=')) {
      (response as ListingResponse).items.sort((a, b) =>
        String(b.created_at || b.started_at || '').localeCompare(String(a.created_at || a.started_at || '')));
    }
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
async function fetchFixtures(baseUrl: string): Promise<FixtureMap> {
  const data: FixtureMap = {};
  const read = async <T = unknown,>(path: string): Promise<T> => {
    const res = await fetch(`${baseUrl}/api${path}`);
    if (!res.ok) throw new Error(`GET /api${path} failed: ${res.status}`);
    const val = (await res.json()) as T;
    data[path] = val;
    return val;
  };
  const file = async (path: string, filename: string): Promise<void> => {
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
  const tasks = data['/tasks'] as Array<{ id: string }>;
  for (const task of tasks) {
    await read(`/tasks/${task.id}`);
  }
  for (const status of ['Pass', 'Fail', 'NotRun']) {
    for (const listing of ['/runs', '/results']) {
      await read(`${listing}?status=${status}`);
    }
  }
  const reportFiles = async (reportId: string): Promise<void> => {
    const report = `/task-reports/${reportId}`;
    await read(report);
    for (const [name, suffix] of [['excel', 'xlsx'], ['markdown', 'md'], ['bugs', 'md']] as const) {
      await file(`${report}/${name}`, `${reportId}-${name}.${suffix}`);
    }
  };
  const runsListing = data['/runs'] as { items: Array<{ id: string }> };
  for (const entry of runsListing.items) {
    const run = await read<RunSummary>(`/runs/${entry.id}`);
    await reportFiles(run.test_report.report_id);
  }
  const projectList = data['/projects'] as ProjectSummary[];
  for (const project of projectList) {
    const pid = encodeURIComponent(project.id);
    const source = `/projects/${pid}`;
    for (const p of [source, `${source}/folders`, `/case-definitions/${pid}`, `/case-plans/${pid}/deliveries`, `${source}/knowledge`]) {
      await read(p);
    }
    const design = await read<PlanDesignResponse>(`/case-plans/${pid}`);
    if (design.exists) await file(`/case-plans/${pid}/excel`, `${pid}-design.xlsx`);
    if (design.test_report?.report_id) await reportFiles(design.test_report.report_id);
    const materials = await read<{ items: MaterialEntry[] }>(`/project-materials/${pid}`);
    for (const item of materials.items) {
      await file(item.download_url.replace(/^\/api/, ''), item.name.split('/').pop() ?? 'file');
      if (item.category === 'knowledge' && item.text) {
        await read(`/project-materials/${pid}/knowledge/${encodeURIComponent(item.id)}?all=1`);
      }
    }
    if (project.cases.api) {
      for (const part of ['collection', 'environment']) {
        await read(`${source}/postman?part=${part}`);
      }
    }
    for (const listing of ['/cases', '/load-tests/options']) {
      await read(`${listing}?projects=${pid}`);
    }
  }
  const casesListing = data['/cases'] as { items: CaseSummary[] };
  for (const c of casesListing.items) {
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

async function render(
  root: string,
  pages: Record<string, string>,
  observed: ObservationSource | null,
  mocks: SampleMocks,
): Promise<void> {
  const output = join(ROOT, 'preview');
  let app: ReturnType<typeof createApp> | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (app) void app.handle(req, res);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  app = createApp(port, { startWorker: false });
  const teardown = await (app.lifespan as () => Promise<() => Promise<void>>)();
  let data: FixtureMap;
  try {
    data = await fetchFixtures(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((done) => {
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
  ) as FixtureMap;
  if (observed) addObservations(data, observed);
  addSampleEnvironmentsAndSync(data);
  enrichWorkbooks(data);
  const sanitizePaths = (jsonText: string): string => {
    let cleaned = jsonText;
    for (const [rawPath, label] of [[root, '/示例/autoSkill'], [ROOT, '/示例/程序'], [homedir(), '/示例']] as const) {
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
  const entries: Record<string, string> = { index: 'dashboard' };
  for (const [route, name] of Object.entries(pages)) {
    entries[name] = route;
  }
  const runsObj = data['/runs'] as ListingResponse | undefined;
  const latestNonRunoobMs = Math.max(
    ...(runsObj?.items || [])
      .filter((r) => r.project_id !== 'runoob')
      .map((r) => Date.parse(String(r.finished_at || r.created_at || '')))
      .filter(Number.isFinite),
  );
  for (const [name, route] of Object.entries(entries)) {
    const routeLinks = routeModulePreloads(route)
      .map((href) => `  <link rel="modulepreload" href="${href}">`)
      .join('\n');
    let pageHtml = routeLinks ? template.replace('</head>', `${routeLinks}\n</head>`) : template;
    if (route.startsWith('runs/') && data[`/${route}`]) {
      const projectsList = (data['/projects'] as ProjectSummary[] | undefined) || [];
      const projectsSummary = projectsList.map((summary) => {
        const detail = (data[`/projects/${summary.id}`] as ProjectDetail | undefined) || {};
        const envs = detail.environments || [];
        const env = envs.find((e) => e.id === detail.active_environment_id) || envs.find((e) => e.is_default) || envs[0] || null;
        return env ? { ...summary, environments: envs, active_environment_id: env.id, environment: env } : summary;
      });
      const settingsObj = (data['/settings'] as JsonRecord | undefined) || {};
      const seedPayload = {
        seed_ms: latestNonRunoobMs,
        run: data[`/${route}`],
        status: data['/status'],
        settings: { ...settingsObj, legacy_dashboard_import_eligible: false },
        projects: projectsSummary,
      };
      const seedJson = sanitizePaths(JSON.stringify(seedPayload)).replaceAll('<', '\\u003c');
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
const ROUTE_PRELOADS: Record<string, string[]> = {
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

function routeModulePreloads(route: string): string[] {
  const clean = String(route || 'dashboard');
  if (clean.startsWith('runs/')) return RUN_DETAIL_UI;
  const page = clean.split(/[/?]/, 1)[0] || 'dashboard';
  return ROUTE_PRELOADS[page] ?? ROUTE_PRELOADS.dashboard ?? [];
}

function addSampleEnvironmentsAndSync(data: FixtureMap): void {
  const stockRoom = data['/projects/stock-room'];
  if (stockRoom && typeof stockRoom === 'object') {
    Object.assign(stockRoom, {
      environments: [
        { id: 'dev', name: '开发环境', base_url: 'https://stock-dev.example.invalid', variables: { warehouse_id: 'WH-DEV' }, is_default: true },
        { id: 'test', name: '测试环境', base_url: 'https://stock-test.example.invalid', variables: { warehouse_id: 'WH-TEST' }, is_default: false },
      ],
      active_environment_id: 'dev',
    });
  }
  const ticketDesk = data['/projects/ticket-desk'];
  if (ticketDesk && typeof ticketDesk === 'object') {
    Object.assign(ticketDesk, {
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

function isColdFixtureEntry(key: string, value: unknown): boolean {
  if (value && typeof value === 'object' && typeof (value as JsonRecord).base64 === 'string') return true;
  if (key.includes('/script?engine=') || key.includes('/postman')) return true;
  if (REDUNDANT_BOOT_KEYS.has(key)) return true;
  return COLD_PREFIXES.some((prefix) => key.startsWith(prefix))
    || REDUNDANT_BOOT_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function buildBootFixtures(data: FixtureMap): FixtureMap {
  const boot: FixtureMap = {};
  for (const [key, value] of Object.entries(data)) {
    if (!isColdFixtureEntry(key, value)) boot[key] = value;
  }
  return boot;
}

function writeFixtureBundles(output: string, data: FixtureMap, transform: (text: string) => string = (text) => text): void {
  writeFileSync(join(output, 'fixtures.json'), transform(JSON.stringify(data)) + '\n', 'utf8');
  writeFileSync(join(output, 'fixtures-boot.json'), transform(JSON.stringify(buildBootFixtures(data))) + '\n', 'utf8');
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const workbooksOnly = argv.includes('--workbooks-only');
  const observationsOnly = argv.includes('--observations-only');
  if (workbooksOnly || observationsOnly) {
    const output = join(ROOT, 'preview');
    const data = readJson(join(output, 'fixtures.json')) as FixtureMap;
    if (observationsOnly) {
      const source = readJson(join(ROOT, 'scripts/fixtures/runoob-observations.json')) as ObservationSource;
      refreshObservationDetails(data, source);
    }
    enrichWorkbooks(data);
    writeFixtureBundles(output, data);
    return;
  }

  await withTempDir('autoskill-preview-', async (root) => {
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
      const observed = existsSync(evidence) ? (readJson(evidence) as ObservationSource) : null;
      if (observed) registerObservedCases(observed);
      await render(root, pages, observed, mocks);
    } finally {
      await mocks.close();
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else {
          process.env[k] = saved[k];
        }
      }
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
