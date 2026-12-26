// Project dispatched target samples and measured virtual-user activity for the load dashboard.
import { existsSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { join } from 'node:path';
import * as executionInputs from './execution-inputs.mts';
import { readJsonOrNull } from './files.mts';
import { fallbackCaseOutcome } from './load-outcome.mts';
import { localPath } from './paths.mts';

const ERRORS: Record<string, string> = {
  assertion_failed: '断言失败',
  timeout: '请求超时',
  cancelled: '执行已取消',
  environment: '执行环境错误',
  element_not_found: '未找到元素',
};

interface HttpRequestClient {
  request(method: unknown, url: unknown, prepared: PreparedRequest): Promise<unknown>;
}

interface TimingRecord {
  start_ms?: number;
  elapsed_ms?: number;
}

interface PreparedRequest {
  method?: unknown;
  url?: unknown;
  [key: string]: unknown;
}

interface ThreadEvent {
  time_ms: number;
  count: number;
}

interface StageEvent {
  index: number;
  concurrency: number;
  start_ms: number;
  end_ms: number | null;
}

interface TimelineData {
  threads: ThreadEvent[];
  stages: StageEvent[];
}

interface LoadSample {
  label: unknown;
  kind: unknown;
  start_ms: number | null;
  elapsed_ms: number;
  success: boolean;
  stage?: number;
  code?: number;
  error?: string;
}

interface AttemptRef {
  id: string;
  kind?: string;
  sha256?: string;
}

interface CaseOutcome {
  duration_ms?: number;
  target_started?: boolean;
  response?: { status?: unknown } | null;
  request?: unknown;
  setup_cases?: Array<{ duration_ms?: unknown }>;
  steps?: unknown[];
  assertions?: Array<{ passed?: boolean; name?: unknown }>;
  category?: string;
  load_sample?: { start_ms?: unknown; elapsed_ms?: unknown; stage?: unknown } | null;
  postcondition_source?: { attempts?: AttemptRef[] };
  [key: string]: unknown;
}

interface ReportCaseDef {
  id: unknown;
  kind: string;
  extensions?: { traffic?: string };
}

interface ReportRow {
  run_id?: string;
  case_id: string;
  prerequisite?: boolean;
  state?: { evidence?: string };
  detail?: string | { attempts?: AttemptRef[] };
}

interface ReportManifest {
  selected?: string[];
  load?: { mode?: unknown; driver?: string };
  cases?: Record<string, ReportCaseDef>;
}

interface LoadReport extends TimelineData {
  samples: LoadSample[];
  thread_events?: boolean;
  granularity_ms?: number;
}

type CaseOutcomeFn = (verdict: unknown, fallbackVerdict: unknown, opts: { evidenceValid: boolean }) => string;
type AttemptRecordFn = (ref: AttemptRef, opts: { result: ReportRow | null }) => CaseOutcome | null;

interface TaskStateModuleLike {
  caseOutcome?: CaseOutcomeFn;
  case_outcome?: CaseOutcomeFn;
  attemptRecord?: AttemptRecordFn;
  attempt_record?: AttemptRecordFn;
}

export async function timedSend(client: HttpRequestClient, timing: TimingRecord, prepared: PreparedRequest): Promise<unknown> {
  timing.start_ms = Date.now();
  const startNs = process.hrtime.bigint();
  try {
    return await client.request(prepared.method, prepared.url, prepared);
  } finally {
    timing.elapsed_ms = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  }
}

function timelineFile(runId: string): string {
  return join(localPath(), 'runs', runId, 'load-timeline.json');
}

function isNonnegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isTimeMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function timelineEvents(content: { threads?: unknown; stages?: unknown } | null | undefined): TimelineData {
  if (!Array.isArray(content?.threads) || !Array.isArray(content?.stages)) {
    return { threads: [], stages: [] };
  }
  const threads: ThreadEvent[] = content.threads
    .filter((item): item is ThreadEvent => Boolean(item) && typeof item === 'object' && isTimeMs((item as Record<string, unknown>).time_ms) && isNonnegativeInt((item as Record<string, unknown>).count))
    .map((item) => ({ time_ms: item.time_ms, count: item.count }));
  const stages: StageEvent[] = content.stages
    .filter((item): item is StageEvent => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Record<string, unknown>;
      return (
        isNonnegativeInt(rec.index) && rec.index > 0
        && isNonnegativeInt(rec.concurrency) && rec.concurrency > 0
        && isTimeMs(rec.start_ms)
        && Object.hasOwn(rec, 'end_ms')
        && (rec.end_ms === null || (isTimeMs(rec.end_ms) && rec.end_ms >= rec.start_ms))
      );
    })
    .map((item) => ({
      index: item.index,
      concurrency: item.concurrency,
      start_ms: item.start_ms,
      end_ms: item.end_ms,
    }));
  return { threads, stages };
}

export function writeTimeline(runId: string, { threads, stages }: { threads: unknown; stages: unknown }): void {
  const events = timelineEvents({ threads, stages });
  executionInputs.writeJson(timelineFile(runId), { run_id: runId, ...events });
}

function readTimeline(runId: string): TimelineData {
  const file = timelineFile(runId);
  if (!existsSync(file)) return { threads: [], stages: [] };
  try {
    const content = readJsonOrNull(file) as Record<string, unknown> | null;
    if (!content || typeof content !== 'object' || content.run_id !== runId) {
      return { threads: [], stages: [] };
    }
    return timelineEvents(content);
  } catch {
    return { threads: [], stages: [] };
  }
}

function legacyElapsed(kind: string, outcome: CaseOutcome): number | null {
  const elapsed = outcome.duration_ms;
  if (!isTimeMs(elapsed) || outcome.target_started === false) return null;
  if (kind === 'api') {
    return outcome.response || (outcome.request && outcome.target_started) ? elapsed : null;
  }
  const setup = outcome.setup_cases ?? [];
  if ((outcome.steps ?? []).length <= setup.length) return null;
  if (setup.some((item) => !item || typeof item !== 'object' || !isNonnegativeInt(item.duration_ms))) return null;
  const target = elapsed - setup.reduce((s, item) => s + Number(item.duration_ms ?? 0), 0);
  return target >= 0 ? target : null;
}

function sampleError(outcome: CaseOutcome | null | undefined, code: number | undefined): string {
  for (const check of outcome?.assertions ?? []) {
    if (check && typeof check === 'object' && check.passed === false) {
      const name = check.name;
      if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 200);
    }
  }
  if (typeof code === 'number' && Number.isInteger(code) && code >= 400) {
    return STATUS_CODES[code] ? `${code}/${STATUS_CODES[code]}` : `HTTP ${code}`;
  }
  return ERRORS[outcome?.category ?? ''] ?? '执行失败';
}

function fallbackAttemptRecord(ref: AttemptRef, { result = null }: { result?: ReportRow | null } = {}): CaseOutcome | null {
  try {
    const file = join(localPath(), 'runs', result?.run_id ?? '', 'attempts', `${ref.id}.json`);
    if (!existsSync(file)) return null;
    const receipt = readJsonOrNull(file) as Record<string, unknown> | null;
    if (!receipt || executionInputs.contentHash(receipt) !== ref.sha256) return null;
    if (result && (receipt.state !== 'completed' || receipt.id !== ref.id || receipt.run_id !== result.run_id || receipt.case_id !== result.case_id)) {
      return null;
    }
    return receipt.outcome && typeof receipt.outcome === 'object' ? (receipt.outcome as CaseOutcome) : null;
  } catch {
    return null;
  }
}

function postconditionVerdict(row: ReportRow, attempts: AttemptRef[], attemptRecordFn: AttemptRecordFn): [AttemptRef | null, CaseOutcome | null] {
  const last = attempts.at(-1);
  if (last && last.kind === 'postcondition') {
    const verdict = attemptRecordFn(last, { result: row });
    const requests = verdict?.postcondition_source?.attempts;
    const lastReq = requests?.at(-1);
    if (lastReq) return [lastReq, verdict];
  }
  return [null, null];
}

function buildSample(
  caseObj: ReportCaseDef,
  outcome: CaseOutcome,
  verdict: CaseOutcome | null,
  { legacy, caseOutcomeFn }: { legacy: boolean; caseOutcomeFn: CaseOutcomeFn },
): LoadSample | null {
  const timing = outcome.load_sample;
  let start: number | null;
  let elapsed: number | null;
  let stage: unknown = null;
  if (timing && typeof timing === 'object') {
    start = isTimeMs(timing.start_ms) ? timing.start_ms : null;
    elapsed = isTimeMs(timing.elapsed_ms) ? timing.elapsed_ms : null;
    stage = timing.stage;
    if (caseObj.kind !== 'api' || start === null || elapsed === null || outcome.target_started !== true) {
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
  const sample: LoadSample = { label: caseObj.id, kind: caseObj.kind, start_ms: start, elapsed_ms: elapsed, success };
  if (isNonnegativeInt(stage) && stage > 0) sample.stage = stage;
  const response = outcome.response ?? {};
  const code = caseObj.kind === 'api' && response && typeof response === 'object' ? response.status : null;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) {
    sample.code = code;
  }
  if (!success) sample.error = sampleError(verdict, sample.code);
  return sample;
}

export function projectSync(
  run: { id: string },
  rows: ReportRow[],
  manifest: ReportManifest,
  { taskStateMod = null }: { taskStateMod?: TaskStateModuleLike | null } = {},
): LoadReport {
  const caseOutcomeFn: CaseOutcomeFn = taskStateMod?.caseOutcome ?? taskStateMod?.case_outcome ?? (fallbackCaseOutcome as CaseOutcomeFn);
  const attemptRecordFn: AttemptRecordFn = taskStateMod?.attemptRecord ?? taskStateMod?.attempt_record ?? fallbackAttemptRecord;

  const samples: LoadSample[] = [];
  const seen = new Set<string>();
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
    const detail = (typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {})) as { attempts?: AttemptRef[] };
    const attempts = detail.attempts ?? [];
    const [checkedRequest, verdict] = postconditionVerdict(row, attempts, attemptRecordFn);
    for (const ref of attempts) {
      if (!ref.kind || !['case', 'captcha_retry', 'relogin_retry'].includes(ref.kind) || seen.has(ref.id)) continue;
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

  const report: LoadReport = { samples, ...readTimeline(run.id) };
  const driver = manifest.load?.driver;
  if (driver === 'locust' || driver === 'node24') {
    report.thread_events = true;
    const timed = samples.filter((s): s is LoadSample & { start_ms: number } => s.start_ms !== null);
    let first = 0;
    let last = 0;
    if (timed.length) {
      first = Infinity;
      last = -Infinity;
      for (const s of timed) {
        if (s.start_ms < first) first = s.start_ms;
        const end = s.start_ms + s.elapsed_ms;
        if (end > last) last = end;
      }
    }
    report.granularity_ms = last - first < 600_000 ? 1000 : 60_000;
  }
  return report;
}

export async function project(
  run: { id: string },
  rows: ReportRow[],
  manifest: ReportManifest,
  { taskStateMod = null }: { taskStateMod?: TaskStateModuleLike | null } = {},
): Promise<LoadReport> {
  const taskState = taskStateMod ?? (await import('./task-state.mts').catch(() => null) as TaskStateModuleLike | null);
  return projectSync(run, rows, manifest, { taskStateMod: taskState });
}

