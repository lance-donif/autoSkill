// Replay creation, result projection and execution report routes.
import * as candidatePublication from '../candidate-publication.mjs';
import * as dataRefs from '../data-refs.mjs';
import * as database from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as projects from '../projects.mjs';
import * as ir from '../replay/ir.mjs';
import { queueFlow } from '../flow.mjs';
import * as runner from '../runner.mjs';
import * as taskReports from '../task-reports.mjs';
import * as taskState from '../task-state.mjs';
import { FileResponse, HttpException } from './http.mjs';
import * as jobs from './jobs.mjs';
import * as metrics from './metrics.mjs';
import { _preflightCheck } from './project-settings.mjs';
import { resolve, extname, dirname } from 'node:path';
import { isFile } from '../files.mjs';

export function runView(run, { results = null, connection = null } = {}) {
  const valued = metrics.runValues(run, { results, connection });
  const pub = runner.publicRunSync(valued, { state: valued.state });
  pub.case_ids = typeof pub.case_ids === 'string' ? JSON.parse(pub.case_ids) : pub.case_ids;
  const query = 'SELECT name FROM projects WHERE id = ?';
  const project = connection
    ? connection.prepare(query).get(pub.project_id)
    : database.one(query, [pub.project_id]);
  pub.project_name = project ? project.name : pub.project_id;
  return pub;
}

export function resultView(row, { connection = null } = {}) {
  const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail || {});
  const state = taskState.result(row, detail, { connection });
  const attempts = detail.attempts;
  if (Array.isArray(attempts)) {
    const groupUi = row.kind === 'ui' && attempts.filter((item) => item && typeof item === 'object' && item.kind !== 'postcondition').length > 1;
    for (const attempt of attempts) {
      if (!attempt || typeof attempt !== 'object') continue;
      delete attempt.ui;
      if (!attempt.path) continue;
      const record = taskState.attemptRecord(attempt, { result: row });
      attempt.outcome = record !== null
        ? taskState.caseOutcome(record, record, { evidenceValid: state.evidence === 'valid' })
        : 'fail';
      delete attempt.request;
      delete attempt.response;
      delete attempt.duration_ms;
      if (record && attempt.kind !== 'postcondition') {
        if (groupUi) {
          const evidence = {};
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

function needsStepDefinition(detail) {
  const steps = detail.steps || [];
  return !steps.length || ((steps[steps.length - 1].status === 'failed' || steps[steps.length - 1].status === 'cancelled') && Boolean(steps[steps.length - 1].error));
}

function describeSteps(items) {
  return items.map((item) => ({ text: item.name || ir.describe(item), check: 'assertion' in item }));
}

function supplementUiSteps(run, results) {
  const candidates = [];
  for (const row of results) {
    if (row.kind !== 'ui') continue;
    const detail = row.detail;
    const observed = [detail];
    if (Array.isArray(detail.attempts)) {
      for (const item of detail.attempts) {
        if (item && typeof item === 'object' && item.ui?.steps?.length) {
          observed.push(item.ui);
        }
      }
    }
    for (const item of observed) {
      if (needsStepDefinition(item)) candidates.push([row, item]);
    }
  }
  if (!candidates.length || !run.input_manifest) return;
  let loadedCases;
  try {
    loadedCases = executionInputs.load(run).cases;
  } catch {
    return;
  }
  for (const [row, detail] of candidates) {
    const caseObj = loadedCases[row.case_id];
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
      detail.definition_steps = (start ? [{ text: `打开 ${start}` }] : []).concat(describeSteps([...actions, ...rules]));
    }
  }
}

export function reportView(run) {
  return taskReports.peek(`run_${run.id}`);
}

async function createRuns(body) {
  const engine = body.engine ?? 'playwright';
  const batchRequest = Boolean(body.items);
  const items = body.items || [{
    project_id: body.project_id,
    case_ids: body.case_ids,
    environment_id: body.environment_id,
    account_id: body.account_id,
    inputs: body.inputs,
  }];
  const batch = items.length > 1 ? database.newId('batch') : null;
  const created = [];
  const skipped = [];
  let firstError = null;
  for (const item of items) {
    try {
      if (body.mode || body.pool || body.parallel != null) {
        const runs = await queueFlow(item.project_id, item.case_ids, engine, {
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
      created.push(await runner.create(item.project_id, item.case_ids?.length ? item.case_ids : null, engine, {
        batchId: batch,
        headed: body.headed ?? null,
        environmentId: item.environment_id || null,
        accountId: item.account_id || null,
        inputs: item.inputs ?? null,
        strictVariables: true,
      }));
    } catch (error) {
      if (firstError === null) firstError = error;
      if (error instanceof executionInputs.MissingVariablesError) {
        skipped.push({
          project_id: item.project_id,
          reason: error.message,
          code: error.code,
          missing_variables: error.missing_variables,
          by_case: error.by_case,
        });
      } else {
        skipped.push({ project_id: item?.project_id, reason: error.message });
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

function rerunCaseIds(run, body) {
  const caseIds = typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : run.case_ids;
  if (Object.hasOwn(body, 'case_id')) {
    const caseId = body.case_id;
    if (run.family !== 'replay' || body.failed_only || !caseIds.includes(caseId)) {
      throw new Error('请指定本次回放中的一条目标用例，单条重跑不能与只重跑未通过同时使用');
    }
    return [caseId];
  }
  if (!body.failed_only) return caseIds;
  const rows = database.rows('SELECT * FROM results WHERE run_id = ? AND prerequisite = 0', [run.id]);
  const failed = rows.filter((row) => taskState.result(row).outcome === 'fail').map((row) => row.case_id);
  if (!failed.length) throw new Error('这次运行没有未通过的用例');
  return failed;
}

export function register(app) {
  app.post('/api/runs', async (request) => {
    const body = await request.json();
    return await createRuns(body);
  });

  app.get('/api/runs/{run_id}', ({ request }) => {
    const runId = request.path_params.run_id;
    return metrics.snapshot(new metrics.Scope(), (snap) => {
      const connection = snap.connection;
      const saved = connection.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
      if (!saved) throw new HttpException(404, '运行不存在');
      const run = { ...saved };
      const rows = connection.prepare('SELECT * FROM results WHERE run_id = ? ORDER BY id').all(runId).map((r) => ({ ...r }));
      const nonPrereqCount = rows.filter((r) => !r.prerequisite).length;
      const needsPlanned = run.family === 'replay' && Number(run.total || 0) > 0 && nonPrereqCount < Number(run.total || 0);
      const missing = needsPlanned
        ? connection.prepare(`${metrics.PLANNED_RESULTS} AND plan.id=? ORDER BY target.key`).all(runId).map((r) => ({ ...r }))
        : [];
      const results = rows.map((row) => resultView(row, { connection }));
      for (const row of missing) results.push(resultView(row, { connection }));
      supplementUiSteps(run, results);
      const view = runView(run, { results: rows, connection });
      const extra = run.trigger === 'workflow' && run.session_id ? { workflow_id: run.session_id } : {};
      return { ...view, results, test_report: reportView(run), ...extra };
    });
  });

  app.post('/api/runs/{run_id}/cancel', ({ request }) => {
    return runView(jobs.cancel(request.path_params.run_id));
  });

  app.post('/api/runs/{run_id}/rerun', async (request) => {
    const runId = request.path_params.run_id;
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('重新运行参数必须是对象');
    }
    const run = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    if (!run) throw new HttpException(404, '运行不存在');
    if (![null, undefined, 'replay', 'load'].includes(run.family)) {
      throw new Error('该运行类型已移除');
    }
    if (run.trigger === 'workflow') {
      throw new Error('这次运行属于原测试任务，请回到该任务或在 DSH 对话中继续诊断与验证；本次记录会保留');
    }
    const caseIds = rerunCaseIds(run, body);
    const publication = candidatePublication.receipt(runId);
    if (publication) {
      const candidate = candidatePublication.read(publication.candidate_id);
      const batch = candidate.batches.find((item) => item.id === publication.batch_id);
      const manifest = executionInputs.load(run);
      const queued = await candidatePublication.queue(publication.candidate_id, {
        caseIds,
        engine: body.engine || run.engine,
        inputs: manifest.inputs ?? null,
        apiOnly: Boolean(manifest.api_only),
        repetitions: batch.repetitions,
        headed: body.headed ?? null,
        sessionId: run.session_id,
        planPath: run.plan_path,
      });
      const first = queued.run_id ? database.one('SELECT total FROM runs WHERE id = ?', [queued.run_id]) : null;
      return { ...queued, id: queued.run_id, total: first ? first.total : 0, dropped: 0 };
    }
    const active = new Set(projects.cases(run.project_id).map((c) => c.id));
    const kept = caseIds.filter((c) => active.has(c));
    if (!kept.length) throw new Error('这些用例已被归档，无法重新运行');
    const manifest = run.input_manifest ? executionInputs.load(run) : {};
    const created = await runner.create(run.project_id, kept, body.engine || run.engine, {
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

  app.post('/api/candidates/{candidate_id}/rerun', async (request) => {
    const candidateId = request.path_params.candidate_id;
    const rawBody = await request.body();
    const body = rawBody.length && rawBody.toString('utf8').trim() ? await request.json() : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('重新运行参数必须是对象');
    }
    let candidate;
    try {
      candidate = candidatePublication.read(candidateId);
    } catch (error) {
      throw new HttpException(404, error.message);
    }
    const batches = Array.isArray(candidate.batches) ? candidate.batches : [];
    const lastBatch = batches.length ? batches[batches.length - 1] : null;
    const lastRunIds = Array.isArray(lastBatch?.run_ids) ? lastBatch.run_ids : [];
    const lastRun = lastRunIds.length ? database.one('SELECT * FROM runs WHERE id = ?', [lastRunIds[lastRunIds.length - 1]]) : null;
    const lastManifest = lastRun?.input_manifest ? executionInputs.load(lastRun) : {};
    const requested = Array.isArray(body.case_ids) && body.case_ids.length
      ? body.case_ids
      : (candidate.cases ?? []).map((c) => c.id);
    const queued = await candidatePublication.queue(candidateId, {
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
    const first = queued.run_id ? database.one('SELECT total FROM runs WHERE id = ?', [queued.run_id]) : null;
    return { ...queued, id: queued.run_id, total: first ? first.total : 0, dropped: 0 };
  });

  app.get('/api/runs/{run_id}/files/{name}', ({ request }) => {
    const folder = resolve(runner.evidenceDir(request.path_params.run_id));
    const file = resolve(folder, request.path_params.name);
    if (dirname(file) !== folder || extname(file) !== '.png' || !isFile(file)) {
      throw new HttpException(404, '文件不存在');
    }
    return new FileResponse(file, { media_type: 'image/png' });
  });
}

export const run_view = runView;
export const result_view = resultView;
export const report_view = reportView;
