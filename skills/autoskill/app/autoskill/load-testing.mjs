// Concurrent execution of frozen saved cases with independent per-iteration sessions.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as database from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as loadReport from './load-report.mjs';
import * as paths from './paths.mjs';
import * as ir from './replay/ir.mjs';
import * as runner from './runner.mjs';
import * as runtimeLog from './runtime-log.mjs';
import * as taskContext from './task-context.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = join(THIS_DIR, 'load-worker.mjs');

export function configuration(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('压测参数必须是对象');
  }

  function integer(key, title, defaultVal = undefined) {
    const value = Object.hasOwn(spec, key) && spec[key] !== undefined ? spec[key] : defaultVal;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw new Error(`${title}需要是正整数`);
    }
    return value;
  }

  function seconds(key, title, { zero = false } = {}) {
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
  const load = { mode, driver: 'node24', driver_version: process.versions.node };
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
  if (Object.hasOwn(spec, 'iterations') && (!Object.hasOwn(spec, 'mode') || spec.driver === 'node24' || spec.driver === 'locust')) {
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

export function _worker_hash() {
  return createHash('sha256').update(readFileSync(WORKER_FILE)).digest('hex');
}

export function prepare(projectId, caseIds = null, {
  engine = 'locust',
  headed = null,
  inputs = null,
  ...spec
} = {}) {
  if (headed !== null && typeof headed !== 'boolean') {
    throw new Error('显示浏览器窗口必须为布尔值');
  }
  const load = { ...configuration(spec), worker_sha256: _worker_hash() };
  if (![...runner.ENGINES, 'locust', 'http', 'node24'].includes(engine)) {
    throw new Error('压测引擎为 Locust');
  }
  if (caseIds !== null && (!Array.isArray(caseIds) || !caseIds.length || caseIds.some((v) => typeof v !== 'string' || !v))) {
    throw new Error('请选择至少一条有效用例');
  }
  const [frozen, manifest] = executionInputs.freeze(projectId, caseIds, 'locust', {
    load,
    apiOnly: true,
    inputs,
  });
  const plan = runner.buildPlan(manifest.selected, manifest.cases);
  const resources = manifest.selected.filter((key) => manifest.cases[key].extensions?.traffic === 'resource');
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

export function enqueue(projectId, caseIds = null, options = {}) {
  return runner.enqueue(prepare(projectId, caseIds, options));
}

function runWorkerProcess(runId, ownerPid) {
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
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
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

export async function executeClaimed(run) {
  const started = performance.now();
  let reason = '';
  try {
    const stored = executionInputs.load(run);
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
      reason = JSON.parse(child.stdout).reason;
    }
  } catch (error) {
    if (error?.name === 'Error' && !error.stack?.includes('TypeError')) {
      reason = error.message;
    } else {
      reason = '无法读取冻结输入或启动 Locust 工作进程';
    }
    runtimeLog.error('load', 'load.error', {
      exc: error,
      run_id: run.id,
      project_id: run.project_id,
      ms: runtimeLog.elapsedMs(started),
    });
  }

  const row = database.one('SELECT * FROM runs WHERE id=?', [run.id]);
  const counts = {
    done: row.done,
    passed: row.passed,
    failed: row.failed,
    blocked: row.blocked,
  };
  const status = row.cancel
    ? 'Cancelled'
    : counts.failed
      ? 'Fail'
      : (reason || counts.blocked || !counts.done || counts.done < row.total)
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
  return database.one('SELECT * FROM runs WHERE id=?', [run.id]);
}

function elapsedSeconds(run) {
  if (!run.started_at) return 0;
  const start = Date.parse(run.started_at);
  const finish = run.finished_at ? Date.parse(run.finished_at) : Date.now();
  return Math.max(0, (finish - start) / 1000);
}

function percentiles(values, { jmeter }) {
  if (!values.length) return [null, null, null];
  const slice = jmeter ? values.slice(-20_000) : values;
  const ordered = [...slice].sort((a, b) => a - b);
  const size = ordered.length;
  const pct = (fraction) => {
    if (!jmeter) {
      return ordered[Math.ceil(size * fraction) - 1];
    }
    const position = (size + 1) * fraction;
    if (position <= 1) return ordered[0];
    if (position >= size) return ordered[size - 1];
    const lower = Math.floor(position);
    return ordered[lower - 1] + (position - lower) * (ordered[lower] - ordered[lower - 1]);
  };
  return [pct(0.5), pct(0.95), pct(0.99)];
}

export function metricsSync(run, { results = null, samples = null, taskStateMod = null } = {}) {
  const rows = results ?? database.rows('SELECT * FROM results WHERE run_id = ?', [run.id]);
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
  const completed = effectiveRun.passed + effectiveRun.failed;
  let requests;
  let targets;
  let elapsed;
  let throughput;
  let errorRate;

  if (samples !== null) {
    requests = samples.length;
    targets = samples.map((s) => s.elapsed_ms);
    if (samples.length) {
      const maxEnd = Math.max(...samples.map((s) => s.start_ms + s.elapsed_ms));
      const minStart = Math.min(...samples.map((s) => s.start_ms));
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
      const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
      if (detail.request) requests += 1;
      if (!row.prerequisite && (detail.request || detail.steps)) {
        targets.push(row.duration_ms);
      }
    }
    elapsed = elapsedSeconds(effectiveRun);
    throughput = elapsed ? completed / elapsed : 0;
    errorRate = completed ? effectiveRun.failed / completed : null;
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

export async function metrics(run, { results = null, samples = null, taskStateMod = null } = {}) {
  const taskState = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  return metricsSync(run, { results, samples, taskStateMod: taskState });
}

function summarySync(run, {
  results = null,
  resultStates = null,
  connection = null,
  samples = null,
  includeMetrics = true,
  taskState = null,
} = {}) {
  const runBody = (conn) => {
    const rows = results ?? conn.prepare('SELECT * FROM results WHERE run_id=? ORDER BY id').all(run.id).map((r) => ({ ...r }));
    const targets = rows.filter((r) => !r.prerequisite);
    const rvFn = taskState?.runValues ?? taskState?.run_values;
    const values = typeof rvFn === 'function'
      ? rvFn(run, { results: targets, resultStates, connection: conn })
      : { ...run, state: taskState?.run?.(run) ?? null };
    const manifest = executionInputs.load(run);
    const project = conn.prepare('SELECT name FROM projects WHERE id = ?').get(run.project_id);
    const pub = {
      ...runner.publicRunSync(values, { state: values.state, taskStateMod: taskState }),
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
      resolvedSamples = loadReport.projectSync(run, targets, manifest, { taskStateMod: taskState }).samples;
    }
    return {
      ...pub,
      metrics: metricsSync(values, { results: rows, samples: resolvedSamples, taskStateMod: taskState }),
    };
  };

  if (connection) return runBody(connection);
  return database.withConnection((conn) => {
    conn.exec('BEGIN');
    try {
      return runBody(conn);
    } finally {
      if (conn.isTransaction) conn.exec('COMMIT');
    }
  });
}

export async function summary(run, {
  results = null,
  resultStates = null,
  connection = null,
  samples = null,
  includeMetrics = true,
  taskStateMod = null,
} = {}) {
  const taskState = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  return summarySync(run, { results, resultStates, connection, samples, includeMetrics, taskState });
}

export async function get(runId, { taskStateMod = null, taskReportsMod = null } = {}) {
  const taskState = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  const taskReports = taskReportsMod ?? await import('./task-reports.mjs').catch(() => null);
  return database.withConnection((conn) => {
    conn.exec('BEGIN');
    try {
      const saved = conn.prepare("SELECT * FROM runs WHERE id = ? AND family = 'load'").get(runId);
      if (!saved) throw new Error('压测运行不存在');
      const run = { ...saved };
      const rows = conn.prepare('SELECT * FROM results WHERE run_id = ? ORDER BY id').all(runId).map((r) => ({ ...r }));
      for (const row of rows) {
        row.detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
        if (typeof taskState?.result === 'function') {
          row.state = taskState.result(row, null, { connection: conn, runRow: run });
        } else {
          row.state = { evidence: 'valid', outcome: row.status === 'Pass' ? 'pass' : 'fail' };
        }
      }
      const states = rows.filter((r) => !r.prerequisite).map((r) => r.state);
      const manifest = executionInputs.load(run);
      const report = loadReport.projectSync(run, rows, manifest, { taskStateMod: taskState });
      const drv = manifest.load?.driver;
      const samples = (drv === 'locust' || drv === 'node24') ? report.samples : null;
      const sum = summarySync(run, {
        results: rows,
        resultStates: states,
        connection: conn,
        samples,
        taskState: taskState,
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

export const execute_claimed = executeClaimed;
