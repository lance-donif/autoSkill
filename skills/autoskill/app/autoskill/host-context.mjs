// Read-only host summaries derive business state from the kernel's existing records.
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import * as candidatePublication from './candidate-publication.mjs';
import * as dataRefs from './data-refs.mjs';
import { isDirectory, isFile, isInside, isRecord, sha256 } from './files.mjs';
import * as bindings from './host-bindings.mjs';
import * as knowledgeSync from './knowledge-sync.mjs';
import * as paging from './paging.mjs';
import * as paths from './paths.mjs';

export const ACTIVE = Object.freeze(['Queued', 'Running']);
export const OPEN_ITEMS = Object.freeze(['ready', 'leased', 'publishing', 'waiting_execution', 'recovering']);

function readJsonQuiet(file) {
  if (!isFile(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function resolvePlanFolder(value, root) {
  try {
    return dataRefs.resolve(value, root);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) return null;
    const expanded = paths.expandHome(String(value));
    return isAbsolute(expanded) ? resolve(expanded) : null;
  }
}

function hasBlocker(blocker) {
  if (blocker === null || blocker === undefined || blocker === '') return false;
  if (isRecord(blocker)) return Object.keys(blocker).length > 0;
  return Boolean(blocker);
}

export function computeGate({
  design_cases: designCases = 0,
  executed_cases: executedCases = 0,
  published_cases: publishedCases = 0,
  staged_cases: stagedCases = 0,
  unpublished_passed: unpublishedPassed = 0,
  unverified_writes: unverifiedWrites = 0,
  active_recording: activeRecording = false,
  blocker = null,
} = {}) {
  if (hasBlocker(blocker)) return { gate: 'BLOCKED', can_stop: true };
  if (
    unverifiedWrites > 0
    || activeRecording
    || stagedCases > 0
    || (designCases > 0 && (executedCases < designCases || unpublishedPassed > 0))
  ) {
    return { gate: 'PENDING_VERIFY', can_stop: false };
  }
  if (designCases > 0 || publishedCases > 0) return { gate: 'VERIFIED', can_stop: true };
  return { gate: 'READ_ONLY', can_stop: true };
}

function queryPublishedCases(connection, projectId) {
  if (!projectId || !bindings.hasTable(connection, 'cases')) {
    return { publishedCases: 0, activeCaseIds: new Set() };
  }
  const rows = connection.prepare(
    "SELECT case_id FROM cases WHERE project_id = ? AND lifecycle = 'active'",
  ).all(projectId);
  return { publishedCases: rows.length, activeCaseIds: new Set(rows.map((row) => row.case_id)) };
}

function findRegisteredPlan(projectId, taskSessionId, root) {
  if (!projectId) return null;
  const entries = readJsonQuiet(join(paths.localPath(root), 'case-plans', 'registered.json'));
  if (!Array.isArray(entries)) return null;
  const matches = [];
  for (const entry of [...entries].reverse()) {
    if (!isRecord(entry) || entry.project_id !== projectId || !entry.folder) continue;
    const folder = resolvePlanFolder(entry.folder, root);
    if (!folder) continue;
    const stored = readJsonQuiet(join(folder, 'execution-bindings.json'));
    if (!isRecord(stored) || stored.project_id !== projectId) continue;
    if (entry.task_id && stored.task_id !== entry.task_id) continue;
    matches.push({ session: String(entry.session ?? ''), folder, stored });
  }
  const session = String(taskSessionId ?? '');
  const exact = matches.find((item) => item.session === session);
  if (exact) return exact.stored;
  // A plan left by another session must not pull a fresh direct-test session back onto the plan flow.
  return null;
}

function classifyResultRow(res) {
  let detail = {};
  if (typeof res.detail === 'string') {
    try {
      const parsed = JSON.parse(res.detail);
      if (isRecord(parsed)) detail = parsed;
    } catch {
      detail = {};
    }
  } else if (isRecord(res.detail)) {
    detail = res.detail;
  }
  const failCat = String(detail.category || detail.failure_category || '').trim();
  const isScriptLocatorIssue = detail.non_product_issue === true
    || failCat === 'locator_not_found'
    || failCat === 'entry_not_found'
    || (typeof detail.reason === 'string' && /找不到元素|locator_not_found|entry_not_found/i.test(detail.reason))
    || (Array.isArray(detail.assertions) && detail.assertions.some((a) => !a?.passed && typeof a?.reason === 'string' && /找不到元素|locator_not_found/i.test(a.reason)));
  if (isScriptLocatorIssue) return 'NotRun';
  if (res.status === 'Fail' || detail.business_status === 'Fail') return 'Fail';
  if (res.status === 'Blocked') return detail.target_started === false ? 'NotRun' : 'Blocked';
  if (res.status === 'Pass') {
    if (detail.execution_only_pass === true || detail.business_status === 'Unverified') return 'NotRun';
    return 'Pass';
  }
  return 'NotRun';
}

function inspectPlanRow(saved, stored, selectResults, activeCaseIds) {
  const rowId = saved?.source_row?.id ?? saved?.definition?.id;
  if (!rowId) return { executed: false, unpublishedPassed: false };
  const marks = isRecord(stored.manual_marks) ? stored.manual_marks : {};
  const mark = marks[rowId];
  if (
    isRecord(mark)
    && (!stored.task_id || !mark.task_id || mark.task_id === stored.task_id)
    && (!saved.row_hash || !mark.row_hash || mark.row_hash === saved.row_hash)
    && (!saved.design_hash || !mark.design_hash || mark.design_hash === saved.design_hash)
  ) {
    const blocked = mark.raw_status === '阻塞' || mark.raw_status === 'Blocked' || mark.status === 'Blocked'
      || (mark.status === '未执行' && Boolean(String(mark.note || '').trim()));
    const decided = ['Pass', 'Fail', '通过', '失败'].includes(mark.status);
    return { executed: blocked || decided, unpublishedPassed: false };
  }
  const rowBindings = (Array.isArray(stored.bindings) ? stored.bindings : []).filter((entry) => isRecord(entry)
    && entry.plan_case === rowId
    && (!stored.task_id || !entry.task_id || entry.task_id === stored.task_id)
    && (!saved.row_hash || !entry.row_hash || entry.row_hash === saved.row_hash)
    && (!saved.design_hash || !entry.design_hash || entry.design_hash === saved.design_hash));
  let executed = false;
  let lastOutcome = null;
  for (const item of rowBindings) {
    if (!item.run_id || !item.case_id || !selectResults) continue;
    const rows = selectResults.all(item.run_id, item.case_id);
    if (!rows.length) continue;
    const chosen = rows.find((row) => row.status === 'Fail') ?? rows[rows.length - 1];
    const verdict = classifyResultRow(chosen);
    if (verdict !== 'NotRun') {
      executed = true;
      lastOutcome = { verdict, caseId: item.case_id };
    }
  }
  const unpublishedPassed = Boolean(lastOutcome?.verdict === 'Pass' && !activeCaseIds.has(lastOutcome.caseId));
  return { executed, unpublishedPassed };
}

function queryDesignProgress(connection, projectId, taskSessionId, activeCaseIds, root) {
  const stored = findRegisteredPlan(projectId, taskSessionId, root);
  const rows = Array.isArray(stored?.rows) ? stored.rows : [];
  if (!stored || !rows.length) return { designCases: 0, executedCases: 0, unpublishedPassed: 0 };
  const selectResults = bindings.hasTable(connection, 'results')
    ? connection.prepare('SELECT status, detail FROM results WHERE run_id = ? AND case_id = ? ORDER BY id')
    : null;
  let executedCases = 0;
  let unpublishedPassed = 0;
  for (const saved of rows) {
    const outcome = inspectPlanRow(saved, stored, selectResults, activeCaseIds);
    if (outcome.executed) executedCases += 1;
    if (outcome.unpublishedPassed) unpublishedPassed += 1;
  }
  return { designCases: rows.length, executedCases, unpublishedPassed };
}

function matchesDraftScope(parsed, hostSessionId, projectId, taskSessionId, isDefaultName, agentId = '') {
  if (!isRecord(parsed)) return false;
  if (projectId && parsed.project_id && parsed.project_id !== projectId) return false;
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  const draftAgent = typeof parsed.agent_id === 'string' ? parsed.agent_id.trim() : '';
  if (cleanAgent && cleanAgent !== 'main') {
    if (draftAgent && draftAgent !== cleanAgent) return false;
    if (!draftAgent && !isDefaultName) return false;
  } else if (draftAgent && draftAgent !== 'main') {
    return false;
  }
  const hostOk = Boolean(hostSessionId)
    && (parsed.host_session_id === hostSessionId || (isDefaultName && !parsed.host_session_id));
  const taskOk = Boolean(taskSessionId)
    && parsed.task_session_id === taskSessionId
    && (!hostSessionId || !parsed.host_session_id || parsed.host_session_id === hostSessionId);
  return hostOk || taskOk;
}

function readDraftSummary(hostSessionId, projectId, taskSessionId, root, agentId = '') {
  const dir = join(paths.localPath(root), 'browser-drafts');
  if ((!hostSessionId && !taskSessionId) || !isDirectory(dir)) return { unverifiedWrites: 0, blocker: null };
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  const defaults = hostSessionId
    ? (cleanAgent && cleanAgent !== 'main'
      ? new Set([`dsh-${sha256(JSON.stringify([hostSessionId, cleanAgent])).slice(0, 12)}.json`])
      : new Set([
        `dsh-${sha256(JSON.stringify(hostSessionId)).slice(0, 12)}.json`,
        `dsh-${sha256(String(hostSessionId)).slice(0, 12)}.json`,
      ]))
    : new Set();
  let files = [];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    files = [];
  }
  const matched = [];
  for (const name of files) {
    const parsed = readJsonQuiet(join(dir, name));
    if (matchesDraftScope(parsed, hostSessionId, projectId, taskSessionId, defaults.has(name), cleanAgent)) {
      matched.push(parsed);
    }
  }
  if (!matched.length) return { unverifiedWrites: 0, blocker: null };
  matched.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  const latest = matched[0];
  const latestWrites = Math.max(0, Number(latest.write_ops ?? 0) || 0);
  if (hasBlocker(latest.blocker)) return { unverifiedWrites: latestWrites, blocker: latest.blocker };
  const activeWithWrites = matched.find((d) => !hasBlocker(d.blocker) && Number(d.write_ops ?? 0) > 0);
  if (activeWithWrites) return { unverifiedWrites: Number(activeWithWrites.write_ops), blocker: null };
  return { unverifiedWrites: 0, blocker: null };
}

function hasActiveRecording(projectId, taskSessionId, hostSessionId, root) {
  const localDir = paths.localPath(root);
  const candidates = [];
  if (taskSessionId) {
    candidates.push({
      file: join(localDir, 'recordings', sha256(String(taskSessionId)).slice(0, 32), 'recording.json'),
      scoped: true,
    });
  }
  if (hostSessionId) {
    candidates.push({
      file: join(localDir, 'recordings', sha256(String(hostSessionId)).slice(0, 32), 'recording.json'),
      scoped: true,
    });
  }
  candidates.push({ file: join(localDir, 'recording.json'), scoped: false });
  for (const { file, scoped } of candidates) {
    const rec = readJsonQuiet(file);
    if (!isRecord(rec) || rec.setup_status === 'interrupted') continue;
    if (projectId && rec.project_id && rec.project_id !== projectId) continue;
    if (!scoped && rec.session_id && rec.session_id !== taskSessionId && rec.session_id !== hostSessionId) continue;
    return true;
  }
  return false;
}

export function projectSummary(connection, binding, hostSessionId, root = paths.workspace(), agentId = '') {
  const projectId = binding?.project_id || null;
  const taskSessionId = binding?.task_session_id || '';
  const { publishedCases, activeCaseIds } = queryPublishedCases(connection, projectId);
  const { designCases, executedCases, unpublishedPassed } = queryDesignProgress(
    connection,
    projectId,
    taskSessionId,
    activeCaseIds,
    root,
  );
  const { unverifiedWrites, blocker } = readDraftSummary(hostSessionId, projectId, taskSessionId, root, agentId);
  const activeRecording = hasActiveRecording(projectId, taskSessionId, hostSessionId, root);
  const stagedCases = projectId
    ? candidatePublication.listPendingStaged(projectId, root).reduce((sum, task) => sum + (Array.isArray(task.cases) ? task.cases.length : 0), 0)
    : 0;
  const metrics = {
    design_cases: designCases,
    executed_cases: executedCases,
    published_cases: publishedCases,
    staged_cases: stagedCases,
    unpublished_passed: unpublishedPassed,
    unverified_writes: unverifiedWrites,
    active_recording: activeRecording,
    blocker: hasBlocker(blocker) ? blocker : null,
  };
  return { ...metrics, ...computeGate(metrics) };
}

function projectWorkflow(connection, binding, helpers) {
  const workflowId = binding.workflow_id;
  if (!workflowId) return null;
  const row = bindings.hasTable(connection, 'workflow_runtime')
    ? connection.prepare('SELECT * FROM workflow_runtime WHERE id = ?').get(workflowId)
    : null;
  if (!row) return { workflow_id: workflowId, cycle_id: binding.cycle_id, missing: true };
  const flow = { ...row };
  const states = connection.prepare('SELECT state,COUNT(*) n FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? GROUP BY state')
    .all(workflowId, binding.cycle_id);
  const phase = connection.prepare(
    "SELECT phase FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? AND state IN ('ready','leased','publishing','waiting_execution','recovering') ORDER BY sequence LIMIT 1",
  ).get(workflowId, binding.cycle_id);
  const stale = binding.cycle_id !== flow.cycle_id;
  const counts = Object.fromEntries(states.map((r) => [r.state, r.n]));
  const value = {
    workflow_id: workflowId,
    project_id: flow.project_id,
    title: flow.title,
    cycle_id: binding.cycle_id,
    current_cycle_id: flow.cycle_id,
    stale_cycle: stale,
    revision: flow.revision,
    domain_head: flow.domain_head,
    lifecycle: stale ? null : flow.lifecycle,
    current_lifecycle: flow.lifecycle,
    conclusion: stale ? null : flow.conclusion,
    current_phase: phase ? phase.phase : null,
    counts,
    updated_at: flow.updated_at,
  };
  const stage = counts.recovering ? 'recovering'
    : counts.waiting_execution ? 'waiting_execution'
      : ['ready', 'leased', 'publishing'].some((k) => counts[k]) ? 'awaiting_host' : 'settled';
  value.state = helpers.taskState?.workflow
    ? helpers.taskState.workflow({ ...value, cycle_state: stage, complete: stage === 'settled' }, { connection })
    : { status: stage, complete: stage === 'settled' };
  return value;
}

function runScope(connection, binding) {
  if (binding.run_id) return ['r.id = ?', [binding.run_id], 'explicit_run'];
  if (binding.workflow_id) {
    if (!bindings.hasTable(connection, 'workflow_items')) return ['0', [], 'workflow_cycle'];
    return [
      'r.id IN (SELECT run_id FROM workflow_items WHERE workflow_id = ? AND cycle_id = ?)',
      [binding.workflow_id, binding.cycle_id],
      'workflow_cycle',
    ];
  }
  if (binding.task_session_id) {
    const project = binding.project_id ? ' AND r.project_id = ?' : '';
    const params = binding.project_id ? [binding.task_session_id, binding.project_id] : [binding.task_session_id];
    return [`r.session_id = ?${project}`, params, 'task_session'];
  }
  return ['0', [], 'unbound_legacy_session'];
}

function runCounts(connection, where, parameters) {
  const rows = connection.prepare(`SELECT status,COUNT(*) n FROM runs r WHERE ${where} GROUP BY status`).all(...parameters);
  const states = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const progress = connection.prepare(
    `SELECT MAX(r.rowid) newest,COALESCE(SUM(done),0) done,COALESCE(SUM(cancel),0) cancel,COALESCE(SUM(delete_requested),0) deleting FROM runs r WHERE ${where}`,
  ).get(...parameters);
  return { states, ...progress };
}

function runView(row, connection, helpers) {
  const projected = helpers.taskState?.runValues
    ? helpers.taskState.runValues({ ...row }, { connection })
    : { ...row, state_counts: {}, state: { status: row.status } };
  const fields = [
    'id', 'project_id', 'family', 'task_id', 'status', 'total', 'done', 'passed', 'failed', 'not_run',
    'state_counts', 'state', 'current', 'reason', 'cancel', 'delete_requested', 'deletion_error',
    'created_at', 'started_at', 'finished_at', 'session_id',
  ];
  const value = Object.fromEntries(fields.map((k) => [k, projected[k]]));
  const reason = String(value.reason ?? '');
  value.can_cancel = ACTIVE.includes(value.status) && !value.delete_requested;
  value.updated_at = value.finished_at || value.started_at || value.created_at;
  value.reason = reason.slice(0, 600);
  value.reason_truncated = reason.length > 600;
  value.read_url = `/api/runs/${encodeURIComponent(value.id)}`;
  return value;
}

function listRuns(connection, binding, { limit, cursor }, helpers) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new bindings.BindingError('validation_error', '每页运行数量需要是正整数');
  }
  const [where, parameters, source] = runScope(connection, binding);
  const counts = runCounts(connection, where, parameters);
  const query = { binding: binding.id, revision: binding.revision, source };
  const rev = paging.revision([query, counts]);
  const offset = paging.position(cursor, rev, query);
  const rows = connection.prepare(
    `SELECT r.* FROM runs r WHERE ${where} ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?`,
  ).all(...parameters, limit, offset);
  const items = rows.map((r) => runView(r, connection, helpers));
  const total = Object.values(counts.states).reduce((a, b) => a + b, 0);
  const page = bindings.pageInfo(total, items.length, limit, offset, rev, query);
  return [{ items, page: { ...page, consistency: 'live' }, association: source }, counts];
}

function pendingSummary(connection, binding, workflow, counts) {
  let operations = 0;
  if (binding.workflow_id && bindings.hasTable(connection, 'workflow_operations')) {
    operations = connection.prepare(
      "SELECT COUNT(*) AS n FROM workflow_operations o JOIN workflow_items i ON i.id=o.item_id WHERE i.workflow_id=? AND i.cycle_id=? AND o.side_effect=1 AND o.state IN ('intended','unknown')",
    ).get(binding.workflow_id, binding.cycle_id).n;
  }
  const itemCounts = workflow?.counts ?? {};
  return {
    runs: ACTIVE.reduce((sum, s) => sum + (counts.states[s] ?? 0), 0),
    deletions: counts.deleting ?? 0,
    workflow_items: OPEN_ITEMS.reduce((sum, s) => sum + (itemCounts[s] ?? 0), 0),
    uncertain_operations: operations,
  };
}

function projectReport(reportId, { run = null, root = paths.workspace() } = {}, helpers = {}) {
  const result = {
    report_id: reportId,
    receipt_status: 'not_generated',
    verification: 'not_checked',
    read_url: `/api/task-reports/${encodeURIComponent(reportId)}`,
  };
  if (run?.delete_requested) return { ...result, receipt_status: 'deleting' };
  try {
    const folder = paths.withWorkspace(root, () => helpers.reportLocations.folder(reportId));
    if (!isInside(root, `${folder}/receipt.json`)) {
      return { ...result, receipt_status: 'unavailable', error: '报告路径不属于当前工作区' };
    }
  } catch {
    return { ...result, receipt_status: 'unavailable', error: '现有报告位置无法读取' };
  }
  const receipt = paths.withWorkspace(root, () => helpers.taskState.report(reportId, { runRow: run }));
  if (receipt.status === 'not_generated') return result;
  if (!isRecord(receipt) || receipt.report_id !== reportId) {
    return { ...result, receipt_status: 'unavailable', error: '现有报告收据身份不匹配' };
  }
  result.receipt_status = receipt.status ?? 'unavailable';
  for (const key of ['kind', 'task_id', 'generated_at', 'updated_at', 'source_hash', 'error', 'retryable']) {
    if (Object.hasOwn(receipt, key)) result[key] = receipt[key];
  }
  result.artifacts = [];
  for (const [kind, prefix] of [['excel', ''], ['markdown', 'markdown_'], ['bugs', 'bugs_']]) {
    if (receipt[kind]) {
      result.artifacts.push({
        format: kind,
        declared_sha256: receipt[`${prefix}sha256`],
        declared_size: receipt[`${prefix}size`],
        download_url: `${result.read_url}/${kind}`,
      });
    }
  }
  result.verification = receipt.status === 'ready' ? 'verified' : receipt.status === 'failed' ? 'invalid' : 'not_checked';
  return result;
}

function buildReferences(binding, workflow, runs) {
  const refs = {
    runs: runs.items.map((r) => ({
      run_id: r.id,
      read_url: r.read_url,
      cancel_url: `/api/runs/${encodeURIComponent(r.id)}/cancel`,
    })),
  };
  if (binding.project_id) {
    const proj = encodeURIComponent(binding.project_id);
    refs.cases = `/api/case-definitions/${proj}`;
    refs.knowledge = `/api/projects/${proj}/knowledge`;
  }
  if (workflow && !workflow.missing) {
    refs.workflow = {
      workflow_id: workflow.workflow_id,
      cycle_id: binding.cycle_id,
      read_url: `/api/workflows/${encodeURIComponent(workflow.workflow_id)}/read`,
      next_requires_current_cycle: Boolean(workflow.stale_cycle),
    };
  }
  return refs;
}

function emptyResult(bindingPage, selected) {
  return {
    status: 'selection_required',
    binding: null,
    selection: selected,
    bindings: bindingPage,
    workflow: null,
    runs: { items: [], page: { total: 0, returned: 0, has_more: false, next_cursor: null } },
    pending: {},
    reports: [],
    refs: {},
    site_quirks: null,
    cli_context: null,
  };
}

export async function read(host, hostSessionId, {
  bindingId = null, limit = 20, cursor = null, runsLimit = 10, runsCursor = null, revisionOnly = false,
  agentId = '', root = paths.workspace(), deps = null,
} = {}) {
  bindings.identity(host, hostSessionId);
  let helpers = deps;
  if (!helpers) {
    const [taskState, reportLocations, taskReports] = await Promise.all([
      import('./task-state.mjs').catch(() => null),
      import('./report-locations.mjs').catch(() => null),
      import('./task-reports.mjs').catch(() => null),
    ]);
    helpers = { taskState, reportLocations, taskReports };
  }
  return bindings.withSnapshot((connection) => paths.withWorkspace(root, () => {
    const rev = helpers.taskState?.revision ? helpers.taskState.revision() : 0;
    if (revisionOnly) {
      if (bindingId !== null) bindings.binding(connection, host, hostSessionId, bindingId);
      return { host_session_id: hostSessionId, state_revision: rev };
    }
    const page = bindings.bindingPage(connection, host, hostSessionId, { limit, cursor });
    const selected = bindings.selection(connection, host, hostSessionId);
    const target = bindingId !== null ? bindingId : selected.binding_id;
    const result = emptyResult(page, selected);
    if (target !== null) {
      const value = bindings.binding(connection, host, hostSessionId, target);
      const workflow = projectWorkflow(connection, value, helpers);
      const [runs, counts] = listRuns(connection, value, { limit: runsLimit, cursor: runsCursor }, helpers);
      const reports = helpers.reportLocations && helpers.taskState
        ? runs.items.map((r) => projectReport(`run_${r.id}`, { run: r, root }, helpers))
        : [];
      if (workflow && helpers.taskReports && helpers.reportLocations && helpers.taskState) {
        reports.unshift(projectReport(helpers.taskReports.workflowReportId(value.workflow_id, value.cycle_id, { connection }), { root }, helpers));
      }
      if (helpers.reportLocations && helpers.taskState && value.project_id) {
        const storedPlan = findRegisteredPlan(value.project_id, value.task_session_id, root);
        const designReportId = typeof storedPlan?.report_id === 'string' && storedPlan.report_id.startsWith('design_')
          ? storedPlan.report_id
          : '';
        if (designReportId && !reports.some((r) => r.report_id === designReportId)) {
          reports.unshift(projectReport(designReportId, { root }, helpers));
        }
      }
      let status = workflow?.stale_cycle ? 'stale_cycle' : 'bound';
      if (workflow?.missing || (value.run_id && !runs.page.total)) status = 'reference_missing';
      Object.assign(result, {
        status,
        binding: value,
        workflow,
        runs,
        pending: pendingSummary(connection, value, workflow, counts),
        reports,
        refs: buildReferences(value, workflow, runs),
        summary: projectSummary(connection, value, hostSessionId, root, agentId),
        site_quirks: value.project_id ? knowledgeSync.buildCompactionSiteQuirks(value.project_id) : null,
        cli_context: {
          session_id: value.task_session_id,
          host,
          host_session_id: hostSessionId,
          workflow_id: value.workflow_id,
          cycle_id: value.cycle_id,
          workflow_binding: null,
        },
      });
    } else {
      const unboundSummary = projectSummary(connection, null, hostSessionId, root, agentId);
      if (unboundSummary.gate !== 'READ_ONLY') result.summary = unboundSummary;
    }
    return { ...result, context_revision: paging.revision(result), state_revision: rev };
  }), root);
}
