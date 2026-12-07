// Project dispatched target samples and measured virtual-user activity for the load dashboard.
import { existsSync, readFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { join } from 'node:path';
import * as executionInputs from './execution-inputs.mjs';
import { localPath } from './paths.mjs';

const ERRORS = {
  assertion_failed: '断言失败',
  timeout: '请求超时',
  cancelled: '执行已取消',
  environment: '执行环境错误',
  element_not_found: '未找到元素',
};

export async function timedSend(client, timing, prepared) {
  timing.start_ms = Date.now();
  const startNs = process.hrtime.bigint();
  try {
    return await client.request(prepared.method, prepared.url, prepared);
  } finally {
    timing.elapsed_ms = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  }
}

function timelineFile(runId) {
  return join(localPath(), 'runs', runId, 'load-timeline.json');
}

function isNonnegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isTimeMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function timelineEvents(content) {
  if (!Array.isArray(content?.threads) || !Array.isArray(content?.stages)) {
    return { threads: [], stages: [] };
  }
  const threads = content.threads
    .filter((item) => item && typeof item === 'object' && isTimeMs(item.time_ms) && isNonnegativeInt(item.count))
    .map((item) => ({ time_ms: item.time_ms, count: item.count }));
  const stages = content.stages
    .filter((item) => (
      item
      && typeof item === 'object'
      && isNonnegativeInt(item.index) && item.index > 0
      && isNonnegativeInt(item.concurrency) && item.concurrency > 0
      && isTimeMs(item.start_ms)
      && Object.hasOwn(item, 'end_ms')
      && (item.end_ms === null || (isTimeMs(item.end_ms) && item.end_ms >= item.start_ms))
    ))
    .map((item) => ({
      index: item.index,
      concurrency: item.concurrency,
      start_ms: item.start_ms,
      end_ms: item.end_ms,
    }));
  return { threads, stages };
}

export function writeTimeline(runId, { threads, stages }) {
  const events = timelineEvents({ threads, stages });
  executionInputs.writeJson(timelineFile(runId), { run_id: runId, ...events });
}

function readTimeline(runId) {
  const file = timelineFile(runId);
  if (!existsSync(file)) return { threads: [], stages: [] };
  try {
    const content = JSON.parse(readFileSync(file, 'utf-8'));
    if (!content || typeof content !== 'object' || content.run_id !== runId) {
      return { threads: [], stages: [] };
    }
    return timelineEvents(content);
  } catch {
    return { threads: [], stages: [] };
  }
}

function legacyElapsed(kind, outcome) {
  const elapsed = outcome.duration_ms;
  if (!isTimeMs(elapsed) || outcome.target_started === false) return null;
  if (kind === 'api') {
    return outcome.response || (outcome.request && outcome.target_started) ? elapsed : null;
  }
  const setup = outcome.setup_cases ?? [];
  if ((outcome.steps ?? []).length <= setup.length) return null;
  if (setup.some((item) => !item || typeof item !== 'object' || !isNonnegativeInt(item.duration_ms))) return null;
  const target = elapsed - setup.reduce((s, item) => s + item.duration_ms, 0);
  return target >= 0 ? target : null;
}

function sampleError(outcome, code) {
  for (const check of outcome.assertions ?? []) {
    if (check && typeof check === 'object' && check.passed === false) {
      const name = check.name;
      if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 200);
    }
  }
  if (typeof code === 'number' && Number.isInteger(code) && code >= 400) {
    return STATUS_CODES[code] ? `${code}/${STATUS_CODES[code]}` : `HTTP ${code}`;
  }
  return ERRORS[outcome.category] ?? '执行失败';
}

function fallbackCaseOutcome(row, detail, { evidenceValid = true } = {}) {
  const status = String(row.status || '').toLowerCase();
  const assertions = [
    ...(Array.isArray(detail.assertions) ? detail.assertions : []),
    ...(Array.isArray(detail.performance_assertions) ? detail.performance_assertions : []),
  ];
  const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
  if (
    assertions.some((item) => item?.passed === false)
    || attempts.some((item) => item?.business_status === 'Fail' || item?.performance_status === 'Fail')
    || ['business_status', 'performance_status', 'quality_status'].some((k) => detail[k] === 'Fail')
  ) {
    return 'fail';
  }
  if (['notrun', 'not_run', 'queued', 'pending'].includes(status)) return 'not_run';
  if (['blocked', 'cancelled', 'canceled', 'skipped'].includes(status)) {
    return detail.target_started ? 'fail' : 'not_run';
  }
  if (status !== 'pass' || !evidenceValid || (detail.business_status !== 'Pass' && detail.execution_only_pass !== true)) {
    return 'fail';
  }
  return 'pass';
}

function fallbackAttemptRecord(ref, { result = null } = {}) {
  try {
    const file = join(localPath(), 'runs', result?.run_id ?? '', 'attempts', `${ref.id}.json`);
    if (!existsSync(file)) return null;
    const receipt = JSON.parse(readFileSync(file, 'utf-8'));
    if (executionInputs.contentHash(receipt) !== ref.sha256) return null;
    if (result && (receipt.state !== 'completed' || receipt.id !== ref.id || receipt.run_id !== result.run_id || receipt.case_id !== result.case_id)) {
      return null;
    }
    return receipt.outcome && typeof receipt.outcome === 'object' ? receipt.outcome : null;
  } catch {
    return null;
  }
}

function postconditionVerdict(row, attempts, attemptRecordFn) {
  if (attempts.length && attempts.at(-1).kind === 'postcondition') {
    const verdict = attemptRecordFn(attempts.at(-1), { result: row });
    const requests = verdict?.postcondition_source?.attempts;
    if (requests?.length) return [requests.at(-1), verdict];
  }
  return [null, null];
}

function buildSample(caseObj, outcome, verdict, { legacy, caseOutcomeFn }) {
  const timing = outcome.load_sample;
  let start;
  let elapsed;
  let stage = null;
  if (timing && typeof timing === 'object') {
    start = timing.start_ms;
    elapsed = timing.elapsed_ms;
    stage = timing.stage;
    if (caseObj.kind !== 'api' || !isTimeMs(start) || !isTimeMs(elapsed) || outcome.target_started !== true) {
      return null;
    }
  } else if (legacy) {
    start = null;
    elapsed = legacyElapsed(caseObj.kind, outcome);
    if (elapsed === null) return null;
  } else {
    return null;
  }

  const success = caseOutcomeFn(verdict, verdict, { evidenceValid: true }) === 'pass';
  const sample = { label: caseObj.id, kind: caseObj.kind, start_ms: start, elapsed_ms: elapsed, success };
  if (isNonnegativeInt(stage) && stage > 0) sample.stage = stage;
  const response = outcome.response ?? {};
  const code = caseObj.kind === 'api' && response && typeof response === 'object' ? response.status : null;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) {
    sample.code = code;
  }
  if (!success) sample.error = sampleError(verdict, sample.code);
  return sample;
}

export function projectSync(run, rows, manifest, { taskStateMod = null } = {}) {
  const caseOutcomeFn = taskStateMod?.caseOutcome ?? taskStateMod?.case_outcome ?? fallbackCaseOutcome;
  const attemptRecordFn = taskStateMod?.attemptRecord ?? taskStateMod?.attempt_record ?? fallbackAttemptRecord;

  const samples = [];
  const seen = new Set();
  const selected = new Set(manifest.selected ?? []);
  const legacy = !Object.hasOwn(manifest.load ?? {}, 'mode');

  for (const row of rows) {
    const caseObj = manifest.cases?.[row.case_id];
    if (
      row.prerequisite
      || !selected.has(row.case_id)
      || !caseObj
      || !['api', 'ui'].includes(caseObj.kind)
      || caseObj.extensions?.traffic === 'resource'
    ) {
      continue;
    }
    if (row.state?.evidence !== 'valid') continue;
    const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
    const attempts = detail.attempts ?? [];
    const [checkedRequest, verdict] = postconditionVerdict(row, attempts, attemptRecordFn);
    for (const ref of attempts) {
      if (!['case', 'captcha_retry', 'relogin_retry'].includes(ref.kind) || seen.has(ref.id)) continue;
      const outcome = attemptRecordFn(ref, { result: row });
      if (outcome !== null) {
        const targetVerdict = checkedRequest && JSON.stringify(ref) === JSON.stringify(checkedRequest)
          ? verdict
          : outcome;
        const sample = buildSample(caseObj, outcome, targetVerdict, { legacy, caseOutcomeFn });
        if (sample !== null) {
          samples.push(sample);
          seen.add(ref.id);
        }
      }
    }
  }

  const report = { samples, ...readTimeline(run.id) };
  const driver = manifest.load?.driver;
  if (driver === 'locust' || driver === 'node24') {
    report.thread_events = true;
    const starts = samples.filter((s) => s.start_ms !== null).map((s) => s.start_ms);
    const ends = samples.filter((s) => s.start_ms !== null).map((s) => s.start_ms + s.elapsed_ms);
    const first = starts.length ? Math.min(...starts) : 0;
    const last = ends.length ? Math.max(...ends) : first;
    report.granularity_ms = last - first < 600_000 ? 1000 : 60_000;
  }
  return report;
}

export async function project(run, rows, manifest, { taskStateMod = null } = {}) {
  const taskState = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  return projectSync(run, rows, manifest, { taskStateMod: taskState });
}

export const timed_send = timedSend;
export const write_timeline = writeTimeline;
