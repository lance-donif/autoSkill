// Replay creation, result projection and execution report routes.
import { textOrEmpty } from '../core/text.mts';
import * as candidatePublication from '../candidate-publication.mts';
import * as dataRefs from '../data-refs.mts';
import * as database from '../database.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import { queueFlow } from '../flow.mts';
import * as runner from '../runner.mts';
import * as taskReports from '../task-reports.mts';
import * as taskState from '../task-state.mts';
import { FileResponse, HttpException } from './http.mts';
import * as jobs from './jobs.mts';
import * as metrics from './metrics.mts';
import { _preflightCheck } from './project-settings.mts';
import { resolve, extname, dirname } from 'node:path';
import { isFile } from '../files.mts';

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteConnection {
  prepare(sql: string): SqliteStatement;
}

interface RunsRequest {
  path_params: Record<string, string>;
  query_params?: { get(name: string): string | null | undefined };
  json(): Promise<unknown>;
  body(): Promise<Buffer>;
}

interface RunsRouteApp {
  post(path: string, handler: (request: RunsRequest) => unknown): unknown;
  post(path: string, handler: (ctx: { request: RunsRequest }) => unknown): unknown;
  get(path: string, handler: (ctx: { request: RunsRequest }) => unknown): unknown;
}

interface RunRecord extends Record<string, unknown> {
  id: string;
  project_id?: string;
  family?: string | null;
  engine?: string;
  trigger?: string;
  session_id?: string;
  plan_path?: string;
  total?: number;
  case_ids?: string | string[];
  input_manifest?: unknown;
  environment_id?: string;
  environment_name?: string;
  account_id?: string;
  account_label?: string;
  batch_id?: string | null;
}

interface StepLike {
  status?: string;
  error?: unknown;
  name?: string;
  [key: string]: unknown;
}

interface DetailLike extends Record<string, unknown> {
  steps?: StepLike[];
  setup_cases?: unknown[];
  attempts?: unknown[];
  pending_steps?: unknown;
  definition_steps?: unknown;
}

interface ResultRow extends Record<string, unknown> {
  kind?: string;
  detail?: unknown;
  case_id?: string;
  case_content_hash?: string;
  prerequisite?: number;
  state?: { evidence?: string; outcome?: string; [key: string]: unknown };
}

interface CaseDef {
  id: string;
  extensions?: {
    automation?: {
      start_url?: string;
      actions?: StepLike[];
      assertions?: StepLike[];
    };
  };
}

interface RunInputItem {
  project_id: string;
  case_ids?: string[] | null;
  environment_id?: string | null;
  account_id?: string | null;
  inputs?: unknown;
  [key: string]: unknown;
}

const TypedHttpException = HttpException as unknown as new (statusCode: number, detail?: string | null) => Error;
const TypedFileResponse = FileResponse as unknown as new (
  filePath: string,
  options?: { status_code?: number; filename?: string | null; media_type?: string | null; headers?: Record<string, string> },
) => unknown;

export function runView(
  run: RunRecord,
  { results = null, connection = null }: { results?: ResultRow[] | null; connection?: SqliteConnection | null } = {},
) {
  const valued = (metrics.runValues as unknown as (r: RunRecord, opts: Record<string, unknown>) => Record<string, unknown>)(run, { results, connection });
  const pub = (runner.publicRunSync as unknown as (r: Record<string, unknown>, opts: Record<string, unknown>) => Record<string, unknown>)(valued, { state: valued.state });
  pub.case_ids = typeof pub.case_ids === 'string' ? JSON.parse(pub.case_ids) : pub.case_ids;
  const query = 'SELECT name FROM projects WHERE id = ?';
  const project = (connection
    ? connection.prepare(query).get(pub.project_id)
    : database.one(query, [pub.project_id] as never[])) as { name?: string } | undefined | null;
  pub.project_name = project ? project.name : pub.project_id;
  return pub;
}

export function resultView(
  row: ResultRow,
  { connection = null }: { connection?: SqliteConnection | null } = {},
) {
  const detail = (typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail || {})) as DetailLike;
  const state = (taskState.result as unknown as (r: ResultRow, d: DetailLike, opts: Record<string, unknown>) => { evidence?: string; outcome?: string; [key: string]: unknown })(row, detail, { connection });
  const attempts = detail.attempts;
  if (Array.isArray(attempts)) {
    const groupUi = row.kind === 'ui' && attempts.filter((item) => item && typeof item === 'object' && (item as Record<string, unknown>).kind !== 'postcondition').length > 1;
    for (const rawAttempt of attempts) {
      if (!rawAttempt || typeof rawAttempt !== 'object') continue;
      const attempt = rawAttempt as Record<string, unknown>;
      delete attempt.ui;
      if (!attempt.path) continue;
      const record = (taskState.attemptRecord as unknown as (a: Record<string, unknown>, opts: Record<string, unknown>) => Record<string, unknown> | null)(attempt, { result: row });
      attempt.outcome = record !== null
        ? taskState.caseOutcome(record, record, { evidenceValid: state.evidence === 'valid' })
        : 'fail';
      delete attempt.request;
      delete attempt.response;
      delete attempt.duration_ms;
      if (record && attempt.kind !== 'postcondition') {
        if (groupUi) {
          const evidence: Record<string, unknown> = {};
          for (const key of ['steps', 'assertions', 'screenshots', 'setup_cases']) {
            if (Array.isArray(record[key])) evidence[key] = record[key];
          }
          if (Object.keys(evidence).length) attempt.ui = evidence;
        }
        for (const field of ['request', 'response']) {
          if (record[field] && typeof record[field] === 'object') attempt[field] = record[field];
        }
        if ((Object.hasOwn(attempt, 'request') || Object.hasOwn(attempt, 'response')) && record.duration_ms !== null && record.duration_ms !== undefined) {
          attempt.duration_ms = record.duration_ms;
        }
      }
      try {
        attempt.path = String(dataRefs.resolve(attempt.path));
      } catch {
        // Keep unmapped path as-is.
      }
    }
  }
  return { ...row, detail, state };
}

function needsStepDefinition(detail: DetailLike): boolean {
  const steps = detail.steps || [];
  const last = steps[steps.length - 1];
  return !steps.length || Boolean(last && (last.status === 'failed' || last.status === 'cancelled') && last.error);
}

function describeSteps(items: StepLike[]): Array<{ text: string; check: boolean }> {
  return items.map((item) => ({ text: item.name || String(ir.describe(item)), check: 'assertion' in item }));
}

function supplementUiSteps(run: RunRecord, results: ResultRow[]): void {
  const candidates: Array<[ResultRow, DetailLike]> = [];
  for (const row of results) {
    if (row.kind !== 'ui') continue;
    const detail = (row.detail && typeof row.detail === 'object' ? row.detail : {}) as DetailLike;
    const observed: DetailLike[] = [detail];
    if (Array.isArray(detail.attempts)) {
      for (const rawItem of detail.attempts) {
        const item = rawItem && typeof rawItem === 'object' ? (rawItem as { ui?: DetailLike }) : null;
        if (item?.ui?.steps?.length) {
          observed.push(item.ui);
        }
      }
    }
    for (const item of observed) {
      if (needsStepDefinition(item)) candidates.push([row, item]);
    }
  }
  if (!candidates.length || !run.input_manifest) return;
  let loadedCases: Record<string, CaseDef>;
  try {
    loadedCases = (executionInputs.load(run as unknown as Parameters<typeof executionInputs.load>[0]) as { cases: Record<string, CaseDef> }).cases;
  } catch {
    return;
  }
  for (const [row, detail] of candidates) {
    const caseObj = row.case_id ? loadedCases[row.case_id] : undefined;
    if (!caseObj || row.case_content_hash !== executionInputs.contentHash(caseObj)) continue;
    const definition = caseObj.extensions?.automation || {};
    const steps = detail.steps || [];
    const actions = definition.actions || [];
    const rules = definition.assertions || [];
    if (steps.length) {
      if (row.state?.evidence !== 'valid') continue;
      const attempted = steps.length - (detail.setup_cases || []).length - 1;
      if (attempted < 0) continue;
      detail.pending_steps = describeSteps([...actions.slice(attempted), ...rules]);
    } else {
      const start = definition.start_url;
      detail.definition_steps = (start ? [{ text: `打开 ${start}`, check: false }] : []).concat(describeSteps([...actions, ...rules]));
    }
  }
}

export function reportView(run: RunRecord) {
  return taskReports.peek(`run_${run.id}`);
}

async function createRuns(rawBody: unknown) {
  const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;
  const engine = body.engine ?? 'playwright';
  const batchRequest = Boolean(body.items);
  const items: RunInputItem[] = Array.isArray(body.items)
    ? (body.items as RunInputItem[])
    : [{
      project_id: textOrEmpty(body.project_id),
      case_ids: body.case_ids as string[] | null | undefined,
      environment_id: body.environment_id as string | null | undefined,
      account_id: body.account_id as string | null | undefined,
      inputs: body.inputs,
    }];
  const batch = items.length > 1 ? database.newId('batch') : null;
  const created: RunRecord[] = [];
  const skipped: Array<Record<string, unknown>> = [];
  let firstError: unknown = null;
  for (const item of items) {
    try {
      if (body.mode || body.pool || body.parallel != null) {
        const runs = await (queueFlow as unknown as (...args: unknown[]) => Promise<RunRecord[]>)(item.project_id, item.case_ids, engine, {
          mode: body.mode, pool: body.pool, parallel: body.parallel, headed: body.headed,
          environmentId: item.environment_id, accountId: item.account_id, inputs: item.inputs, batchId: batch,
        });
        created.push(...runs);
        continue;
      }
      if (batchRequest) {
        const check = _preflightCheck(item.project_id, item);
        if (!check.ok) {
          skipped.push({
            project_id: item.project_id,
            reason: check.message,
            missing_variables: check.missing_variables,
            by_case: check.by_case,
          });
          continue;
        }
      }
      created.push(await (runner.create as unknown as (...args: unknown[]) => Promise<RunRecord>)(item.project_id, item.case_ids?.length ? item.case_ids : null, engine, {
        batchId: batch,
        headed: body.headed ?? null,
        environmentId: item.environment_id || null,
        accountId: item.account_id || null,
        inputs: item.inputs ?? null,
        strictVariables: true,
      }));
    } catch (error: unknown) {
      if (firstError === null) firstError = error;
      if (error instanceof executionInputs.MissingVariablesError) {
        const mvErr = error as Error & { code?: string; missing_variables?: unknown; by_case?: unknown };
        skipped.push({
          project_id: item.project_id,
          reason: mvErr.message,
          code: mvErr.code,
          missing_variables: mvErr.missing_variables,
          by_case: mvErr.by_case,
        });
      } else {
        skipped.push({ project_id: item?.project_id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  if (!created.length && !(batchRequest && skipped.length)) {
    if (firstError !== null) throw firstError;
    throw new Error('没有可运行的用例');
  }
  return {
    batch_id: batch ?? created[0]?.batch_id ?? null,
    runs: created.map((r) => ({
      id: r.id,
      batch_id: r.batch_id,
      project_id: r.project_id,
      total: r.total,
      environment_id: r.environment_id || '',
      environment_name: r.environment_name || '',
      account_id: r.account_id || '',
      account_label: r.account_label || '',
    })),
    skipped,
  };
}

function rerunCaseIds(run: RunRecord, body: Record<string, unknown>): string[] {
  const caseIds = (typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : run.case_ids) as string[];
  if (Object.hasOwn(body, 'case_id')) {
    const caseId = body.case_id as string;
    if (run.family !== 'replay' || body.failed_only || !caseIds.includes(caseId)) {
      throw new Error('请指定本次回放中的一条目标用例，单条重跑不能与只重跑未通过同时使用');
    }
    return [caseId];
  }
  if (!body.failed_only) return caseIds;
  const rows = database.rows('SELECT * FROM results WHERE run_id = ? AND prerequisite = 0', [run.id] as never[]) as ResultRow[];
  const failed = rows.filter((row) => (taskState.result(row) as { outcome?: string }).outcome === 'fail').map((row) => String(row.case_id ?? ''));
  if (!failed.length) throw new Error('这次运行没有未通过的用例');
  return failed;
}

const RUN_READ_PASSED_CAP = 20;
const RUN_READ_FAILED_CAP = 10;
const RUN_READ_TEXT_MAX = 180;

function isTruthyQueryFlag(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function isPassedResult(item: Record<string, unknown>): boolean {
  const outcome = typeof item.outcome === 'string' ? item.outcome.trim().toLowerCase() : '';
  const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  return outcome === 'pass' || status === 'pass' || status === 'passed';
}

function compactRunString(value: unknown, maxLen: number = RUN_READ_TEXT_MAX): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
}

function compactFailedRunItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    case_id: item.case_id ?? item.id ?? null,
    status: item.status ?? null,
    outcome: item.outcome ?? null,
  };
  const title = item.title ?? item.case_title;
  if (title !== undefined && title !== null && title !== '') out.title = compactRunString(title, 80);
  const reason = item.reason ?? item.failure_reason ?? item.error ?? item.message;
  if (reason !== undefined && reason !== null && reason !== '') out.reason = compactRunString(reason, RUN_READ_TEXT_MAX);
  const failedStep = item.failed_step ?? item.step_index ?? item.step;
  if (failedStep !== undefined && failedStep !== null && failedStep !== '') {
    out.failed_step = typeof failedStep === 'string' ? compactRunString(failedStep, 80) : failedStep;
  }
  const route = item.route ?? item.url;
  if (route !== undefined && route !== null && route !== '') out.route = compactRunString(route, 120);
  if (item.duration_ms !== undefined && item.duration_ms !== null) out.duration_ms = item.duration_ms;
  const screenshot = item.screenshot ?? item.evidence_path;
  if (typeof screenshot === 'string' && screenshot.trim()) out.screenshot = compactRunString(screenshot, 120);
  return out;
}

function compactTestReport(report: unknown): Record<string, unknown> | null {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  const rec = report as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['id', 'report_id', 'status', 'passed', 'failed', 'blocked', 'total', 'summary']) {
    const val = rec[key];
    if (val !== undefined && val !== null && val !== '') {
      out[key] = typeof val === 'string' ? compactRunString(val, RUN_READ_TEXT_MAX) : val;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function projectRunReadCompact(
  payload: Record<string, unknown>,
  { passedCap = RUN_READ_PASSED_CAP, failedCap = RUN_READ_FAILED_CAP }: { passedCap?: number; failedCap?: number } = {},
): Record<string, unknown> {
  const { results: rawResults, test_report: rawTestReport, ...rest } = payload;
  const list = Array.isArray(rawResults) ? rawResults : [];
  const failedOrBlocked: Record<string, unknown>[] = [];
  const passedIds: string[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    if (isPassedResult(item)) {
      const cid = item.case_id ?? item.id;
      if (cid !== undefined && cid !== null && String(cid).trim()) {
        passedIds.push(String(cid));
      }
    } else {
      failedOrBlocked.push(compactFailedRunItem(item));
    }
  }
  const passedTotal = passedIds.length;
  const passedTruncated = passedTotal > passedCap;
  const failedTotal = failedOrBlocked.length;
  const failedTruncated = failedTotal > failedCap;
  const compactReport = compactTestReport(rawTestReport);
  return {
    ...rest,
    ...(compactReport ? { test_report: compactReport } : {}),
    compact: true,
    results_total: list.length,
    failed_or_blocked_count: failedTotal,
    ...(failedTruncated ? { failed_or_blocked_truncated: true } : {}),
    failed_or_blocked: failedTruncated ? failedOrBlocked.slice(0, failedCap) : failedOrBlocked,
    passed_total: passedTotal,
    passed_truncated: passedTruncated,
    passed_cases: passedTruncated ? passedIds.slice(0, passedCap) : passedIds,
  };
}

export function register(app: RunsRouteApp): void {
  app.post('/api/runs', async (request: RunsRequest) => {
    const body = await request.json();
    return await createRuns(body);
  });

  app.get('/api/runs/{run_id}', ({ request }: { request: RunsRequest }) => {
    const runId = request.path_params.run_id ?? '';
    const wantCompact =
      isTruthyQueryFlag(request.query_params?.get('compact'))
      || isTruthyQueryFlag(request.query_params?.get('brief'));
    const wantFull =
      isTruthyQueryFlag(request.query_params?.get('full'))
      || isTruthyQueryFlag(request.query_params?.get('include_passed'));
    return metrics.snapshot(new metrics.Scope(), (rawSnap: unknown) => {
      const snap = rawSnap as { connection: SqliteConnection };
      const connection = snap.connection;
      const saved = connection.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRecord | undefined;
      if (!saved) throw new TypedHttpException(404, '运行不存在');
      const run: RunRecord = { ...saved };
      const rows = (connection.prepare('SELECT * FROM results WHERE run_id = ? ORDER BY id').all(runId) as ResultRow[]).map((r) => ({ ...r }));
      const nonPrereqCount = rows.filter((r) => !r.prerequisite).length;
      const needsPlanned = run.family === 'replay' && Number(run.total || 0) > 0 && nonPrereqCount < Number(run.total || 0);
      const missing = needsPlanned
        ? (connection.prepare(`${metrics.PLANNED_RESULTS} AND plan.id=? ORDER BY target.key`).all(runId) as ResultRow[]).map((r) => ({ ...r }))
        : [];
      const results = rows.map((row) => resultView(row, { connection }));
      for (const row of missing) {
        results.push(resultView(row, { connection }));
      }
      supplementUiSteps(run, results);
      const view = runView(run, { results: rows, connection });
      const extra = run.trigger === 'workflow' && run.session_id ? { workflow_id: run.session_id } : {};
      const fullPayload: Record<string, unknown> = { ...view, results, test_report: reportView(run), ...extra };
      return wantCompact && !wantFull ? projectRunReadCompact(fullPayload) : fullPayload;
    });
  });

  app.post('/api/runs/{run_id}/cancel', ({ request }: { request: RunsRequest }) => {
    return runView(jobs.cancel(request.path_params.run_id ?? '') as RunRecord);
  });

  app.post('/api/runs/{run_id}/rerun', async (request: RunsRequest) => {
    const runId = request.path_params.run_id ?? '';
    const rawBody = await request.json();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new Error('重新运行参数必须是对象');
    }
    const body = rawBody as Record<string, unknown>;
    const run = database.one('SELECT * FROM runs WHERE id = ?', [runId] as never[]) as RunRecord | null | undefined;
    if (!run) throw new TypedHttpException(404, '运行不存在');
    if (run.family !== null && run.family !== undefined && run.family !== 'replay' && run.family !== 'load') {
      throw new Error('该运行类型已移除');
    }
    if (run.trigger === 'workflow') {
      throw new Error('这次运行属于原测试任务，请回到该任务或在 DSH 对话中继续诊断与验证；本次记录会保留');
    }
    const caseIds = rerunCaseIds(run, body);
    const publication = candidatePublication.receipt(runId) as { candidate_id: string; batch_id: string } | null;
    if (publication) {
      const candidate = candidatePublication.read(publication.candidate_id) as { batches: Array<{ id: string; repetitions: number }> };
      const batch = candidate.batches.find((item) => item.id === publication.batch_id);
      const manifest = executionInputs.load(run as unknown as Parameters<typeof executionInputs.load>[0]) as Record<string, unknown>;
      const queued = await (candidatePublication.queue as unknown as (id: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>)(publication.candidate_id, {
        caseIds,
        engine: body.engine || run.engine,
        inputs: manifest.inputs ?? null,
        apiOnly: Boolean(manifest.api_only),
        repetitions: batch?.repetitions ?? 1,
        headed: body.headed ?? null,
        sessionId: run.session_id,
        planPath: run.plan_path,
      });
      const first = queued.run_id ? (database.one('SELECT total FROM runs WHERE id = ?', [queued.run_id] as never[]) as { total?: number } | null | undefined) : null;
      return { ...queued, id: queued.run_id, total: first ? first.total : 0, dropped: 0 };
    }
    const active = new Set((projects.cases(String(run.project_id ?? '')) as Array<{ id: string }>).map((c) => c.id));
    const kept = caseIds.filter((c) => active.has(c));
    if (!kept.length) throw new Error('这些用例已被归档，无法重新运行');
    const manifest = (run.input_manifest ? executionInputs.load(run as unknown as Parameters<typeof executionInputs.load>[0]) : {}) as Record<string, unknown>;
    const created = await (runner.create as unknown as (...args: unknown[]) => Promise<{ id: string; total: number }>)(run.project_id, kept, body.engine || run.engine, {
      headed: body.headed ?? null,
      sessionId: run.session_id,
      planPath: run.plan_path,
      inputs: manifest.inputs ?? null,
      apiOnly: Boolean(manifest.api_only),
      uiOnly: Boolean(manifest.ui_only),
      mixed: Boolean(manifest.mixed),
      environmentId: run.environment_id || null,
      accountId: run.account_id || null,
    });
    return { id: created.id, total: created.total, dropped: caseIds.length - kept.length };
  });

  app.post('/api/candidates/{candidate_id}/rerun', async (request: RunsRequest) => {
    const candidateId = request.path_params.candidate_id ?? '';
    const rawBytes = await request.body();
    const rawBody: unknown = rawBytes.length && rawBytes.toString('utf8').trim() ? await request.json() : {};
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new Error('重新运行参数必须是对象');
    }
    const body = rawBody as Record<string, unknown>;
    let candidate: { batches?: Array<{ run_ids?: string[]; repetitions?: number }>; cases?: Array<{ id: string }> };
    try {
      candidate = candidatePublication.read(candidateId) as { batches?: Array<{ run_ids?: string[]; repetitions?: number }>; cases?: Array<{ id: string }> };
    } catch (error: unknown) {
      throw new TypedHttpException(404, error instanceof Error ? error.message : String(error));
    }
    const batches = Array.isArray(candidate.batches) ? candidate.batches : [];
    const lastBatch = batches.length ? batches[batches.length - 1] : null;
    const lastRunIds = Array.isArray(lastBatch?.run_ids) ? lastBatch.run_ids : [];
    const lastRun = lastRunIds.length
      ? (database.one('SELECT * FROM runs WHERE id = ?', [lastRunIds[lastRunIds.length - 1]] as never[]) as RunRecord | null | undefined)
      : null;
    const lastManifest = (lastRun?.input_manifest ? executionInputs.load(lastRun as unknown as Parameters<typeof executionInputs.load>[0]) : {}) as Record<string, unknown>;
    const requested = Array.isArray(body.case_ids) && body.case_ids.length
      ? body.case_ids
      : (candidate.cases ?? []).map((c) => c.id);
    const queued = await (candidatePublication.queue as unknown as (id: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>)(candidateId, {
      caseIds: requested,
      engine: body.engine || lastRun?.engine || 'playwright',
      inputs: lastManifest.inputs ?? null,
      apiOnly: Boolean(lastManifest.api_only),
      repetitions: lastBatch?.repetitions ?? 1,
      headed: body.headed ?? null,
      sessionId: lastRun?.session_id ?? null,
      planPath: lastRun?.plan_path ?? null,
      start: true,
    });
    const first = queued.run_id ? (database.one('SELECT total FROM runs WHERE id = ?', [queued.run_id] as never[]) as { total?: number } | null | undefined) : null;
    return { ...queued, id: queued.run_id, total: first ? first.total : 0, dropped: 0 };
  });

  app.get('/api/runs/{run_id}/files/{name}', ({ request }: { request: RunsRequest }) => {
    const folder = resolve(runner.evidenceDir(request.path_params.run_id ?? ''));
    const file = resolve(folder, request.path_params.name ?? '');
    if (dirname(file) !== folder || extname(file) !== '.png' || !isFile(file)) {
      throw new TypedHttpException(404, '文件不存在');
    }
    return new TypedFileResponse(file, { media_type: 'image/png' });
  });
}
