// Concurrent execution of frozen saved cases with independent per-iteration sessions.
import { textOrEmpty } from './core/text.mts';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { sha256File } from './files.mts';
import * as loadReport from './load-report.mts';
import * as paths from './paths.mts';
import * as ir from './replay/ir.mts';
import { ENGINES, enqueue as enqueueRun, publicRunSync } from './runner-lifecycle.mts';
import { buildPlan } from './runner-planning.mts';
import * as runtimeLog from './runtime-log.mts';
import * as taskContext from './task-context.mts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = join(THIS_DIR, 'load-worker.mts');

interface LoadConfig {
  mode: 'performance' | 'stress';
  driver: string;
  driver_version: string;
  worker_sha256?: string;
  initial_concurrency?: number;
  max_concurrency?: number;
  step_concurrency?: number;
  step_duration_seconds?: number;
  concurrency?: number;
  iterations?: number;
  ramp_up_seconds?: number;
  duration_seconds?: number;
  target_requests?: number;
}

interface PrepareOptions extends Record<string, unknown> {
  engine?: string;
  headed?: boolean | null;
  inputs?: unknown;
}

interface RunRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  created_at?: string;
  started_at?: string;
  finished_at?: string;
  total?: number;
  done?: number;
  passed?: number;
  failed?: number;
  blocked?: number;
  not_run?: number;
  cancel?: unknown;
  state?: unknown;
}

interface ResultRow extends Record<string, unknown> {
  id?: string | number;
  prerequisite?: unknown;
  status?: string;
  detail?: unknown;
  duration_ms?: number;
  state?: unknown;
}

interface LoadSample {
  elapsed_ms: number;
  start_ms: number;
  success: boolean;
}

interface SqlStatementLike {
  all(...params: unknown[]): Array<Record<string, unknown>>;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqlConnectionLike {
  isTransaction?: boolean;
  exec(sql: string): void;
  prepare(sql: string): SqlStatementLike;
}

interface TaskStateModuleLike {
  runValues?: (run: RunRow, options?: { results?: ResultRow[]; resultStates?: unknown[] | null; connection?: SqlConnectionLike }) => RunRow;
  run_values?: (run: RunRow, options?: { results?: ResultRow[]; resultStates?: unknown[] | null; connection?: SqlConnectionLike }) => RunRow;
  run?: (run: RunRow) => unknown;
  result?: (row: ResultRow, arg2: null, options: { connection: SqlConnectionLike; runRow: RunRow }) => unknown;
}

interface TaskReportsModuleLike {
  peek?: (key: string) => unknown;
}

interface ManifestCaseLike {
  extensions?: { traffic?: string };
  [key: string]: unknown;
}

interface FrozenManifestLike {
  selected: string[];
  cases: Record<string, ManifestCaseLike>;
  load?: Partial<LoadConfig>;
}

interface WorkerResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface MetricsOptions {
  results?: ResultRow[] | null;
  samples?: LoadSample[] | null;
  taskStateMod?: TaskStateModuleLike | null;
}

interface SummarySyncOptions {
  results?: ResultRow[] | null;
  resultStates?: unknown[] | null;
  connection?: SqlConnectionLike | null;
  samples?: LoadSample[] | null;
  includeMetrics?: boolean;
  taskState?: TaskStateModuleLike | null;
}

interface SummaryOptions extends Omit<SummarySyncOptions, 'taskState'> {
  taskStateMod?: TaskStateModuleLike | null;
}

interface GetOptions {
  taskStateMod?: TaskStateModuleLike | null;
  taskReportsMod?: TaskReportsModuleLike | null;
}

export function configuration(spec: Record<string, unknown>): LoadConfig {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('压测参数必须是对象');
  }

  function integer(key: string, title: string, defaultVal: number | undefined = undefined): number {
    const value = Object.hasOwn(spec, key) && spec[key] !== undefined ? spec[key] : defaultVal;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new Error(`${title}需要是正整数`);
    }
    return value;
  }

  function seconds(key: string, title: string, { zero = false } = {}): number {
    const value = Object.hasOwn(spec, key) && spec[key] !== undefined ? spec[key] : (zero ? 0 : undefined);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!value && !zero)) {
      throw new Error(`${title}${zero ? '需要是非负秒数' : '需要是正秒数'}`);
    }
    return value;
  }

  const mode = spec.mode ?? 'performance';
  if (mode !== 'performance' && mode !== 'stress') {
    throw new Error('测试模式须为 performance 或 stress');
  }
  const load: LoadConfig = { mode, driver: 'node24', driver_version: process.versions.node };
  if (mode === 'stress') {
    load.initial_concurrency = integer('initial_concurrency', '初始并发数');
    load.max_concurrency = integer('max_concurrency', '最大并发数');
    load.step_concurrency = integer('step_concurrency', '每级增加并发数');
    load.step_duration_seconds = seconds('step_duration_seconds', '每级持续时间');
    if (load.max_concurrency < load.initial_concurrency) {
      throw new Error('最大并发数不能小于初始并发数');
    }
    return load;
  }
  load.concurrency = integer('concurrency', '并发数', Object.hasOwn(spec, 'iterations') ? 1 : undefined);
  if (Object.hasOwn(spec, 'iterations') && spec.iterations !== undefined && spec.iterations !== null) {
    load.iterations = integer('iterations', '迭代次数');
    load.ramp_up_seconds = seconds('ramp_up_seconds', '渐增时间', { zero: true });
    return load;
  }
  if (spec.duration_seconds !== undefined && spec.duration_seconds !== null) {
    load.duration_seconds = seconds('duration_seconds', '持续时间');
  }
  if (spec.target_requests !== undefined && spec.target_requests !== null) {
    load.target_requests = integer('target_requests', '目标请求数');
  }
  if (!Object.hasOwn(load, 'target_requests') && !Object.hasOwn(load, 'duration_seconds')) {
    throw new Error('请填写持续时间或目标请求数');
  }
  return load;
}

export function _worker_hash(): string {
  return sha256File(WORKER_FILE);
}

export function prepare(projectId: string, caseIds: string[] | null = null, {
  engine = 'locust',
  headed = null,
  inputs = null,
  ...spec
}: PrepareOptions = {}) {
  if (headed !== null && typeof headed !== 'boolean') {
    throw new Error('显示浏览器窗口必须为布尔值');
  }
  const load: LoadConfig = { ...configuration(spec), worker_sha256: _worker_hash() };
  if (![...ENGINES, 'locust', 'http', 'node24'].includes(engine)) {
    throw new Error('压测引擎为 Locust');
  }
  if (caseIds !== null && (!Array.isArray(caseIds) || !caseIds.length || caseIds.some((v) => typeof v !== 'string' || !v))) {
    throw new Error('请选择至少一条有效用例');
  }
  const [frozen, manifest] = executionInputs.freeze(projectId, caseIds, 'locust', {
    load,
    apiOnly: true,
    inputs,
  }) as [Record<string, unknown>, FrozenManifestLike];
  const plan = buildPlan(manifest.selected, manifest.cases as Parameters<typeof buildPlan>[1]) as Array<[string, ...unknown[]]>;
  const resources = manifest.selected.filter((key) => manifest.cases[key]?.extensions?.traffic === 'resource');
  if (resources.length) {
    throw new Error(`压测需要业务 API 用例；以下是页面资源请求：${resources.join('、')}`);
  }
  const unavailable = plan.filter(([id]) => !ir.is_replayable(manifest.cases[id])).map(([id]) => id);
  if (unavailable.length) {
    throw new Error(`这些前置用例没有可回放的步骤：${unavailable.join('、')}`);
  }
  return {
    id: database.newId('run'),
    family: 'load',
    project_id: projectId,
    engine: 'locust',
    trigger: 'manual',
    status: 'Queued',
    case_ids: manifest.selected,
    total: manifest.selected.length * (load.iterations ?? 0),
    load_mode: load.mode,
    created_at: database.now(),
    headed: 0,
    session_id: taskContext.sessionId() || '',
    ...frozen,
  };
}

export function enqueue(projectId: string, caseIds: string[] | null = null, options: PrepareOptions = {}) {
  return enqueueRun(prepare(projectId, caseIds, options));
}

function runWorkerProcess(runId: string, ownerPid: number): Promise<WorkerResult> {
  return new Promise((resolveFn, rejectFn) => {
    const child = spawn(
      process.execPath,
      [WORKER_FILE, runId, String(ownerPid)],
      {
        cwd: paths.APP,
        env: paths.childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', rejectFn);
    child.on('exit', (code) => {
      resolveFn({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
      });
    });
  });
}

export async function executeClaimed(run: RunRow) {
  const started = performance.now();
  let reason = '';
  try {
    const stored = executionInputs.load(run) as FrozenManifestLike;
    if (stored.load?.driver !== 'node24') {
      throw new Error('此排队记录使用旧压测引擎，请选择接口用例并创建新的 Locust 测试');
    }
    if (stored.load?.worker_sha256 !== _worker_hash()) {
      throw new Error('Locust 执行器在排队期间已更新，请重新创建压测');
    }
    executionInputs.load(run, { checkEngine: true });
    if (stored.load.driver_version !== process.versions.node) {
      throw new Error(`需要 Node.js ${stored.load.driver_version}，请检查当前运行环境`);
    }
    const child = await runWorkerProcess(run.id, process.pid);
    if (child.code !== 0) {
      const stderrTail = child.stderr.trim().slice(-400);
      runtimeLog.error('load', 'load.worker_failed', {
        run_id: run.id,
        project_id: run.project_id,
        ms: runtimeLog.elapsedMs(started),
        status: child.code,
        err: stderrTail,
      });
      reason = 'Locust 工作进程异常退出，请核对运行环境和已安装的引擎版本';
    } else {
      reason = textOrEmpty((JSON.parse(child.stdout) as { reason?: unknown }).reason);
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'Error' && !error.stack?.includes('TypeError')) {
      reason = error.message;
    } else {
      reason = '无法读取冻结输入或启动 Locust 工作进程';
    }
    runtimeLog.error('load', 'load.error', {
      exc: error instanceof Error ? error : null,
      run_id: run.id,
      project_id: run.project_id,
      ms: runtimeLog.elapsedMs(started),
    });
  }

  const row = database.one('SELECT * FROM runs WHERE id=?', [run.id]) as RunRow;
  const counts = {
    done: Number(row.done ?? 0),
    passed: Number(row.passed ?? 0),
    failed: Number(row.failed ?? 0),
    blocked: Number(row.blocked ?? 0),
  };
  const status = row.cancel
    ? 'Cancelled'
    : counts.failed
      ? 'Fail'
      : (reason || counts.blocked || !counts.done || counts.done < Number(row.total ?? 0))
        ? 'Blocked'
        : 'Pass';
  database.finishRun(run.id, process.pid, counts, status, reason);
  runtimeLog.emit(status === 'Pass' ? 'info' : 'warn', 'load', 'load.finish', {
    run_id: run.id,
    project_id: run.project_id,
    status,
    ms: runtimeLog.elapsedMs(started),
    err: reason,
    meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
  });
  return database.one('SELECT * FROM runs WHERE id=?', [run.id]) as RunRow | null;
}

function elapsedSeconds(run: RunRow): number {
  if (!run.started_at) return 0;
  const start = Date.parse(run.started_at);
  const finish = run.finished_at ? Date.parse(run.finished_at) : Date.now();
  return Math.max(0, (finish - start) / 1000);
}

function percentiles(values: number[], { jmeter }: { jmeter: boolean }): [number | null, number | null, number | null] {
  if (!values.length) return [null, null, null];
  const slice = jmeter ? values.slice(-20_000) : values;
  const ordered = [...slice].sort((a, b) => a - b);
  const size = ordered.length;
  const pct = (fraction: number): number | null => {
    if (!jmeter) {
      return ordered[Math.ceil(size * fraction) - 1] ?? null;
    }
    const position = (size + 1) * fraction;
    if (position <= 1) return ordered[0] ?? null;
    if (position >= size) return ordered[size - 1] ?? null;
    const lower = Math.floor(position);
    const lowVal = ordered[lower - 1] ?? 0;
    const highVal = ordered[lower] ?? lowVal;
    return lowVal + (position - lower) * (highVal - lowVal);
  };
  return [pct(0.5), pct(0.95), pct(0.99)];
}

export function metricsSync(run: RunRow, { results = null, samples = null, taskStateMod = null }: MetricsOptions = {}) {
  const rows = (results ?? database.rows('SELECT * FROM results WHERE run_id = ?', [run.id])) as ResultRow[];
  let effectiveRun = run;
  if (!Object.hasOwn(effectiveRun, 'not_run')) {
    const rvFn = taskStateMod?.runValues ?? taskStateMod?.run_values;
    if (typeof rvFn === 'function') {
      effectiveRun = rvFn(effectiveRun, { results: rows });
    } else {
      const done = rows.filter((r) => !r.prerequisite).length;
      const passed = rows.filter((r) => !r.prerequisite && r.status === 'Pass').length;
      const failed = rows.filter((r) => !r.prerequisite && r.status === 'Fail').length;
      effectiveRun = {
        ...effectiveRun,
        passed,
        failed,
        not_run: Math.max(0, (effectiveRun.total ?? 0) - done),
      };
    }
  }
  const passedCount = Number(effectiveRun.passed ?? 0);
  const failedCount = Number(effectiveRun.failed ?? 0);
  const completed = passedCount + failedCount;
  let requests: number;
  let targets: number[];
  let elapsed: number;
  let throughput: number | null;
  let errorRate: number | null;

  if (samples !== null) {
    requests = samples.length;
    targets = samples.map((s) => s.elapsed_ms);
    if (samples.length) {
      let minStart = Infinity;
      let maxEnd = -Infinity;
      for (const s of samples) {
        if (s.start_ms < minStart) minStart = s.start_ms;
        const end = s.start_ms + s.elapsed_ms;
        if (end > maxEnd) maxEnd = end;
      }
      elapsed = (maxEnd - minStart) / 1000;
    } else {
      elapsed = 0;
    }
    throughput = elapsed ? requests / elapsed : null;
    errorRate = requests ? samples.filter((s) => !s.success).length / requests : null;
  } else {
    targets = [];
    requests = 0;
    for (const row of rows) {
      const detail = (typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {})) as Record<string, unknown>;
      if (detail.request) requests += 1;
      if (!row.prerequisite && (detail.request || detail.steps)) {
        targets.push(Number(row.duration_ms ?? 0));
      }
    }
    elapsed = elapsedSeconds(effectiveRun);
    throughput = elapsed ? completed / elapsed : 0;
    errorRate = completed ? failedCount / completed : null;
  }
  const [median, p95, p99] = percentiles(targets, { jmeter: samples !== null });
  return {
    planned_cases: effectiveRun.total,
    completed_cases: completed,
    unexecuted_cases: effectiveRun.not_run,
    request_count: requests,
    elapsed_seconds: elapsed,
    throughput_per_second: throughput,
    error_rate: errorRate,
    latency_samples: targets.length,
    p50_ms: median,
    p95_ms: p95,
    p99_ms: p99,
  };
}

export async function metrics(run: RunRow, { results = null, samples = null, taskStateMod = null }: MetricsOptions = {}) {
  const taskState = (taskStateMod ?? await import('./task-state.mts').catch(() => null)) as TaskStateModuleLike | null;
  return metricsSync(run, { results, samples, taskStateMod: taskState });
}

function summarySync(run: RunRow, {
  results = null,
  resultStates = null,
  connection = null,
  samples = null,
  includeMetrics = true,
  taskState = null,
}: SummarySyncOptions = {}) {
  const runBody = (conn: SqlConnectionLike) => {
    const rows: ResultRow[] = results ?? conn.prepare('SELECT * FROM results WHERE run_id=? ORDER BY id').all(run.id).map((r) => ({ ...r }));
    const targets = rows.filter((r) => !r.prerequisite);
    const rvFn = taskState?.runValues ?? taskState?.run_values;
    const values = typeof rvFn === 'function'
      ? rvFn(run, { results: targets, resultStates, connection: conn })
      : { ...run, state: taskState?.run?.(run) ?? null };
    const manifest = executionInputs.load(run) as FrozenManifestLike;
    const project = conn.prepare('SELECT name FROM projects WHERE id = ?').get(run.project_id) as { name?: string } | undefined;
    const pub = {
      ...(publicRunSync(values as Parameters<typeof publicRunSync>[0], { state: values.state, taskStateMod: taskState }) as Record<string, unknown>),
      case_ids: manifest.selected,
      load: { mode: 'performance', ...manifest.load },
      project_name: project?.name ?? run.project_id,
    };
    if (!includeMetrics) return pub;
    let resolvedSamples = samples;
    const drv = manifest.load?.driver;
    if (resolvedSamples === null && (drv === 'locust' || drv === 'node24')) {
      for (const row of targets) {
        if (!Object.hasOwn(row, 'state')) {
          if (typeof taskState?.result === 'function') {
            row.state = taskState.result(row, null, { connection: conn, runRow: run });
          } else {
            row.state = { evidence: 'valid', outcome: row.status === 'Pass' ? 'pass' : 'fail' };
          }
        }
      }
      resolvedSamples = (loadReport.projectSync(run, targets as unknown as Parameters<typeof loadReport.projectSync>[1], manifest as unknown as Parameters<typeof loadReport.projectSync>[2], { taskStateMod: taskState as unknown as NonNullable<Parameters<typeof loadReport.projectSync>[3]>['taskStateMod'] }) as unknown as { samples: LoadSample[] }).samples;
    }
    return {
      ...pub,
      metrics: metricsSync(values, { results: rows, samples: resolvedSamples, taskStateMod: taskState }),
    };
  };

  if (connection) return runBody(connection);
  return database.withConnection((conn: SqlConnectionLike) => {
    conn.exec('BEGIN');
    try {
      return runBody(conn);
    } finally {
      if (conn.isTransaction) conn.exec('COMMIT');
    }
  });
}

export async function summary(run: RunRow, {
  results = null,
  resultStates = null,
  connection = null,
  samples = null,
  includeMetrics = true,
  taskStateMod = null,
}: SummaryOptions = {}) {
  const taskState = (taskStateMod ?? await import('./task-state.mts').catch(() => null)) as TaskStateModuleLike | null;
  return summarySync(run, { results, resultStates, connection, samples, includeMetrics, taskState });
}

export async function get(runId: string, { taskStateMod = null, taskReportsMod = null }: GetOptions = {}) {
  const taskState = (taskStateMod ?? await import('./task-state.mts').catch(() => null)) as TaskStateModuleLike | null;
  const taskReports = (taskReportsMod ?? await import('./task-reports.mts').catch(() => null)) as TaskReportsModuleLike | null;
  return database.withConnection((conn: SqlConnectionLike) => {
    conn.exec('BEGIN');
    try {
      const saved = conn.prepare("SELECT * FROM runs WHERE id = ? AND family = 'load'").get(runId);
      if (!saved) throw new Error('压测运行不存在');
      const run = { ...saved } as RunRow;
      const rows: ResultRow[] = conn.prepare('SELECT * FROM results WHERE run_id = ? ORDER BY id').all(runId).map((r) => ({ ...r }));
      for (const row of rows) {
        row.detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
        if (typeof taskState?.result === 'function') {
          row.state = taskState.result(row, null, { connection: conn, runRow: run });
        } else {
          row.state = { evidence: 'valid', outcome: row.status === 'Pass' ? 'pass' : 'fail' };
        }
      }
      const states = rows.filter((r) => !r.prerequisite).map((r) => r.state);
      const manifest = executionInputs.load(run) as FrozenManifestLike;
      const report = loadReport.projectSync(run, rows as unknown as Parameters<typeof loadReport.projectSync>[1], manifest as unknown as Parameters<typeof loadReport.projectSync>[2], { taskStateMod: taskState as unknown as NonNullable<Parameters<typeof loadReport.projectSync>[3]>['taskStateMod'] }) as unknown as { samples: LoadSample[]; [key: string]: unknown };
      const drv = manifest.load?.driver;
      const samples = (drv === 'locust' || drv === 'node24') ? report.samples : null;
      const sum = summarySync(run, {
        results: rows,
        resultStates: states,
        connection: conn,
        samples,
        taskState,
      });
      const testReport = typeof taskReports?.peek === 'function' ? taskReports.peek(`run_${runId}`) : null;
      return {
        ...sum,
        results: rows,
        load_report: report,
        test_report: testReport,
      };
    } finally {
      if (conn.isTransaction) conn.exec('COMMIT');
    }
  });
}
