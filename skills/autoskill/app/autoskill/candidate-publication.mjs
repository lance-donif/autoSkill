// Keep generated definitions private until their own complete execution evidence qualifies them.
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolve as resolveDataRef } from './data-refs.mjs';
import { FINISHED, now, one, rows as queryRows } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isFile, isRecord, stableJson } from './files.mjs';
import { withProjectLock } from './locking.mjs';
import { localPath, withWorkspace, workspace } from './paths.mjs';
import * as projects from './projects.mjs';
import { elapsedMs, info as logInfo } from './runtime-log.mjs';
import { hasBusinessActions, hasValidAssertions } from './testing/index.mjs';

const completionBackoff = new Map();
const rootFolder = (rootDir = workspace()) => join(localPath(rootDir), 'case-candidates');

function candidateFile(candidateId, rootDir = workspace()) {
  if (typeof candidateId !== 'string' || !/^candidate-[a-f0-9]{32}$/.test(candidateId)) throw new Error('候选任务标识无效');
  return join(rootFolder(rootDir), candidateId, 'candidate.json');
}

function listCandidateTasks(rootDir = workspace()) {
  const root = rootFolder(rootDir);
  if (!existsSync(root)) return [];
  const tasks = [];
  for (const dir of readdirSync(root)) {
    if (!dir.startsWith('candidate-')) continue;
    const file = join(root, dir, 'candidate.json');
    if (!isFile(file)) continue;
    try { tasks.push(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* Skip unreadable candidate snapshots. */ }
  }
  return tasks;
}

export function identity(projectId, source) {
  return `candidate-${executionInputs.contentHash({ project_id: projectId, source }).slice(0, 32)}`;
}

export function read(candidateId, rootDir = workspace()) {
  const file = candidateFile(candidateId, rootDir);
  if (!isFile(file)) throw new Error('找不到候选任务；请使用 record stop 或工作流返回的 candidate_id');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function nextCaseId(projectId, kind, rootDir = workspace()) {
  const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
  let number = Number.parseInt(projects.nextCaseId(projectId, kind, rootDir).slice(prefix.length), 10);
  for (const data of listCandidateTasks(rootDir)) {
    if (data.project_id !== projectId) continue;
    for (const c of data.cases ?? []) {
      const suffix = c.id?.startsWith(prefix) ? c.id.slice(prefix.length) : '';
      if (/^\d+$/.test(suffix)) number = Math.max(number, Number.parseInt(suffix, 10) + 1);
    }
  }
  return `${prefix}${String(number).padStart(3, '0')}`;
}

export function unresolvedCredentials(rootDir = workspace()) {
  const names = new Set();
  for (const task of listCandidateTasks(rootDir)) {
    for (const c of task.cases ?? []) {
      for (const name of c.extensions?.execution?.unresolved_recorded_credentials ?? []) names.add(name);
    }
  }
  return names;
}

export function stage(projectId, cases, auth, source, { candidateId = null, candidate_id = null, root = workspace() } = {}) {
  const taskId = (candidateId ?? candidate_id) || identity(projectId, source);
  return withProjectLock(projectId, () => {
    const file = candidateFile(taskId, root);
    if (isFile(file)) {
      const existing = read(taskId, root);
      if (stableJson(existing.cases) !== stableJson(cases) || stableJson(existing.auth) !== stableJson(auth)) {
        throw new Error('候选任务已有不同内容；修改候选需要新的任务版本');
      }
      return existing;
    }
    const current = Object.fromEntries(projects.cases(projectId, { activeOnly: false, root }).map((c) => [c.id, c]));
    const stagedMap = Object.fromEntries(
      listPendingStaged(projectId, root).flatMap((t) => (t.cases || []).map((c) => [c.id, c])),
    );
    const catalog = { ...current, ...stagedMap, ...Object.fromEntries(cases.map((c) => [c.id, c])) };
    const expectedHashes = Object.fromEntries(
      executionInputs.buildPlan(cases.map((c) => c.id), catalog)
        .map(([cid]) => [cid, Object.hasOwn(current, cid) ? executionInputs.contentHash(current[cid]) : null]),
    );
    const task = {
      schema_version: 1, id: taskId, project_id: projectId, created_at: now(),
      cases: structuredClone(cases), auth: structuredClone(auth), original_auth: projects.auth(projectId, root),
      source: structuredClone(source), batches: [], expected_hashes: expectedHashes,
    };
    executionInputs.writeJson(file, task);
    logInfo('task', 'candidate.stage', { project_id: projectId, meta: { candidate_id: taskId, cases: cases.length } });
    return task;
  }, root);
}

function attemptFailed(detail, root = workspace()) {
  for (const ref of detail.attempts ?? []) {
    const outcome = JSON.parse(readFileSync(resolveDataRef(ref.path, root), 'utf8')).outcome;
    if (outcome.business_status === 'Fail' || outcome.performance_status === 'Fail') return true;
  }
  return false;
}

function fallbackCaseOutcome(row, detail, evidenceValid) {
  if (!evidenceValid) return 'unverified';
  if (row.status === 'Pass' && detail.business_status === 'Pass') return 'pass';
  if (row.status === 'Fail' || detail.business_status === 'Fail') return 'fail';
  return String(row.status || 'unverified').toLowerCase();
}

function rowQualification(c, run, row, { coldApi, taskStateMod = null, root = workspace() }) {
  const detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
  if (row.status === 'Fail' || detail.business_status === 'Fail' || detail.performance_status === 'Fail') {
    return [false, row.reason || '失败用例禁止发布到用例库', ''];
  }
  if (!hasBusinessActions(c)) {
    return [false, '用例缺少可执行业务步骤，不能发布', ''];
  }
  if (!hasValidAssertions(c)) {
    return [false, '用例缺少有效业务断言，不能发布', ''];
  }
  const evidenceValid = executionInputs.resultEvidence(run, row, c, { root });
  if (!evidenceValid) return [false, '实际执行证据缺失或与候选版本不一致', ''];
  const outcome = taskStateMod?.caseOutcome ? taskStateMod.caseOutcome(row, detail, { evidenceValid }) : fallbackCaseOutcome(row, detail, evidenceValid);
  if (outcome !== 'pass') return [false, row.reason || '用例没有通过', ''];
  if (c.kind === 'ui' && c.extensions?.verification === 'unverified') {
    return [false, '录制缺少业务断言，不能发布', ''];
  }
  if (c.extensions?.design_binding?.verified === false) {
    return [false, '候选设计绑定未通过验证，不能发布', ''];
  }
  if (c.extensions?.oracle?.source === 'observation' || c.extensions?.functional_design?.state === 'unmapped') {
    return [false, '候选缺少已关联的独立业务预期', ''];
  }
  if (attemptFailed(detail, root)) return [false, '本批已有业务或性能失败，后续重试不能覆盖原失败', ''];
  const manifest = executionInputs.load(run, { root });
  if (coldApi && c.kind === 'api' && !manifest.api_only) {
    return [false, '尚无独立 HTTP 冷启动证据；请对这些接口候选执行 --api-only', ''];
  }
  return [true, '', manifest.scope_hashes[c.id]];
}

function caseQualification(c, runs, repetitions, recordingObservations, coldApi, { taskStateMod = null, root = workspace() }) {
  if (!hasBusinessActions(c)) {
    return '用例缺少可执行业务步骤，不能发布';
  }
  if (!hasValidAssertions(c)) {
    return '用例缺少有效业务断言，不能发布';
  }
  if (recordingObservations && c.extensions?.recording_result?.status === 'Fail') {
    return '本批录制已观察到业务失败，后续通过不能覆盖原失败';
  }
  let passed = 0;
  const scopes = new Set();
  for (const run of runs) {
    const manifest = executionInputs.load(run, { root });
    const executed = new Set(executionInputs.buildPlan(manifest.selected, manifest.cases).map(([id]) => id));
    const rows = queryRows('SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id', [run.id, c.id], root);
    if (!executed.has(c.id) && !rows.length) continue;
    if (!FINISHED.includes(run.status)) return '等待本批全部执行完成';
    if (run.status === 'Cancelled') return '本批执行已取消，保留已执行结果但不发布候选';
    if (!rows.length) {
      const detail = String(run.reason || '').trim();
      return detail
        ? `本批冷启运行被阻塞（${detail}），未产出该用例的执行结果`
        : '本批缺少这条用例的实际执行结果';
    }
    if (coldApi && c.kind === 'api' && !manifest.api_only) {
      for (const row of rows) {
        const detail = JSON.parse(row.detail);
        if (detail.business_status === 'Fail' || detail.performance_status === 'Fail' || attemptFailed(detail, root)) {
          return row.reason || '本批已有失败结果，不能被后续冷启动通过覆盖';
        }
      }
      continue;
    }
    for (const row of rows) {
      const [ok, reason, scope] = rowQualification(c, run, row, { coldApi, taskStateMod, root });
      if (!ok) return reason;
      passed += 1;
      scopes.add(scope);
    }
  }
  if (passed < repetitions) {
    return !passed && coldApi && c.kind === 'api'
      ? '尚无独立 HTTP 冷启动通过证据；请对这些接口候选执行 --api-only'
      : `需要 ${repetitions} 次通过的实际执行证据，目前只有 ${passed} 次`;
  }
  return scopes.size !== 1 ? '本批执行输入范围变化，不能合并为同一次验证' : '';
}

function dependencyClosure(casesMap, chosen, eligible, rejected) {
  const remaining = new Set(chosen);
  while (true) {
    const blocked = {};
    for (const id of remaining) {
      const deps = [...projects.dependsOn(casesMap[id]), ...(casesMap[id].extensions?.postconditions ?? [])];
      const bad = deps.find((d) => !eligible.has(d)) ?? null;
      if (bad) blocked[id] = bad;
    }
    const removed = Object.keys(blocked);
    if (!removed.length) return remaining;
    for (const id of removed) {
      const dep = blocked[id];
      const relation = projects.dependsOn(casesMap[id]).includes(dep) ? '前置用例' : '后置验证';
      rejected[id] = `${relation} ${dep} 未满足本批通过条件：${rejected[dep] ?? '依赖未完整验证'}`;
      remaining.delete(id);
      eligible.delete(id);
    }
  }
}

export function publish(projectId, candidates, runIds, {
  repetitions = 1, expectedHashes, recordingObservations = true, coldApi = true,
  orderedCandidates = null, taskStateMod = null, root = workspace(),
} = {}) {
  return withProjectLock(projectId, () => {
    const runs = [...new Set(runIds)].map((rid) => one('SELECT * FROM runs WHERE id = ?', [rid], root));
    if (runs.some((r) => !r)) {
      return { published_ids: [], unpublished: Object.fromEntries(candidates.map((c) => [c.id, '本批执行记录缺失'])) };
    }
    const current = Object.fromEntries(projects.cases(projectId, { activeOnly: false, root }).map((c) => [c.id, c]));
    const definitions = { ...current, ...Object.fromEntries(candidates.map((c) => [c.id, c])) };
    const candidateIds = new Set(candidates.map((c) => c.id));
    const required = new Set(executionInputs.buildPlan([...candidateIds].sort(), definitions).map(([id]) => id));
    const reasons = {};
    for (const id of required) {
      const c = definitions[id];
      try {
        const reason = caseQualification(c, runs, repetitions, recordingObservations && candidateIds.has(id), coldApi, { taskStateMod, root });
        if (reason) reasons[c.id] = reason;
      } catch { reasons[c.id] = '本批冻结输入或执行证据不可用'; }
    }
    const eligible = new Set([...required].filter((id) => !Object.hasOwn(reasons, id)));
    let chosen = dependencyClosure(definitions, new Set([...candidateIds].filter((id) => !Object.hasOwn(reasons, id))), eligible, reasons);
    const closure = new Set(executionInputs.buildPlan([...chosen].sort(), definitions).map(([id]) => id));
    const expected = Object.fromEntries([...closure].filter((id) => Object.hasOwn(expectedHashes, id)).map((id) => [id, expectedHashes[id]]));
    const ready = candidates.filter((c) => chosen.has(c.id));
    const unchanged = new Set(ready.filter((c) => Object.hasOwn(current, c.id) && stableJson(current[c.id]) === stableJson(c)).map((c) => c.id));
    const changed = ready.filter((c) => !unchanged.has(c.id));
    const source = Object.fromEntries((orderedCandidates || candidates).map((c) => [c.id, c]));
    let sourceOrder;
    if (orderedCandidates) {
      sourceOrder = executionInputs.buildPlan(Object.keys(source), { ...current, ...source }).map(([id]) => id).filter((id) => Object.hasOwn(source, id));
    } else {
      sourceOrder = [];
      for (const run of runs) {
        const man = executionInputs.load(run, { root });
        for (const [id] of executionInputs.buildPlan(man.selected, man.cases)) {
          if (Object.hasOwn(source, id) && !sourceOrder.includes(id)) sourceOrder.push(id);
        }
      }
    }
    const after = { ...current, ...Object.fromEntries(ready.map((c) => [c.id, c])) };
    const caseOrder = sourceOrder.filter((id) => Object.hasOwn(after, id) && stableJson(after[id]) === stableJson(source[id]));
    const reordered = stableJson(Object.keys(after).filter((id) => caseOrder.includes(id))) !== stableJson(caseOrder);
    for (const id of unchanged) expected[id] = executionInputs.contentHash(current[id]);
    let conflict = false;
    try {
      if (changed.length || reordered) projects.saveCases(projectId, changed, { expectedHashes: expected, caseOrder, root });
    } catch (error) {
      for (const c of changed) reasons[c.id] = error.message;
      chosen = unchanged;
      conflict = error instanceof projects.CaseConflictError;
    }
    const unpublished = Object.fromEntries(Object.entries(reasons).filter(([id]) => candidateIds.has(id)));
    return { published_ids: [...chosen].sort(), unpublished, conflict };
  }, root);
}

function publishAuthInternal(task, published, root = workspace()) {
  const current = projects.auth(task.project_id, root);
  if (stableJson(current) !== stableJson(task.original_auth) && stableJson(current) !== stableJson(task.published_auth ?? null)) return;
  const configured = structuredClone(current);
  for (const key of ['ui_case', 'api_case', 'api_check_case']) {
    if (published.has(task.auth[key])) configured[key] = task.auth[key];
  }
  if (stableJson(configured) !== stableJson(current)) projects.setAuth(task.project_id, configured, root);
  task.published_auth = configured;
}

export function publishAuth(candidateId, publishedIds, root = workspace()) {
  const task = read(candidateId, root);
  withProjectLock(task.project_id, () => {
    const fresh = read(candidateId, root);
    publishAuthInternal(fresh, new Set(publishedIds), root);
    executionInputs.writeJson(candidateFile(candidateId, root), fresh);
  }, root);
}

export function noteCompletionFailure(runId) {
  const attempts = (completionBackoff.get(runId)?.[0] ?? 0) + 1;
  const delay = Math.min(60.0, 2 ** Math.min(attempts - 1, 6));
  completionBackoff.set(runId, [attempts, performance.now() / 1000 + delay]);
  return delay;
}

export function clearCompletionFailure(runId) {
  completionBackoff.delete(runId);
}

export async function completeRun(run, { root = workspace(), taskStateMod = null } = {}) {
  const linkFile = join(rootFolder(root), 'run-links', `${run.id}.json`);
  if (!isFile(linkFile)) return null;
  const started = performance.now();
  const link = JSON.parse(readFileSync(linkFile, 'utf8'));
  const initialTask = read(link.candidate_id, root);
  const tsMod = taskStateMod ?? await import('./task-state.mjs').catch(() => null);
  return withProjectLock(initialTask.project_id, () => {
    const task = read(initialTask.id, root);
    const batch = task.batches.find((item) => item.id === link.batch_id);
    if (batch.publication?.complete) {
      clearCompletionFailure(run.id);
      return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
    }
    const batchIds = new Set(batch.case_ids);
    const res = publish(task.project_id, task.cases.filter((c) => batchIds.has(c.id)), batch.run_ids, {
      repetitions: batch.repetitions, expectedHashes: task.expected_hashes, recordingObservations: batch.recording_observations,
      orderedCandidates: task.cases, taskStateMod: tsMod, root,
    });
    Object.assign(res.unpublished, batch.preparation_errors);
    const complete = batch.run_ids.every((id) => FINISHED.includes(one('SELECT status FROM runs WHERE id = ?', [id], root)?.status));
    Object.assign(res, { status: complete ? 'complete' : 'pending', complete });
    batch.publication = res;
    publishAuthInternal(task, new Set(res.published_ids), root);
    executionInputs.writeJson(candidateFile(task.id, root), task);
    clearCompletionFailure(run.id);
    logInfo('task', 'candidate.publish', {
      project_id: task.project_id, run_id: run.id, ms: elapsedMs(started), status: res.status,
      meta: { candidate_id: task.id, published: res.published_ids.length, rejected: Object.keys(res.unpublished).length },
    });
    return { candidate_id: task.id, batch_id: batch.id, ...res };
  }, root);
}

export function receipt(runId, rootDir = workspace()) {
  const linkFile = join(rootFolder(rootDir), 'run-links', `${runId}.json`);
  if (!isFile(linkFile)) return null;
  const link = JSON.parse(readFileSync(linkFile, 'utf8'));
  const task = read(link.candidate_id, rootDir);
  const batch = task.batches.find((item) => item.id === link.batch_id);
  return { candidate_id: task.id, batch_id: batch.id, ...batch.publication };
}

export function pendingCompletions(rootDir = workspace()) {
  const pending = [];
  const nowSec = performance.now() / 1000;
  for (const task of listCandidateTasks(rootDir)) {
    if (task.superseded_by) continue;
    for (const batch of task.batches ?? []) {
      if (batch.publication?.complete || !batch.run_ids?.length) continue;
      const runs = batch.run_ids.map((id) => one('SELECT * FROM runs WHERE id = ?', [id], rootDir));
      if (runs.every((r) => r && FINISHED.includes(r.status))) {
        for (const r of runs) if (nowSec >= (completionBackoff.get(r.id)?.[1] ?? 0)) pending.push(r);
      }
    }
  }
  return pending;
}

export function designBindings(run, planCase = null, { runner = null, root = workspace() } = {}) {
  const manifest = executionInputs.load(run, { root });
  const bindings = [];
  const resolvePlanFolder = (val) => (runner?.planFolder ? runner.planFolder(val) : resolveDataRef(val, root));
  for (const [id, prerequisite] of executionInputs.buildPlan(manifest.selected, manifest.cases)) {
    const c = manifest.cases[id];
    const source = isRecord(c.extensions?.test_case_document?.source) ? c.extensions.test_case_document.source : {};
    const designId = source.kind === 'case_plan' ? source.case_id : (c.kind === 'ui' && !prerequisite ? planCase : null);
    if (designId) {
      const folder = resolvePlanFolder(source.file || run.plan_path);
      bindings.push([designId, c, String(folder).toLowerCase().endsWith('.xlsx') ? join(folder, '..') : folder]);
    }
  }
  return bindings;
}

export async function bindRun(run, { candidateId = null, planCase = null, sync = true, runner = null, planMod = null, root = workspace() } = {}) {
  const plan = planMod ?? await import('./plan.mjs');
  const receipts = [];
  const folders = new Set();
  for (const [designId, c, folder] of designBindings(run, planCase, { runner, root })) {
    receipts.push(plan.bindExecution(designId, run.project_id, c, run.id, { folder, candidateId, sync: false }));
    folders.add(folder);
  }
  if (sync) for (const folder of folders) plan.sync({ quiet: true, folder, runId: run.id });
  return receipts;
}

export async function queue(candidateId, {
  caseIds = null, engine = 'playwright', inputs = null, apiOnly = false, repetitions = 1,
  planCase = null, start = true, headed = null, sessionId = null, planPath = null,
  trigger = 'candidate', runner = null, jobs = null, planMod = null, root = workspace(),
} = {}) {
  const runnerMod = runner ?? await import('./runner.mjs');
  const initialTask = read(candidateId, root);
  const syncFolders = new Map();
  const prepared = [];
  const prepareJobs = [];
  let batch;
  let taskSnapshot;

  withProjectLock(initialTask.project_id, () => {
    const task = read(candidateId, root);
    const caseIdSet = caseIds ? new Set(caseIds) : null;
    let selected = task.cases.filter((c) => (!caseIdSet || caseIdSet.has(c.id)) && (!apiOnly || c.kind === 'api'));
    if (!selected.length) throw new Error('没有符合条件的候选用例');
    if (caseIdSet) {
      const selectedSet = new Set(selected.map((c) => c.id));
      for (const cid of caseIdSet) if (!selectedSet.has(cid)) throw new Error('选择包含不在当前候选任务中的用例');
    }
    const requestedIds = new Set(selected.map((c) => c.id));
    const catalog = Object.fromEntries([...projects.cases(task.project_id, { root }), ...task.cases].map((c) => [c.id, c]));
    const required = new Set(executionInputs.buildPlan(selected.map((c) => c.id), catalog).map(([id]) => id));
    selected = task.cases.filter((c) => required.has(c.id) && (!apiOnly || c.kind === 'api'));
    if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error('验证次数必须为正整数');
    projects.syncRequirementRecords(task.project_id, [], { candidateCases: task.cases, root });
    batch = {
      id: `validation-${randomUUID().replaceAll('-', '')}`,
      case_ids: selected.map((c) => c.id), run_ids: [], repetitions,
      recording_observations: !task.batches.length, preparation_errors: {},
    };
    for (const kind of ['ui', 'api']) {
      const targets = selected.filter((c) => c.kind === kind && requestedIds.has(c.id)).map((c) => c.id);
      if (!targets.length) continue;
      const ready = [];
      for (const id of targets) {
        try {
          executionInputs.capture(task.project_id, [id], engine, {
            candidateCases: task.cases, candidateAuth: task.auth, apiOnly: kind === 'api', inputs, persist: false, root,
          });
          ready.push(id);
        } catch (error) { batch.preparation_errors[id] = error.message; }
      }
      if (ready.length) prepareJobs.push({ kind, ready });
    }
    taskSnapshot = task;
  }, root);

  for (const job of prepareJobs) {
    try {
      for (let r = 0; r < repetitions; r += 1) {
        const run = await withWorkspace(root, () => runnerMod.prepare(taskSnapshot.project_id, job.ready, engine, {
          candidateCases: taskSnapshot.cases, candidateAuth: taskSnapshot.auth, apiOnly: job.kind === 'api',
          inputs, forceLogin: true, headed, sessionId, planPath, trigger,
        }));
        prepared.push(run);
      }
    } catch (error) { for (const id of job.ready) batch.preparation_errors[id] = error.message; }
  }
  withProjectLock(initialTask.project_id, () => {
    const task = read(candidateId, root);
    batch.run_ids = prepared.map((run) => run.id);
    batch.publication = {
      status: prepared.length ? 'pending' : 'complete', complete: !prepared.length,
      published_ids: [], unpublished: { ...batch.preparation_errors },
    };
    task.batches.push(batch);
    executionInputs.writeJson(candidateFile(candidateId, root), task);
    for (const run of prepared) {
      executionInputs.writeJson(join(rootFolder(root), 'run-links', `${run.id}.json`), { candidate_id: candidateId, batch_id: batch.id });
      for (const [, , folder] of designBindings(run, planCase, { runner: runnerMod, root })) syncFolders.set(folder, run.id);
    }
  }, root);

  for (const run of prepared) await withWorkspace(root, () => runnerMod.enqueue(run));

  if (prepared.length && syncFolders.size) {
    const plan = planMod ?? await import('./plan.mjs');
    for (const run of prepared) await bindRun(run, { candidateId, planCase, sync: false, runner: runnerMod, planMod: plan, root });
    for (const [folder, lastRunId] of syncFolders.entries()) plan.sync({ quiet: true, folder, runId: lastRunId });
  }
  let workerStatus = 'running';
  if (start && prepared.length) {
    const jobsMod = jobs ?? await import('./server/jobs.mjs');
    workerStatus = jobsMod.ensureWorker?.()?.status ?? 'running';
    jobsMod.wakeWorkers?.();
  }
  return {
    candidate_id: candidateId, batch_id: batch.id,
    run_id: prepared.length ? batch.run_ids[0] : null, run_ids: batch.run_ids,
    worker_status: workerStatus, ...batch.publication, publication: batch.publication,
    note: '候选已保留；只有实际业务验证通过且依赖完整的用例才会进入可复用库',
  };
}

function candidateRunMeta(task, caseId, root) {
  const batches = Array.isArray(task.batches) ? task.batches : [];
  const batch = batches.length ? batches[batches.length - 1] : null;
  const pub = batch?.publication || null;
  const runIds = Array.isArray(batch?.run_ids) ? batch.run_ids : [];
  const lastRunId = runIds.length ? runIds[runIds.length - 1] : null;
  const lastRun = lastRunId ? one('SELECT status, reason, started_at FROM runs WHERE id = ?', [lastRunId], root) : null;
  const lastResult = lastRunId
    ? one('SELECT status, reason, started_at FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [lastRunId, caseId], root)
    : null;
  const unpublishedReason = String(pub?.unpublished?.[caseId] || lastResult?.reason || lastRun?.reason || '').trim();
  const isRunning = (pub && pub.complete === false) || ['Queued', 'Running'].includes(lastRun?.status);
  const isBlocked = lastResult?.status === 'Blocked' || lastRun?.status === 'Blocked';
  const isFailed = lastResult?.status === 'Fail' || lastRun?.status === 'Fail' || Boolean(unpublishedReason);
  const candidateStatus = isRunning ? 'pending' : (isBlocked ? 'blocked' : (isFailed ? 'failed' : 'pending'));
  return {
    candidate_status: candidateStatus,
    unpublished_reason: unpublishedReason,
    last_run_id: lastRunId,
    last_run_at: lastResult?.started_at || lastRun?.started_at || null,
    last_status: lastResult?.status || lastRun?.status || null,
    published_in_batch: Array.isArray(pub?.published_ids) && pub.published_ids.includes(caseId),
  };
}

function isLoginCandidate(task, caseObj) {
  const authKey = caseObj?.kind === 'api' ? 'api_case' : 'ui_case';
  return Boolean(task?.auth?.[authKey] && task.auth[authKey] === caseObj?.id);
}

function projectMetaLookup(root) {
  const activeIds = new Map();
  const names = new Map();
  const publishedLogin = new Map();
  return (projectId) => {
    if (!activeIds.has(projectId)) {
      const row = one('SELECT id, name FROM projects WHERE id = ?', [projectId], root);
      if (!row) {
        activeIds.set(projectId, null);
        names.set(projectId, projectId);
        publishedLogin.set(projectId, { ui: false, api: false });
      } else {
        const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
        const auth = projects.auth(projectId, root);
        activeIds.set(projectId, active);
        names.set(projectId, row.name || projectId);
        publishedLogin.set(projectId, {
          ui: Boolean(auth?.ui_case && active.has(auth.ui_case)),
          api: Boolean(auth?.api_case && active.has(auth.api_case)),
        });
      }
    }
    return { active: activeIds.get(projectId), name: names.get(projectId), pubLogin: publishedLogin.get(projectId) };
  };
}

function candidateRowState(meta) {
  if (meta.candidate_status === 'pending') return { lifecycle: 'active', outcome: 'not_run', current: true };
  return { lifecycle: 'settled', outcome: meta.candidate_status === 'blocked' ? 'blocked' : 'fail', current: true };
}

// Find the newest active staged login candidate for a project and kind.
export function findStagedLogin(projectId, kind = 'ui', rootDir = workspace()) {
  const authKey = kind === 'api' ? 'api_case' : 'ui_case';
  const tasks = listCandidateTasks(rootDir)
    .filter((t) => !t.superseded_by && t.project_id === projectId && t.auth?.[authKey])
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const task of tasks) {
    const loginId = task.auth[authKey];
    const found = (task.cases || []).find((c) => c.id === loginId && (c.kind || 'ui') === kind);
    if (found) return { task, candidate_id: task.id, case_id: found.id, case_obj: found };
  }
  return null;
}

// List unverified staged tasks for a project ordered oldest to newest.
export function listPendingStaged(projectId, rootDir = workspace()) {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by && (!Array.isArray(t.batches) || t.batches.length === 0))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
}

// Every case still held by the project's live candidate tasks: staged, verifying, failed or blocked.
export function projectCandidateCases(projectId, rootDir = workspace()) {
  return listCandidateTasks(rootDir)
    .filter((t) => t.project_id === projectId && !t.superseded_by)
    .flatMap((t) => (Array.isArray(t.cases) ? t.cases : []));
}

// Withdraw a candidate task: nothing in it is listed, verified or reported again.
export function discard(candidateId, { root = workspace() } = {}) {
  const projectId = read(candidateId, root).project_id;
  withProjectLock(projectId, () => {
    const task = read(candidateId, root);
    if (!task.superseded_by) executionInputs.writeJson(candidateFile(candidateId, root), { ...task, superseded_by: 'discarded' });
  }, root);
}

// Delete chosen unverified candidate cases: drop them from every open task of their project so no older task lists them again.
export function discardCases(items, { root = workspace() } = {}) {
  const deleted = [];
  const errors = [];
  const byProject = new Map();
  for (const { candidate_id: candidateId, case_id: caseId } of items) {
    let projectId;
    try {
      projectId = read(candidateId, root).project_id;
    } catch (error) {
      errors.push({ candidate_id: candidateId, case_id: caseId, message: error.message });
      continue;
    }
    if (!byProject.has(projectId)) byProject.set(projectId, new Set());
    byProject.get(projectId).add(caseId);
  }
  for (const [projectId, caseIds] of byProject) {
    withProjectLock(projectId, () => {
      for (const task of listCandidateTasks(root)) {
        if (task.project_id !== projectId || task.superseded_by || !Array.isArray(task.cases)) continue;
        const rest = task.cases.filter((c) => !caseIds.has(c.id));
        if (rest.length === task.cases.length) continue;
        const next = rest.length ? { ...task, cases: rest } : { ...task, cases: rest, superseded_by: 'discarded' };
        executionInputs.writeJson(candidateFile(task.id, root), next);
      }
    }, root);
    for (const caseId of caseIds) deleted.push({ project_id: projectId, case_id: caseId });
  }
  return { deleted, errors };
}

// Put the unpublished cases of a verified task back in line, so the next verification runs them with whatever is staged by then.
export function restage(candidateId, { root = workspace() } = {}) {
  const task = read(candidateId, root);
  const active = new Set(projects.cases(task.project_id, { root }).map((c) => c.id));
  const rest = task.cases.filter((c) => !active.has(c.id));
  if (!rest.length || task.superseded_by) return null;
  const next = stage(task.project_id, rest, task.auth, { ...task.source, restaged_from: task.id }, { root });
  withProjectLock(task.project_id, () => {
    executionInputs.writeJson(candidateFile(candidateId, root), { ...read(candidateId, root), superseded_by: next.id });
  }, root);
  return next;
}

const MAX_VERIFY_BATCHES = 3;

// Find a verification worth rejoining: runs still in flight, or cases the environment blocked that deserve another try.
export function resumable(projectId, { caseIds = null, root = workspace() } = {}) {
  const active = new Set(projects.cases(projectId, { root }).map((c) => c.id));
  const tasks = listCandidateTasks(root)
    .filter((t) => t.project_id === projectId && !t.superseded_by && Array.isArray(t.batches) && t.batches.length > 0)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  for (const task of tasks) {
    if (caseIds && !task.cases.some(c => caseIds.has(c.id))) continue;
    const runIds = Array.isArray(task.batches.at(-1).run_ids) ? task.batches.at(-1).run_ids : [];
    const inFlight = runIds.some((id) => ['Queued', 'Running'].includes(one('SELECT status FROM runs WHERE id = ?', [id], root)?.status));
    if (inFlight) return { task, run_ids: runIds, retry_ids: [] };
    if (task.batches.length >= MAX_VERIFY_BATCHES) continue;
    const retryIds = task.cases
      .filter((c) => (!caseIds || caseIds.has(c.id)) && !active.has(c.id) && candidateRunMeta(task, c.id, root).candidate_status === 'blocked')
      .map((c) => c.id);
    if (retryIds.length) return { task, run_ids: [], retry_ids: retryIds };
  }
  return null;
}

function rewriteLoginDeps(caseObj, rewrites) {
  if (!rewrites.size) return caseObj;
  const next = structuredClone(caseObj);
  const mapList = (arr) => [...new Set(arr.map((id) => rewrites.get(id) ?? id))];
  if (Array.isArray(next.depends_on)) next.depends_on = mapList(next.depends_on);
  if (Array.isArray(next.extensions?.depends_on)) next.extensions.depends_on = mapList(next.extensions.depends_on);
  return next;
}

// Consolidate all unverified staged candidate tasks into one batch for single-shot verification.
export function mergePending(projectId, { caseIds = null, root = workspace() } = {}) {
  return withProjectLock(projectId, () => {
    const all = listPendingStaged(projectId, root);
    const required = new Set(caseIds);
    if (caseIds) {
      const owners = new Map(all.flatMap(task => task.cases.map(c => [c.id, task])));
      for (const id of required) {
        for (const c of owners.get(id)?.cases ?? []) {
          for (const dep of projects.dependsOn(c)) required.add(dep);
        }
      }
    }
    const pending = caseIds ? all.filter(t => t.cases.some(c => required.has(c.id))) : all;
    if (!pending.length) return null;
    const casesMap = new Map();
    const mergedAuth = { ...projects.auth(projectId, root) };
    const loginByKind = {};
    const rewrites = new Map();
    for (const task of pending) {
      for (const rawCase of Array.isArray(task.cases) ? task.cases : []) {
        const cKind = rawCase.kind || 'ui';
        if (isLoginCandidate(task, rawCase)) {
          const prevId = loginByKind[cKind];
          if (prevId && prevId !== rawCase.id) {
            casesMap.delete(prevId);
            rewrites.set(prevId, rawCase.id);
          }
          loginByKind[cKind] = rawCase.id;
          mergedAuth[cKind === 'api' ? 'api_case' : 'ui_case'] = rawCase.id;
        }
        casesMap.set(rawCase.id, rewriteLoginDeps(rawCase, rewrites));
      }
    }
    const mergedCases = [...casesMap.values()];
    if (!mergedCases.length) return null;
    const source = { kind: 'verify_pending', submission_id: randomUUID().replaceAll('-', ''), merged_ids: pending.map((t) => t.id) };
    const mergedTask = stage(projectId, mergedCases, mergedAuth, source, { root });
    for (const task of pending) {
      executionInputs.writeJson(candidateFile(task.id, root), { ...task, superseded_by: mergedTask.id });
    }
    return mergedTask;
  }, root);
}

// List the latest unpublished candidate cases per (project_id, case_id).
export function listUnpublished({ projectIds = null, kind = null, root = workspace() } = {}) {
  const filterProjects = Array.isArray(projectIds) && projectIds.length ? new Set(projectIds) : null;
  const tasks = listCandidateTasks(root)
    .filter((t) => !t.superseded_by)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const lookup = projectMetaLookup(root);
  const seen = new Set();
  const seenLogin = new Set();
  const items = [];
  for (const task of tasks) {
    const pid = task?.project_id;
    if (!pid || (filterProjects && !filterProjects.has(pid))) continue;
    const { active, name, pubLogin } = lookup(pid);
    if (!active) continue;
    for (const c of Array.isArray(task.cases) ? task.cases : []) {
      const cKind = c.kind || 'ui';
      if (isLoginCandidate(task, c)) {
        if (pubLogin[cKind] || seenLogin.has(`${pid}\0${cKind}`)) continue;
        seenLogin.add(`${pid}\0${cKind}`);
      }
      const key = `${pid}\0${c.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (active.has(c.id)) continue;
      if (kind && cKind !== kind) continue;
      const meta = candidateRunMeta(task, c.id, root);
      if (meta.published_in_batch) continue;
      items.push({
        project_id: pid,
        project_name: name,
        case_id: c.id,
        kind: cKind,
        title: c.title || c.id,
        module: c.module || '',
        priority: c.priority || 'P1',
        category: c.extensions?.category || '',
        replayable: 0,
        depends_on: JSON.stringify(projects.dependsOn(c)),
        created_at: task.created_at || null,
        is_candidate: true,
        candidate_id: task.id,
        candidate_status: meta.candidate_status,
        unpublished_reason: meta.unpublished_reason,
        last_run_id: meta.last_run_id,
        last_run_at: meta.last_run_at,
        last_status: meta.last_status,
        state: candidateRowState(meta),
      });
    }
  }
  return items;
}

// Read one staged candidate case definition with its latest verification status.
export function getCandidateCase(candidateId, caseId, { root = workspace() } = {}) {
  const task = read(candidateId, root);
  const found = (task.cases ?? []).find((c) => c.id === caseId);
  if (!found) throw new Error('候选用例不存在');
  return {
    project_id: task.project_id,
    candidate_id: task.id,
    case_obj: found,
    ...candidateRunMeta(task, caseId, root),
  };
}

export const next_case_id = nextCaseId;
export const complete_run = completeRun;
export const pending_completions = pendingCompletions;
export const design_bindings = designBindings;
export const note_completion_failure = noteCompletionFailure;
