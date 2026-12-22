// Read-only host summaries derive business state from the kernel's existing records.
import { textOrEmpty } from './core/text.mts';
import { readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import * as candidatePublication from './candidate-publication.mts';
import * as dataRefs from './data-refs.mts';
import { isDirectory, isFile, isInside, isRecord, readJsonOrNull, shortSha256 } from './files.mts';
import * as bindings from './host-bindings.mts';
import * as knowledgeSync from './knowledge-sync.mts';
import * as paging from './paging.mts';
import * as paths from './paths.mts';
import * as testScope from './test-scope.mts';

export const ACTIVE = Object.freeze(['Queued', 'Running']);
export const OPEN_ITEMS = Object.freeze(['ready', 'leased', 'publishing', 'waiting_execution', 'recovering']);

type Rec = Record<string, unknown>;
type SqlConnection = DatabaseSync;
type SqlStatement = StatementSync;
interface BindingLike extends Rec {
  id?: string;
  project_id?: string | null;
  task_session_id?: string | null;
  workflow_id?: string | null;
  cycle_id?: string | null;
  run_id?: string | null;
  revision?: number;
}
interface HostHelpers {
  taskState?: {
    revision?: () => number;
    workflow?: (value: Rec, ctx: { connection: SqlConnection }) => unknown;
    runValues?: (row: Rec, ctx: { connection: SqlConnection }) => Rec;
    report?: (reportId: string, opts: { runRow: Rec | null }) => Rec;
  } | null;
  reportLocations?: {
    folder: (reportId: string) => string;
  } | null;
  taskReports?: {
    workflowReportId: (workflowId: unknown, cycleId: unknown, ctx: { connection: SqlConnection }) => string;
  } | null;
}

function readJsonQuiet(file: string): unknown {
  if (!isFile(file)) return null;
  try {
    return readJsonOrNull(file);
  } catch {
    return null;
  }
}

function resolvePlanFolder(value: unknown, root: string): string | null {
  try {
    return dataRefs.resolve(value, root);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) return null;
    const expanded = paths.expandHome(String(value));
    return isAbsolute(expanded) ? resolve(expanded) : null;
  }
}

function hasBlocker(blocker: unknown): boolean {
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
  unscanned_entries: unscannedEntries = 0,
  frontier_remaining: frontierRemaining = 0,
  unverified_frozen_cases: unverifiedFrozenCases = 0,
  scope_open: scopeOpen = 0,
  coverage_mode: coverageMode = null,
  full_coverage_passed: fullCoveragePassed = null,
  blocker = null,
}: {
  design_cases?: number;
  executed_cases?: number;
  published_cases?: number;
  staged_cases?: number;
  unpublished_passed?: number;
  unverified_writes?: number;
  active_recording?: boolean;
  unscanned_entries?: number;
  frontier_remaining?: number;
  unverified_frozen_cases?: number;
  scope_open?: number;
  coverage_mode?: string | null;
  full_coverage_passed?: boolean | null;
  blocker?: unknown;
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
  if (
    unscannedEntries > 0
    || frontierRemaining > 0
    || unverifiedFrozenCases > 0
    || scopeOpen > 0
    || (coverageMode === 'full_coverage' && fullCoveragePassed === false)
  ) {
    return { gate: 'COVERAGE_INCOMPLETE', can_stop: false };
  }
  if (designCases > 0 || publishedCases > 0) return { gate: 'VERIFIED', can_stop: true };
  return { gate: 'READ_ONLY', can_stop: true };
}

function queryPublishedCases(connection: SqlConnection, projectId: string | null): { publishedCases: number; activeCaseIds: Set<unknown> } {
  if (!projectId || !bindings.hasTable(connection, 'cases')) {
    return { publishedCases: 0, activeCaseIds: new Set() };
  }
  const rows = connection.prepare(
    "SELECT case_id FROM cases WHERE project_id = ? AND lifecycle = 'active'",
  ).all(projectId);
  return { publishedCases: rows.length, activeCaseIds: new Set(rows.map((row) => row.case_id)) };
}

function findRegisteredPlan(projectId: string | null, taskSessionId: string | null, root: string): Rec | null {
  if (!projectId) return null;
  const entries = readJsonQuiet(join(paths.localPath(root), 'case-plans', 'registered.json'));
  if (!Array.isArray(entries)) return null;
  const matches: Array<{ session: string; folder: string; stored: Rec }> = [];
  for (const entry of [...entries].reverse()) {
    if (!isRecord(entry) || entry.project_id !== projectId || !entry.folder) continue;
    const folder = resolvePlanFolder(entry.folder, root);
    if (!folder) continue;
    const stored = readJsonQuiet(join(folder, 'execution-bindings.json'));
    if (!isRecord(stored)) continue;
    const storedRec = stored as Rec;
    if (storedRec.project_id !== projectId) continue;
    if (entry.task_id && storedRec.task_id !== entry.task_id) continue;
    matches.push({ session: textOrEmpty(entry.session), folder, stored: storedRec });
  }
  const session = String(taskSessionId ?? '');
  const exact = matches.find((item) => item.session === session);
  if (exact) return exact.stored;
  // A plan left by another session must not pull a fresh direct-test session back onto the plan flow.
  return null;
}

function classifyResultRow(res: Rec): string {
  let detail: Rec = {};
  if (typeof res.detail === 'string') {
    try {
      const parsed: unknown = JSON.parse(res.detail);
      if (isRecord(parsed)) detail = parsed as Rec;
    } catch {
      detail = {};
    }
  } else if (isRecord(res.detail)) {
    detail = res.detail as Rec;
  }
  const failCat = String(detail.category || detail.failure_category || '').trim();
  const isScriptLocatorIssue = detail.non_product_issue === true
    || failCat === 'locator_not_found'
    || failCat === 'entry_not_found'
    || (typeof detail.reason === 'string' && /找不到元素|locator_not_found|entry_not_found/i.test(detail.reason))
    || (Array.isArray(detail.assertions) && detail.assertions.some((a) => isRecord(a) && !(a as Rec).passed && typeof (a as Rec).reason === 'string' && /找不到元素|locator_not_found/i.test(String((a as Rec).reason))));
  if (isScriptLocatorIssue) return 'NotRun';
  if (res.status === 'Fail' || detail.business_status === 'Fail') return 'Fail';
  if (res.status === 'Blocked') return detail.target_started === false ? 'NotRun' : 'Blocked';
  if (res.status === 'Pass') {
    if (detail.execution_only_pass === true || detail.business_status === 'Unverified') return 'NotRun';
    return 'Pass';
  }
  return 'NotRun';
}

function inspectPlanRow(saved: unknown, stored: Rec, selectResults: SqlStatement | null, activeCaseIds: Set<unknown>): { executed: boolean; unpublishedPassed: boolean } {
  const savedRec = isRecord(saved) ? (saved as Rec) : null;
  const sourceRow = savedRec && isRecord(savedRec.source_row) ? (savedRec.source_row as Rec) : null;
  const definition = savedRec && isRecord(savedRec.definition) ? (savedRec.definition as Rec) : null;
  const rowId = sourceRow?.id ?? definition?.id;
  if (!rowId) return { executed: false, unpublishedPassed: false };
  const rowKey = String(rowId);
  const marks = isRecord(stored.manual_marks) ? (stored.manual_marks as Rec) : {};
  const rawMark = marks[rowKey];
  const mark = isRecord(rawMark) ? (rawMark as Rec) : null;
  if (
    mark
    && (!stored.task_id || !mark.task_id || mark.task_id === stored.task_id)
    && (!savedRec?.row_hash || !mark.row_hash || mark.row_hash === savedRec.row_hash)
    && (!savedRec?.design_hash || !mark.design_hash || mark.design_hash === savedRec.design_hash)
  ) {
    const blocked = mark.raw_status === '阻塞' || mark.raw_status === 'Blocked' || mark.status === 'Blocked'
      || (mark.status === '未执行' && Boolean(String(mark.note || '').trim()));
    const decided = ['Pass', 'Fail', '通过', '失败'].includes(textOrEmpty(mark.status));
    return { executed: blocked || decided, unpublishedPassed: false };
  }
  const rowBindings = (Array.isArray(stored.bindings) ? stored.bindings : []).filter((entry): entry is Rec => isRecord(entry)
    && entry.plan_case === rowId
    && (!stored.task_id || !entry.task_id || entry.task_id === stored.task_id)
    && (!savedRec?.row_hash || !entry.row_hash || entry.row_hash === savedRec.row_hash)
    && (!savedRec?.design_hash || !entry.design_hash || entry.design_hash === savedRec.design_hash));
  let executed = false;
  let lastOutcome: { verdict: string; caseId: unknown } | null = null;
  for (const item of rowBindings) {
    if (!item.run_id || !item.case_id || !selectResults) continue;
    const rows = selectResults.all(item.run_id as SQLInputValue, item.case_id as SQLInputValue);
    if (!rows.length) continue;
    const chosen = (rows.find((row) => isRecord(row) && row.status === 'Fail') ?? rows[rows.length - 1]) as Rec | undefined;
    if (!chosen) continue;
    const verdict = classifyResultRow(chosen);
    if (verdict !== 'NotRun') {
      executed = true;
      lastOutcome = { verdict, caseId: item.case_id };
    }
  }
  const unpublishedPassed = Boolean(lastOutcome?.verdict === 'Pass' && !activeCaseIds.has(lastOutcome.caseId));
  return { executed, unpublishedPassed };
}

function parseJsonRec(raw: unknown): Rec {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function querySqliteLifecycleTruth(
  connection: SqlConnection,
  projectId: string | null,
  taskSessionId: string | null,
  activeCaseIds: Set<unknown>,
): {
  designCases: number;
  executedCases: number;
  unpublishedPassed: number;
  unverifiedFrozenCases: number;
  coverageMode: string | null;
  phase: string | null;
} {
  if (!projectId || !bindings.hasTable(connection, 'task_lifecycles')) {
    return { designCases: 0, executedCases: 0, unpublishedPassed: 0, unverifiedFrozenCases: 0, coverageMode: null, phase: null };
  }
  const cleanTask = String(taskSessionId ?? '').trim();
  const candidates = [cleanTask, 'default'].filter(Boolean);
  let row: Rec | undefined;
  for (const sid of candidates) {
    const hit = connection.prepare(
      'SELECT phase, design_version, design_hash, state_json FROM task_lifecycles WHERE project_id = ? AND session_id = ? LIMIT 1',
    ).get(projectId, sid) as Rec | undefined;
    if (hit) {
      row = hit;
      break;
    }
  }
  if (!row) {
    row = connection.prepare(
      'SELECT phase, design_version, design_hash, state_json FROM task_lifecycles WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1',
    ).get(projectId) as Rec | undefined;
  }
  if (!row) {
    return { designCases: 0, executedCases: 0, unpublishedPassed: 0, unverifiedFrozenCases: 0, coverageMode: null, phase: null };
  }
  const state = parseJsonRec(row.state_json);
  const design = parseJsonRec(state.design);
  const cases = Array.isArray(design.cases) ? design.cases.filter(isRecord) : [];
  const verifications = parseJsonRec(state.verifications);
  const lineage = parseJsonRec(design.case_lineage);
  const currentVer = Number(state.design_version ?? row.design_version ?? 0) || 0;
  const currentHash = textOrEmpty(state.design_hash ?? row.design_hash).trim();
  const coverageMode = state.coverage_mode === 'full_coverage' || state.coverage_mode === 'targeted'
    ? state.coverage_mode
    : null;
  const phase = typeof state.phase === 'string'
    ? state.phase
    : (typeof row.phase === 'string' ? row.phase : null);
  const isFrozen = Boolean(currentHash || currentVer > 0 || state.frozen_at);
  if (!cases.length) {
    return { designCases: 0, executedCases: 0, unpublishedPassed: 0, unverifiedFrozenCases: 0, coverageMode, phase };
  }
  let executedCases = 0;
  let unpublishedPassed = 0;
  let unverifiedFrozenCases = 0;
  for (const c of cases) {
    const cid = textOrEmpty(c.case_id ?? c.id).trim();
    if (!cid) continue;
    const ev = parseJsonRec(verifications[cid]);
    const evStatus = textOrEmpty(ev.status).trim().toLowerCase();
    const hasEv = Object.keys(ev).length > 0 && (evStatus === 'pass' || evStatus === 'fail' || evStatus === 'blocked' || ev.cold_replay === true || ev.verified === true);
    const evVer = Number(ev.design_version ?? 0) || 0;
    const evHash = textOrEmpty(ev.design_hash).trim();
    const entryLineage = parseJsonRec(lineage[cid]);
    const requiredMinVer = Number(entryLineage.design_version ?? entryLineage.last_modified_version ?? entryLineage.introduced_version ?? 0) || 0;
    const evVersionFresh = !currentVer
      || (evVer > 0 && evVer === currentVer)
      || (evVer > 0 && requiredMinVer > 0 && evVer >= requiredMinVer && evVer <= currentVer);
    const evHashFresh = !currentHash || !evHash || evHash === currentHash || (requiredMinVer > 0 && evVer >= requiredMinVer && evVer <= currentVer);
    const validFrozenPass = hasEv && (evStatus === 'pass' || ev.cold_replay === true || ev.verified === true) && evVersionFresh && evHashFresh;
    const activeInLibrary = activeCaseIds.has(cid);
    if (hasEv && evVersionFresh && evHashFresh) {
      executedCases += 1;
      if (evStatus === 'pass' && !activeInLibrary) unpublishedPassed += 1;
    } else if (activeInLibrary) {
      executedCases += 1;
    }
    if (isFrozen && !validFrozenPass && !activeInLibrary) {
      unverifiedFrozenCases += 1;
    }
  }
  return {
    designCases: cases.length,
    executedCases,
    unpublishedPassed,
    unverifiedFrozenCases,
    coverageMode,
    phase,
  };
}

function queryEntryLedgerGaps(connection: SqlConnection, projectId: string | null): { unscannedEntries: number; frontierRemaining: number } {
  if (!projectId || !bindings.hasTable(connection, 'inventory_sources')) {
    return { unscannedEntries: 0, frontierRemaining: 0 };
  }
  const row = connection.prepare(
    'SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ? LIMIT 1',
  ).get(projectId, 'src-entry-ledger') as Rec | undefined;
  if (!row) return { unscannedEntries: 0, frontierRemaining: 0 };
  const ledger = parseJsonRec(row.metadata_json);
  const entries = parseJsonRec(ledger.entries);
  const scanned = parseJsonRec(ledger.scanned);
  const statuses = parseJsonRec(ledger.statuses);
  let unscannedEntries = 0;
  for (const pathname of Object.keys(entries)) {
    if (scanned[pathname]) continue;
    const st = parseJsonRec(statuses[pathname]);
    const stName = textOrEmpty(st.status).toLowerCase();
    if (stName === 'unreachable' || stName === 'error' || stName === 'external' || stName === 'duplicate' || stName === 'scanned') {
      continue;
    }
    unscannedEntries += 1;
  }
  const frontierQueue = Array.isArray(ledger.frontier_queue) ? ledger.frontier_queue.length : 0;
  const truncatedCount = Number(ledger.truncated_count ?? 0) || 0;
  return {
    unscannedEntries,
    frontierRemaining: frontierQueue + Math.max(0, truncatedCount),
  };
}

function queryScopeOpenCount(projectId: string | null, hostSessionId: string, taskSessionId: string, root: string): number {
  if (!projectId) return 0;
  const keys = [
    ...(hostSessionId || taskSessionId ? [testScope.taskKey(projectId, hostSessionId, taskSessionId)] : []),
    projectId,
  ];
  for (const key of keys) {
    try {
      const scoped = testScope.readScope(key, { root });
      if (!scoped?.items?.length) continue;
      const progress = testScope.scopeProgress(scoped);
      if (progress && typeof progress.total === 'number' && typeof progress.done === 'number') {
        return Math.max(0, progress.total - progress.done);
      }
      return scoped.items.filter((item) => !item.done && !item.out_of_scope).length;
    } catch { /* ignore */ }
  }
  return 0;
}

function queryDesignProgress(connection: SqlConnection, projectId: string | null, taskSessionId: string | null, activeCaseIds: Set<unknown>, root: string) {
  const lcTruth = querySqliteLifecycleTruth(connection, projectId, taskSessionId, activeCaseIds);
  const stored = findRegisteredPlan(projectId, taskSessionId, root);
  const rows = Array.isArray(stored?.rows) ? stored.rows : [];
  if (!stored || !rows.length) {
    return {
      designCases: lcTruth.designCases,
      executedCases: lcTruth.executedCases,
      unpublishedPassed: lcTruth.unpublishedPassed,
      unverifiedFrozenCases: lcTruth.unverifiedFrozenCases,
      coverageMode: lcTruth.coverageMode,
    };
  }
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
  return {
    designCases: Math.max(rows.length, lcTruth.designCases),
    executedCases: rows.length >= lcTruth.designCases ? executedCases : lcTruth.executedCases,
    unpublishedPassed: Math.max(unpublishedPassed, lcTruth.unpublishedPassed),
    unverifiedFrozenCases: lcTruth.unverifiedFrozenCases,
    coverageMode: lcTruth.coverageMode,
  };
}

function matchesDraftScope(parsed: unknown, hostSessionId: string, projectId: string | null, taskSessionId: string, isDefaultName: boolean, agentId = ''): parsed is Rec {
  if (!isRecord(parsed)) return false;
  const rec = parsed as Rec;
  if (projectId && rec.project_id && rec.project_id !== projectId) return false;
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  const draftAgent = typeof rec.agent_id === 'string' ? rec.agent_id.trim() : '';
  if (cleanAgent && cleanAgent !== 'main') {
    if (draftAgent && draftAgent !== cleanAgent) return false;
    if (!draftAgent && !isDefaultName) return false;
  } else if (draftAgent && draftAgent !== 'main') {
    return false;
  }
  const hostOk = Boolean(hostSessionId)
    && (rec.host_session_id === hostSessionId || (isDefaultName && !rec.host_session_id));
  const taskOk = Boolean(taskSessionId)
    && rec.task_session_id === taskSessionId
    && (!hostSessionId || !rec.host_session_id || rec.host_session_id === hostSessionId);
  return hostOk || taskOk;
}

function readDraftSummary(hostSessionId: string, projectId: string | null, taskSessionId: string, root: string, agentId = '') {
  const dir = join(paths.localPath(root), 'browser-drafts');
  if ((!hostSessionId && !taskSessionId) || !isDirectory(dir)) return { unverifiedWrites: 0, blocker: null as unknown };
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  const defaults = hostSessionId
    ? (cleanAgent && cleanAgent !== 'main'
      ? new Set([`dsh-${shortSha256(JSON.stringify([hostSessionId, cleanAgent]))}.json`])
      : new Set([
        `dsh-${shortSha256(JSON.stringify(hostSessionId))}.json`,
        `dsh-${shortSha256(String(hostSessionId))}.json`,
      ]))
    : new Set<string>();
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    files = [];
  }
  const matched: Rec[] = [];
  for (const name of files) {
    const parsed = readJsonQuiet(join(dir, name));
    if (matchesDraftScope(parsed, hostSessionId, projectId, taskSessionId, defaults.has(name), cleanAgent)) {
      matched.push(parsed);
    }
  }
  if (!matched.length) return { unverifiedWrites: 0, blocker: null as unknown };
  matched.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  const latest = matched[0] ?? {};
  const latestWrites = Math.max(0, Number(latest.write_ops ?? 0) || 0);
  if (hasBlocker(latest.blocker)) return { unverifiedWrites: latestWrites, blocker: latest.blocker };
  const activeWithWrites = matched.find((d) => !hasBlocker(d.blocker) && Number(d.write_ops ?? 0) > 0);
  if (activeWithWrites) return { unverifiedWrites: Number(activeWithWrites.write_ops), blocker: null as unknown };
  return { unverifiedWrites: 0, blocker: null as unknown };
}

function hasActiveRecording(projectId: string | null, taskSessionId: string, hostSessionId: string, root: string): boolean {
  const localDir = paths.localPath(root);
  const candidates: Array<{ file: string; scoped: boolean }> = [];
  if (taskSessionId) {
    candidates.push({
      file: join(localDir, 'recordings', shortSha256(String(taskSessionId), 32), 'recording.json'),
      scoped: true,
    });
  }
  if (hostSessionId) {
    candidates.push({
      file: join(localDir, 'recordings', shortSha256(String(hostSessionId), 32), 'recording.json'),
      scoped: true,
    });
  }
  candidates.push({ file: join(localDir, 'recording.json'), scoped: false });
  for (const { file, scoped } of candidates) {
    const rec = readJsonQuiet(file);
    if (!isRecord(rec)) continue;
    const obj = rec as Rec;
    if (obj.setup_status === 'interrupted') continue;
    if (projectId && obj.project_id && obj.project_id !== projectId) continue;
    if (!scoped && obj.session_id && obj.session_id !== taskSessionId && obj.session_id !== hostSessionId) continue;
    return true;
  }
  return false;
}

export function projectSummary(connection: SqlConnection, binding: BindingLike | null, hostSessionId: string, root = paths.workspace(), agentId = '') {
  const projectId = binding?.project_id || null;
  const taskSessionId = binding?.task_session_id || '';
  const { publishedCases, activeCaseIds } = queryPublishedCases(connection, projectId);
  const { designCases, executedCases, unpublishedPassed, unverifiedFrozenCases, coverageMode } = queryDesignProgress(
    connection,
    projectId,
    taskSessionId,
    activeCaseIds,
    root,
  );
  const { unscannedEntries, frontierRemaining } = queryEntryLedgerGaps(connection, projectId);
  const scopeOpen = queryScopeOpenCount(projectId, hostSessionId, taskSessionId, root);
  const { unverifiedWrites, blocker } = readDraftSummary(hostSessionId, projectId, taskSessionId, root, agentId);
  const activeRecording = hasActiveRecording(projectId, taskSessionId, hostSessionId, root);
  const stagedCases = projectId
    ? candidatePublication.listPendingStaged(projectId, root).reduce((sum, task) => sum + (Array.isArray(task.cases) ? task.cases.length : 0), 0)
    : 0;
  const fullCoveragePassed = coverageMode === 'full_coverage'
    ? (unscannedEntries === 0 && frontierRemaining === 0 && unverifiedFrozenCases === 0 && scopeOpen === 0 && (designCases === 0 || executedCases >= designCases))
    : null;
  const metrics = {
    design_cases: designCases,
    executed_cases: executedCases,
    published_cases: publishedCases,
    staged_cases: stagedCases,
    unpublished_passed: unpublishedPassed,
    unverified_writes: unverifiedWrites,
    active_recording: activeRecording,
    unscanned_entries: unscannedEntries,
    frontier_remaining: frontierRemaining,
    unverified_frozen_cases: unverifiedFrozenCases,
    scope_open: scopeOpen,
    ...(coverageMode ? { coverage_mode: coverageMode } : {}),
    ...(fullCoveragePassed !== null ? { full_coverage_passed: fullCoveragePassed } : {}),
    blocker: hasBlocker(blocker) ? blocker : null,
  };
  return { ...metrics, ...computeGate(metrics) };
}

interface WorkflowProjection extends Rec {
  workflow_id: unknown;
  cycle_id: unknown;
  missing?: boolean;
  stale_cycle?: boolean;
  counts?: Record<string, number>;
}
interface RunCountsResult {
  states: Record<string, number>;
  newest?: unknown;
  done?: unknown;
  cancel?: unknown;
  deleting?: unknown;
}
interface ListRunsResult {
  items: Rec[];
  page: Rec;
  association: string;
}

function projectWorkflow(connection: SqlConnection, binding: BindingLike, helpers: HostHelpers): WorkflowProjection | null {
  const workflowId = binding.workflow_id;
  if (!workflowId) return null;
  const row = bindings.hasTable(connection, 'workflow_runtime')
    ? connection.prepare('SELECT * FROM workflow_runtime WHERE id = ?').get(workflowId)
    : null;
  if (!row) return { workflow_id: workflowId, cycle_id: binding.cycle_id, missing: true };
  const flow = { ...row };
  const states = connection.prepare('SELECT state,COUNT(*) n FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? GROUP BY state')
    .all(workflowId, binding.cycle_id ?? null);
  const phase = connection.prepare(
    "SELECT phase FROM workflow_items WHERE workflow_id = ? AND cycle_id = ? AND state IN ('ready','leased','publishing','waiting_execution','recovering') ORDER BY sequence LIMIT 1",
  ).get(workflowId, binding.cycle_id ?? null);
  const stale = binding.cycle_id !== flow.cycle_id;
  const counts: Record<string, number> = Object.fromEntries(states.map((r) => [String(r.state), Number(r.n ?? 0)]));
  const value: WorkflowProjection = {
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

function runScope(connection: SqlConnection, binding: BindingLike): [string, unknown[], string] {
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

function runCounts(connection: SqlConnection, where: string, parameters: unknown[]): RunCountsResult {
  const sqlParams = parameters as SQLInputValue[];
  const rows = connection.prepare(`SELECT status,COUNT(*) n FROM runs r WHERE ${where} GROUP BY status`).all(...sqlParams);
  const states: Record<string, number> = Object.fromEntries(rows.map((r) => [String(r.status), Number(r.n ?? 0)]));
  const progress = connection.prepare(
    `SELECT MAX(r.rowid) newest,COALESCE(SUM(done),0) done,COALESCE(SUM(cancel),0) cancel,COALESCE(SUM(delete_requested),0) deleting FROM runs r WHERE ${where}`,
  ).get(...sqlParams);
  return { ...progress, states };
}

function runView(row: Rec, connection: SqlConnection, helpers: HostHelpers): Rec {
  const projected = helpers.taskState?.runValues
    ? helpers.taskState.runValues({ ...row }, { connection })
    : { ...row, state_counts: {}, state: { status: row.status } };
  const fields = [
    'id', 'project_id', 'family', 'task_id', 'status', 'total', 'done', 'passed', 'failed', 'not_run',
    'state_counts', 'state', 'current', 'reason', 'cancel', 'delete_requested', 'deletion_error',
    'created_at', 'started_at', 'finished_at', 'session_id',
  ];
  const value: Rec = Object.fromEntries(fields.map((k) => [k, projected[k]]));
  const reason = textOrEmpty(value.reason);
  value.can_cancel = ACTIVE.includes(String(value.status)) && !value.delete_requested;
  value.updated_at = value.finished_at || value.started_at || value.created_at;
  value.reason = reason.slice(0, 600);
  value.reason_truncated = reason.length > 600;
  value.read_url = `/api/runs/${encodeURIComponent(textOrEmpty(value.id))}`;
  return value;
}

function listRuns(
  connection: SqlConnection,
  binding: BindingLike,
  { limit, cursor }: { limit: number; cursor: string | null },
  helpers: HostHelpers,
): [ListRunsResult, RunCountsResult] {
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
  ).all(...(parameters as SQLInputValue[]), limit, offset);
  const items = rows.map((r) => runView(r, connection, helpers));
  const total = Object.values(counts.states).reduce((a, b) => a + b, 0);
  const page = bindings.pageInfo(total, items.length, limit, offset, rev, query);
  return [{ items, page: { ...page, consistency: 'live' }, association: source }, counts];
}

function pendingSummary(connection: SqlConnection, binding: BindingLike, workflow: WorkflowProjection | null, counts: RunCountsResult) {
  let operations = 0;
  if (binding.workflow_id && bindings.hasTable(connection, 'workflow_operations')) {
    const opRow = connection.prepare(
      "SELECT COUNT(*) AS n FROM workflow_operations o JOIN workflow_items i ON i.id=o.item_id WHERE i.workflow_id=? AND i.cycle_id=? AND o.side_effect=1 AND o.state IN ('intended','unknown')",
    ).get(binding.workflow_id, binding.cycle_id ?? null);
    operations = Number(opRow?.n ?? 0);
  }
  const itemCounts = workflow?.counts ?? {};
  return {
    runs: ACTIVE.reduce((sum, s) => sum + (counts.states[s] ?? 0), 0),
    deletions: counts.deleting ?? 0,
    workflow_items: OPEN_ITEMS.reduce((sum, s) => sum + (itemCounts[s] ?? 0), 0),
    uncertain_operations: operations,
  };
}

function projectReport(
  reportId: string,
  { run = null, root = paths.workspace() }: { run?: Rec | null; root?: string } = {},
  helpers: HostHelpers = {},
): Rec {
  const result: Rec = {
    report_id: reportId,
    receipt_status: 'not_generated',
    verification: 'not_checked',
    read_url: `/api/task-reports/${encodeURIComponent(reportId)}`,
  };
  if (run?.delete_requested) return { ...result, receipt_status: 'deleting' };
  if (!helpers.reportLocations || !helpers.taskState?.report) return result;
  const reportLocations = helpers.reportLocations;
  const taskStateReport = helpers.taskState.report;
  try {
    const folder = paths.withWorkspace(root, () => reportLocations.folder(reportId));
    if (!isInside(root, `${folder}/receipt.json`)) {
      return { ...result, receipt_status: 'unavailable', error: '报告路径不属于当前工作区' };
    }
  } catch {
    return { ...result, receipt_status: 'unavailable', error: '现有报告位置无法读取' };
  }
  const receipt = paths.withWorkspace(root, () => taskStateReport(reportId, { runRow: run }));
  if (receipt.status === 'not_generated') return result;
  if (!isRecord(receipt) || receipt.report_id !== reportId) {
    return { ...result, receipt_status: 'unavailable', error: '现有报告收据身份不匹配' };
  }
  result.receipt_status = receipt.status ?? 'unavailable';
  for (const key of ['kind', 'task_id', 'generated_at', 'updated_at', 'source_hash', 'error', 'retryable']) {
    if (Object.hasOwn(receipt, key)) result[key] = receipt[key];
  }
  const artifacts: Rec[] = [];
  for (const [kind, prefix] of [['excel', ''], ['markdown', 'markdown_'], ['bugs', 'bugs_']] as const) {
    if (receipt[kind]) {
      artifacts.push({
        format: kind,
        declared_sha256: receipt[`${prefix}sha256`],
        declared_size: receipt[`${prefix}size`],
        download_url: `${String(result.read_url)}/${kind}`,
      });
    }
  }
  result.artifacts = artifacts;
  result.verification = receipt.status === 'ready' ? 'verified' : receipt.status === 'failed' ? 'invalid' : 'not_checked';
  return result;
}

function buildReferences(binding: BindingLike, workflow: WorkflowProjection | null, runs: ListRunsResult): Rec {
  const refs: Rec = {
    runs: runs.items.map((r) => ({
      run_id: r.id,
      read_url: r.read_url,
      cancel_url: `/api/runs/${encodeURIComponent(textOrEmpty(r.id))}/cancel`,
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
      read_url: `/api/workflows/${encodeURIComponent(textOrEmpty(workflow.workflow_id))}/read`,
      next_requires_current_cycle: Boolean(workflow.stale_cycle),
    };
  }
  return refs;
}

function emptyResult(bindingPage: unknown, selected: unknown): Rec {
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

interface ReadOptions {
  bindingId?: string | null;
  limit?: number;
  cursor?: string | null;
  runsLimit?: number;
  runsCursor?: string | null;
  revisionOnly?: boolean;
  agentId?: string;
  root?: string;
  deps?: HostHelpers | null;
}

export async function read(host: string, hostSessionId: string, {
  bindingId = null, limit = 20, cursor = null, runsLimit = 10, runsCursor = null, revisionOnly = false,
  agentId = '', root = paths.workspace(), deps = null,
}: ReadOptions = {}) {
  bindings.identity(host, hostSessionId);
  let helpers: HostHelpers;
  if (deps) {
    helpers = deps;
  } else {
    const [taskState, reportLocations, taskReports] = await Promise.all([
      import('./task-state.mts').catch(() => null),
      import('./report-locations.mts').catch(() => null),
      import('./task-reports.mts').catch(() => null),
    ]);
    helpers = {
      taskState: taskState as HostHelpers['taskState'],
      reportLocations: reportLocations as HostHelpers['reportLocations'],
      taskReports: taskReports as HostHelpers['taskReports'],
    };
  }
  return bindings.withSnapshot((connection) => paths.withWorkspace(root, () => {
    const rev = helpers.taskState?.revision ? helpers.taskState.revision() : 0;
    if (revisionOnly) {
      if (bindingId !== null) bindings.binding(connection as SqlConnection, host, hostSessionId, bindingId);
      return { host_session_id: hostSessionId, state_revision: rev };
    }
    const page = bindings.bindingPage(connection as SqlConnection, host, hostSessionId, { limit, cursor: (cursor ?? undefined) as null | undefined });
    const selected = bindings.selection(connection as SqlConnection, host, hostSessionId);
    const target = bindingId !== null ? bindingId : selected.binding_id;
    const result = emptyResult(page, selected);
    if (target !== null) {
      const value = bindings.binding(connection as SqlConnection, host, hostSessionId, target) as BindingLike;
      const workflow = projectWorkflow(connection as SqlConnection, value, helpers);
      const [runs, counts] = listRuns(connection as SqlConnection, value, { limit: runsLimit, cursor: runsCursor }, helpers);
      const reports = helpers.reportLocations && helpers.taskState
        ? runs.items.map((r) => projectReport(`run_${textOrEmpty(r.id)}`, { run: r, root }, helpers))
        : [];
      if (workflow && helpers.taskReports && helpers.reportLocations && helpers.taskState) {
        reports.unshift(projectReport(helpers.taskReports.workflowReportId(value.workflow_id, value.cycle_id, { connection: connection as SqlConnection }), { root }, helpers));
      }
      if (helpers.reportLocations && helpers.taskState && value.project_id) {
        const storedPlan = findRegisteredPlan(value.project_id, value.task_session_id ?? null, root);
        const designReportId = typeof storedPlan?.report_id === 'string' && storedPlan.report_id.startsWith('design_')
          ? storedPlan.report_id
          : '';
        if (designReportId && !reports.some((r) => r.report_id === designReportId)) {
          reports.unshift(projectReport(designReportId, { root }, helpers));
        }
      }
      let status = workflow?.stale_cycle ? 'stale_cycle' : 'bound';
      const runsPage = runs.page;
      if (workflow?.missing || (value.run_id && !runsPage.total)) status = 'reference_missing';
      Object.assign(result, {
        status,
        binding: value,
        workflow,
        runs,
        pending: pendingSummary(connection!, value, workflow, counts),
        reports,
        refs: buildReferences(value, workflow, runs),
        summary: projectSummary(connection!, value, hostSessionId, root, agentId),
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
    } else if (connection) {
      const unboundSummary = projectSummary(connection, null, hostSessionId, root, agentId);
      if (unboundSummary.gate !== 'READ_ONLY') result.summary = unboundSummary;
    }
    return { ...result, context_revision: paging.revision(result), state_revision: rev };
  }), root);
}
