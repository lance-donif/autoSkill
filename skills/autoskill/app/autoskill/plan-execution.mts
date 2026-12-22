// Bind complete design rows to frozen candidates and exact runs without requiring publication.
import { textOrEmpty } from './core/text.mts';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as candidatePublication from './candidate-publication-core.mts';
import * as dataRefs from './data-refs.mts';
import { now, one, rows as queryRows } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { canonicalPath, hexId, isDirectory, isFile, isRecord, readJsonStrict } from './files.mts';
import { withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import * as planCoverage from './plan-coverage.mts';
import * as planSchema from './plan-schema.mts';
import * as planSheet from './plan-sheet.mts';
import * as projects from './projects.mts';
import { sessionId } from './task-context.mts';
import * as taskReportData from './task-report-data.mts';
import * as taskReports from './task-reports.mts';
import * as taskState from './task-state.mts';
import { registerPlanExecutionEvidence } from './plan-coverage.mts';

type PlanShowFn = (options?: { recording?: boolean; root?: string }) => Record<string, unknown>;
let planShowFn: PlanShowFn | null = null;

export function registerPlanShow(fn: PlanShowFn): void {
  planShowFn = fn;
}

const plan = {
  COLUMNS: planSchema.COLUMNS,
  STATUS: planSchema.STATUS,
  _source_hash: planSchema._source_hash,
  computeDesignHash: planSchema.computeDesignHash,
  normalizePriority: planSchema.normalizePriority,
  splitReplayRef: planSchema.splitReplayRef,
  _current_cases: planSheet._current_cases,
  _file: planSheet._file,
  _find: planSheet._find,
  _folder: planSheet._folder,
  _open: planSheet._open,
  _save: planSheet._save,
  _set_text_cell: planSheet._set_text_cell,
  evaluateSavedCoverage: planCoverage.evaluateSavedCoverage,
  show: (options?: { recording?: boolean; root?: string }): Record<string, unknown> => {
    if (!planShowFn) throw new Error('plan.show has not been registered with plan-execution');
    return planShowFn(options);
  },
};

export const _folder = dataRefs.resolvePlanPath;
export const _reference = dataRefs.storePlanReference;

export function _file(root = workspace()) {
  return join(plan._folder(root), 'execution-bindings.json');
}

type Rec = Record<string, unknown>;
interface PlanBinding extends Rec {
  task_id?: string;
  plan_case?: string;
  row_hash?: string;
  design_hash?: string;
  design_version?: unknown;
  plan_design_hash?: unknown;
  candidate_id?: string | null;
  case_id?: string;
  candidate_hash?: string;
  candidate?: Rec;
  run_id?: string | null;
  linked_existing?: boolean;
  last_result?: Rec | null;
}
interface PlanSavedRow {
  definition: Rec & { id: string };
  source_row: Rec;
  row_hash: string;
  design_hash: string;
}
interface PlanStore extends Rec {
  task_id: string;
  project_id: string;
  session?: string;
  requirement?: string;
  design_version?: unknown;
  design_hash?: string;
  source_doc_hash?: string | null;
  content_hash?: string;
  project?: Rec;
  delivery_excel?: string;
  initial_excel?: string;
  report_id?: string;
  initial_report_id?: string;
  bindings: PlanBinding[];
  manual_marks?: Record<string, Rec>;
  rows: PlanSavedRow[];
}
interface RegisteredPlanEntry extends Rec {
  project_id: string;
  session: string;
  task_id: string;
  folder: string;
  updated_at?: string;
}
interface CodedError extends Error {
  code?: string;
}

const _readCache = new Map<string, { mtimeMs: number; size: number; value: PlanStore }>();

export function _read({ root = workspace() } = {}): PlanStore | null {
  const file = _file(root);
  taskState._watch(file);
  try {
    if (!isFile(file)) {
      _readCache.delete(file);
      return null;
    }
    const st = statSync(file);
    const hit = _readCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = readJsonStrict(file) as PlanStore;
    _readCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    _readCache.delete(file);
    return null;
  }
}

export function _task_file(taskId: unknown, { root = workspace() } = {}): string {
  if (typeof taskId !== 'string' || !/^plan-[0-9a-f]{32}$/.test(taskId)) {
    throw new Error('设计任务标识无效，未写入其他任务');
  }
  return join(plan._folder(root), 'execution-tasks', taskId, 'bindings.json');
}

export function compactBindings(value: unknown, keep = 2): unknown {
  if (!isRecord(value)) return value;
  const rec = value as Rec;
  if (!Array.isArray(rec.bindings)) return value;
  const rows = Array.isArray(rec.rows) ? (rec.rows as Rec[]) : [];
  const validIds = new Set(
    rows.map((row) => {
      const def = isRecord(row?.definition) ? (row.definition as Rec) : null;
      const src = isRecord(row?.source_row) ? (row.source_row as Rec) : null;
      return def?.id ?? src?.id;
    }).filter(Boolean),
  );
  const kept: unknown[] = [];
  const counts = new Map<unknown, number>();
  for (let index = rec.bindings.length - 1; index >= 0; index -= 1) {
    const binding = rec.bindings[index];
    if (!isRecord(binding)) continue;
    if (validIds.size && !validIds.has(binding.plan_case)) continue;
    const count = counts.get(binding.plan_case) ?? 0;
    if (count >= keep) continue;
    counts.set(binding.plan_case, count + 1);
    kept.push(binding);
  }
  rec.bindings = kept.reverse();
  return value;
}

export function _save(value: PlanStore, { root = workspace() } = {}): void {
  compactBindings(value);
  const taskFile = _task_file(value.task_id, { root });
  executionInputs.writeJson(taskFile, value);
  _readCache.delete(taskFile);
  const current = _read({ root });
  if (current && current.task_id === value.task_id) {
    const mainFile = _file(root);
    executionInputs.writeJson(mainFile, value);
    _readCache.delete(mainFile);
  }
}

function taskBindingFiles(root = workspace()): string[] {
  const dir = join(plan._folder(root), 'execution-tasks');
  if (!isDirectory(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, entry.name, 'bindings.json');
    if (isFile(candidate)) files.push(candidate);
  }
  return files;
}

export function forRun(runId: string, { root = workspace() } = {}): PlanStore | null {
  for (const file of taskBindingFiles(root)) {
    const value = readJsonStrict(file) as PlanStore;
    if (value.bindings.some((entry) => entry.task_id === value.task_id && entry.run_id === runId)) {
      return value;
    }
  }
  return null;
}

export function syncOriginal(runId: string, { root = workspace() } = {}) {
  const original = forRun(runId, { root });
  if (original) {
    return {
      updated: 0,
      archived_task: true,
      note: '只回填此运行原设计任务的正式 Excel；当前任务保持不变',
      ...publish(original, { root }),
    };
  }
  return { updated: 0, note: '此运行没有绑定到当前设计任务，未回填其他任务结果' };
}

function registryPath(root = workspace()): string {
  return join(localPath(root), 'case-plans', 'registered.json');
}

export function register(value: PlanStore, { root = workspace() } = {}): void {
  withNamedLock('case-plans', 'registered', () => {
    const file = registryPath(root);
    const rows = isFile(file) ? (readJsonStrict(file) as RegisteredPlanEntry[]) : [];
    const entry: RegisteredPlanEntry = {
      project_id: value.project_id,
      session: String(value.session ?? ''),
      task_id: value.task_id,
      folder: _reference(plan._folder(root), root),
      updated_at: now(),
    };
    const filtered = rows.filter((row) => row.project_id !== entry.project_id || row.session !== entry.session);
    executionInputs.writeJson(file, [...filtered, entry]);
  }, root);
}

export const DEFAULT_SESSION_SENTINEL = '__default__';

export function registered(projectId: string, session = '', { root = workspace() } = {}): [RegisteredPlanEntry | null, RegisteredPlanEntry[]] {
  const file = registryPath(root);
  taskState._watch(file);
  const values = isFile(file) ? (readJsonStrict(file) as RegisteredPlanEntry[]) : [];
  const matches: RegisteredPlanEntry[] = [];
  for (const value of [...values].reverse()) {
    const folder = _folder(value.folder, root);
    const bindingFile = join(folder, 'execution-bindings.json');
    if (value.project_id !== projectId || !isFile(bindingFile)) continue;
    const stored = readJsonStrict(bindingFile) as PlanStore;
    if (stored.task_id === value.task_id && stored.project_id === projectId) {
      matches.push({ ...value, folder });
    }
  }
  let chosen: RegisteredPlanEntry | null;
  if (session === DEFAULT_SESSION_SENTINEL) {
    chosen = matches.find((v) => v.session === '') ?? null;
  } else if (session) {
    chosen = matches.find((v) => v.session === session) ?? null;
  } else {
    chosen = matches[0] ?? null;
  }
  return [chosen, matches];
}

interface RetestOptions {
  taskId?: string | null;
  task_id?: string | null;
  requirement?: string | null;
  caseIds?: string[] | null;
  case_ids?: string[] | null;
  root?: string;
}

export function retest(projectId: string, options: RetestOptions = {}) {
  const taskId = options.taskId ?? options.task_id ?? null;
  const requirement = options.requirement ?? null;
  const caseIds = options.caseIds ?? options.case_ids ?? null;
  const root = options.root ?? workspace();
  if (taskId && (!taskId.startsWith('plan-') || !taskId.slice(5) || /[^0-9a-f]/.test(taskId.slice(5)))) {
    throw new Error('任务编号格式无效');
  }
  const [, sessions] = registered(projectId, '', { root });
  const matches: PlanStore[] = [];
  for (const entry of sessions) {
    const folder = entry.folder;
    let value = readJsonStrict(join(folder, 'execution-bindings.json')) as PlanStore;
    if (taskId && value.task_id !== taskId) {
      const archived = join(folder, 'execution-tasks', taskId, 'bindings.json');
      if (!isFile(archived)) continue;
      value = readJsonStrict(archived) as PlanStore;
    }
    if (value.project_id !== projectId || (taskId && value.task_id !== taskId)) continue;
    if (requirement && requirement.trim().toLowerCase() !== (value.requirement || '').trim().toLowerCase()) continue;
    matches.push(value);
  }
  const choices = matches.map((v) => ({
    task_id: v.task_id,
    session: v.session,
    requirement: v.requirement || '',
  }));
  if (matches.length !== 1) return { project_id: projectId, task: null, matches: choices };
  const value = matches[0] as PlanStore;
  const retryList: Rec[] = [];
  const replay: string[] = [];
  const unrecorded: Rec[] = [];
  const pending = new Set<string>();
  const assets = new Set(projects.cases(projectId, { root }).map((c: Rec) => textOrEmpty(c.id)));
  for (const entry of value.rows) {
    const { source_row: row, definition } = entry;
    const cid = textOrEmpty(row.id);
    const latest = [...matchingBindings(value, row)].reverse().find((b) => b.run_id) ?? null;
    const item = latest ? buildItem(latest, definition, root) : unexecutedItem(row, definition);
    const verdict = taskReportData.observationVerdict(item as Parameters<typeof taskReportData.observationVerdict>[0]);
    if (verdict === 'Pass' && item.evidence_valid) {
      if (latest?.case_id && assets.has(latest.case_id)) replay.push(latest.case_id);
      else {
        unrecorded.push({ plan_case: cid, status: 'Unverified', reason: '原通过脚本已不在用例库' });
      }
      continue;
    }
    pending.add(cid);
    if (caseIds !== null && !caseIds.includes(cid)) continue;
    if (latest?.candidate_id) retryList.push({ plan_case: cid, candidate_id: latest.candidate_id, case_id: latest.case_id });
    else {
      unrecorded.push({ plan_case: cid, status: verdict });
    }
  }
  if (caseIds?.some((id) => !pending.has(id))) {
    throw new Error('指定编号必须是原任务中未通过的设计用例');
  }
  return {
    project_id: projectId,
    task: choices[0],
    retry: retryList,
    replay_case_ids: [...new Set(replay)],
    needs_recording: unrecorded,
    previous_report_id: value.report_id,
  };
}

export function existingDelivery(
  projectId: string,
  items: unknown,
  sourceDocHash: string | null = null,
  { requirement = null, root = workspace() }: { requirement?: string | null; root?: string } = {},
): PlanStore | null {
  const [chosen] = registered(projectId, String(sessionId() || ''), { root });
  if (!chosen || !sourceDocHash) return null;
  const value = _read({ root });
  if (
    !value
    || value.task_id !== chosen.task_id
    || value.project_id !== projectId
    || value.source_doc_hash !== sourceDocHash
    || value.content_hash !== executionInputs.contentHash(items)
  ) {
    return null;
  }
  if (requirement !== null && (value.requirement || '') !== requirement.trim()) return null;
  return value;
}

function buildDefinition(item: Rec, number: number): Rec & { id: string } {
  const identity = String(item.id || `TC-${String(number).padStart(3, '0')}`);
  const docFields = [
    'description', 'preconditions', 'steps', 'expected', 'source',
    'business_path', 'prefix', 'author', 'remarks', 'needs_reverify', 'reverify_reason',
  ];
  const document: Rec = {};
  for (const key of docFields) {
    if (item[key]) document[key] = structuredClone(item[key]);
  }
  if (!document.description) document.description = item.title;
  const priority = plan.normalizePriority(item.priority);
  document.priority = priority;
  const out: Rec = {};
  const excluded = new Set(['status', 'note', 'replay', 'execution_source']);
  for (const [k, v] of Object.entries(item)) {
    if (!excluded.has(k)) out[k] = structuredClone(v);
  }
  return {
    ...out,
    id: identity,
    kind: 'scenario',
    module: item.module || '未分组',
    priority,
    extensions: { test_case_document: document },
  };
}

export function _design_hash(row: Rec): string {
  const fields = [...plan.COLUMNS.slice(0, 8).map(([k]) => k ?? ''), 'description', 'requirement_ids', 'source', 'business_path'];
  const picked: Rec = {};
  for (const key of fields) {
    picked[key] = row[key] ?? null;
  }
  return executionInputs.contentHash(picked);
}

export function executionSources(rows: Rec[], { root = workspace() } = {}): Record<string, Rec> {
  const value = _read({ root });
  if (!value) return {};
  const original = new Map(value.rows.map((saved) => [saved.definition.id, saved]));
  const out: Record<string, Rec> = {};
  for (const row of rows) {
    const rid = textOrEmpty(row.id);
    const saved = original.get(rid);
    if (saved && _design_hash(row) === saved.design_hash) {
      out[rid] = {
        kind: 'case_plan',
        file: plan._file(root),
        case_id: row.id,
        task_id: value.task_id,
        business_row_hash: plan._source_hash(row),
        ...(value.design_version != null ? { design_version: value.design_version } : {}),
        ...(value.design_hash ? { plan_design_hash: value.design_hash } : {}),
        ...(row.source ? { upstream: structuredClone(row.source) } : {}),
      };
    }
  }
  return out;
}

interface InitializeOptions {
  taskId?: string | null;
  sourceDocHash?: string | null;
  requirement?: string | null;
  designVersion?: unknown;
  designHash?: string | null;
  root?: string;
}

export function initialize(projectId: string, info: Rec, items: Rec[], destination: string, options: InitializeOptions = {}) {
  const {
    taskId = null, sourceDocHash = null, requirement = null,
    designVersion = null, designHash = null, root = workspace(),
  } = options;
  const tid = taskId || hexId('plan-');
  const destStr = String(destination);
  const dotIdx = destStr.lastIndexOf('.');
  const stem = dotIdx === -1 ? destStr : destStr.slice(0, dotIdx);
  const initial = `${stem}-initial-${tid.slice(-8)}.xlsx`;
  const current: Record<string, Rec> = Object.fromEntries((plan.show({ root }).cases as Rec[]).map((r) => [String(r.id), r]));
  const cleanReq = typeof requirement === 'string' && requirement.trim() ? requirement.trim() : '';
  const value: PlanStore = {
    schema: 1,
    task_id: tid,
    project_id: projectId,
    session: String(sessionId() || ''),
    requirement: cleanReq,
    content_hash: executionInputs.contentHash(items),
    design_version: designVersion ?? 1,
    design_hash: designHash || plan.computeDesignHash(items),
    source_doc_hash: sourceDocHash,
    project: { id: projectId, name: info.name, base_url: info.base_url },
    delivery_excel: _reference(destination, root),
    initial_excel: _reference(initial, root),
    bindings: [],
    manual_marks: {},
    rows: items.map((item, idx) => {
      const id = String(item.id || `TC-${String(idx + 1).padStart(3, '0')}`);
      const row = current[id] ?? {};
      return {
        definition: buildDefinition(item, idx + 1),
        source_row: row,
        row_hash: plan._source_hash(row),
        design_hash: _design_hash(row),
      };
    }),
  };
  executionInputs.writeJson(_file(root), value);
  _save(value, { root });
  register(value, { root });
  return publish(value, { initial, root });
}

const STATUS_ZH_TO_EN: Readonly<Record<string, string>> = Object.freeze({ 通过: 'Pass', 失败: 'Fail', 未执行: 'NotRun', 阻塞: 'NotRun', Pass: 'Pass', Fail: 'Fail', NotRun: 'NotRun', Blocked: 'NotRun' });

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | null {
  return error instanceof Error && 'code' in error && typeof (error as CodedError).code === 'string'
    ? ((error as CodedError).code ?? null)
    : null;
}

function manualMarkForRow(value: PlanStore | null | undefined, row: Rec): Rec | null {
  const marks = value?.manual_marks;
  const mark = marks ? marks[String(row.id)] : undefined;
  if (!mark || !value || mark.task_id !== value.task_id) return null;
  return mark.row_hash === plan._source_hash(row) && mark.design_hash === _design_hash(row) ? mark : null;
}

function buildManualMarkItem(mark: Rec, definition: Rec): Rec {
  const isBlockedMark = mark.raw_status === '阻塞' || mark.raw_status === 'Blocked';
  const status = STATUS_ZH_TO_EN[String(mark.status)] || 'NotRun';
  const result = status === 'NotRun' && !isBlockedMark
    ? null
    : {
      status: isBlockedMark ? 'Blocked' : status,
      reason: mark.note || '',
      actual: mark.note || '',
      category: isBlockedMark ? 'blocked' : 'manual_mark',
      detail: {
        manual_mark: true,
        execution_blocker: isBlockedMark,
        business_status: status === 'Fail' ? 'Fail' : (status === 'Pass' ? 'Pass' : 'Unverified'),
      },
    };
  return {
    definition,
    result,
    run_id: null,
    evidence_valid: true,
    manual_mark: true,
    manual_status: status,
    note: mark.note || '',
  };
}

export function recordMark(planCase: string, normalizedStatus: string, note = '', rawStatus = normalizedStatus, { root = workspace() }: { root?: string } = {}): Rec {
  const value = _read({ root });
  if (!value) return {};
  const row = ((plan.show({ root }).cases || []) as Rec[]).find((item) => item.id === planCase);
  if (!row) return publish(value, { root });
  if (!value.manual_marks || typeof value.manual_marks !== 'object') value.manual_marks = {};
  value.manual_marks[planCase] = {
    task_id: value.task_id,
    plan_case: planCase,
    status: STATUS_ZH_TO_EN[normalizedStatus] || 'NotRun',
    raw_status: String(rawStatus || normalizedStatus || ''),
    note: String(note || ''),
    row_hash: plan._source_hash(row),
    design_hash: _design_hash(row),
    design_version: value.design_version ?? null,
    plan_design_hash: value.design_hash ?? null,
    marked_at: now(),
  };
  _save(value, { root });
  return publish(value, { root });
}

function matchingBindings(value: PlanStore, row: Rec): PlanBinding[] {
  const rowHash = plan._source_hash(row);
  const designHash = _design_hash(row);
  return value.bindings.filter(
    (entry) => entry.task_id === value.task_id
      && entry.plan_case === row.id
      && entry.row_hash === rowHash
      && entry.design_hash === designHash,
  );
}

function makeBinding(value: PlanStore, row: Rec, candidate: Rec, runId: string | null, candidateId: string | null = null): PlanBinding {
  return {
    task_id: value.task_id,
    plan_case: row.id as string | undefined,
    row_hash: plan._source_hash(row),
    design_hash: _design_hash(row),
    design_version: value.design_version ?? null,
    plan_design_hash: value.design_hash ?? null,
    candidate_id: candidateId,
    case_id: candidate.id as string | undefined,
    candidate_hash: executionInputs.contentHash(candidate),
    candidate: structuredClone(candidate),
    run_id: runId,
    bound_at: now(),
  };
}

export function captureLinked(prepared: Rec, manifest: Rec, { root = workspace() }: { root?: string } = {}): void {
  const value = _read({ root });
  if (!value || value.project_id !== prepared.project_id) return;
  const originals = new Map<string, PlanSavedRow>(value.rows.map((saved) => [String(saved.definition.id), saved]));
  const manifestCases = (manifest.cases ?? {}) as Record<string, Rec>;
  const planned = new Set<string>(executionInputs.buildPlan(manifest.selected as string[], manifestCases as Parameters<typeof executionInputs.buildPlan>[1]).map(([id]: [string, ...unknown[]]) => id));
  let changed = false;
  for (const row of (plan.show({ root }).cases || []) as Rec[]) {
    const [projectId, caseId] = plan.splitReplayRef(row.replay);
    const saved = originals.get(String(row.id));
    const caseObj = manifestCases[caseId];
    if (projectId !== prepared.project_id || !planned.has(caseId) || !saved || !caseObj || _design_hash(row) !== saved.design_hash) {
      continue;
    }
    const binding: PlanBinding = { ...makeBinding(value, row, caseObj, String(prepared.id)), linked_existing: true };
    if (!value.bindings.some((entry) => entry.plan_case === row.id && entry.run_id === prepared.id)) {
      value.bindings.push(binding);
      changed = true;
    }
  }
  if (changed) _save(value, { root });
}

function checkSource(declared: unknown, row: Rec, shown: Rec, root = workspace()): void {
  if (!isRecord(declared)) return;
  const dec = declared as Rec;
  if (dec.business_row_hash && dec.business_row_hash !== plan._source_hash(row)) {
    throw new Error('录制期间设计已经变化；保留候选和运行证据，不将旧结果套到新设计');
  }
  if (dec.kind !== 'case_plan') return;
  if (
    (dec.case_id ?? row.id) !== row.id
    || (typeof dec.file === 'string' && dec.file && canonicalPath(_folder(dec.file, root)) !== canonicalPath(plan._file(root)))
  ) {
    throw new Error('录制绑定的设计表或行与当前选择不同，未回填执行结果');
  }
  if (dec.design_hash && dec.design_hash !== _design_hash(row)) {
    throw new Error('录制期间功能设计已经变化，未将旧候选绑定到新设计');
  }
  if ('design_version' in dec && shown.design_version !== undefined && String(dec.design_version) !== String(shown.design_version)) {
    throw new Error('录制期间在线设计版本已经变化，未将旧候选绑定到新版本');
  }
  if (dec.plan_design_hash && shown.design_hash && dec.plan_design_hash !== shown.design_hash) {
    throw new Error('录制期间冻结设计哈希已经变化，未将旧候选绑定到新设计');
  }
  if ((dec.upstream || null) !== (row.source || null)) {
    throw new Error('录制期间设计来源已经变化，未将旧候选绑定为当前设计结果');
  }
  if (dec.task_id !== (shown.task_id || shown.draft_task_id)) {
    throw new Error('录制属于另一份设计任务；保留原候选和运行证据，不回填到当前新任务');
  }
}

export function bind(planCase: string, projectId: string, candidateCase: Rec, runId: string | null, { candidateId = null, root = workspace() }: { candidateId?: string | null; root?: string } = {}): Rec | undefined {
  const results = bindBatch([{ planCase, candidateCase, runId }], projectId, { candidateId, root });
  const result = results[0];
  if (result?.error) {
    const err: CodedError = new Error(String(result.error));
    if (typeof result.code === 'string' && result.code) err.code = result.code;
    throw err;
  }
  return result;
}

/** Bind a batch of plan cases with one design-table read/write cycle instead of one per case. */
export function bindBatch(entries: Array<{ planCase: string; candidateCase: Rec; runId?: string | null }>, projectId: string, { candidateId = null, root = workspace() }: { candidateId?: string | null; root?: string } = {}): Rec[] {
  const results: Rec[] = [];
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return results;
  try {
    const shown = plan.show({ recording: true, root }) as Rec;
    if (shown.project !== projectId) throw new Error('用例设计表属于其他项目，未绑定执行');
    const shownCases = (shown.cases || []) as Rec[];
    const rowById = new Map<string, Rec>(shownCases.map((item) => [String(item.id), item]));
    let value = _read({ root });
    if (!value || value.project_id !== projectId) {
      const destination = join(plan._folder(root), 'exports', `functional-design-${hexId('', 16)}.xlsx`);
      initialize(projectId, projects.get(projectId, { root }), shownCases, destination, {
        taskId: (shown.draft_task_id as string | null | undefined) ?? null,
        root,
      });
      value = _read({ root });
    }
    if (!value) throw new Error('设计执行绑定初始化失败');
    let dirty = false;
    const rowUpdates: Array<{ planCase: string; candidateCase: Rec }> = [];
    for (const entry of list) {
      const { planCase, candidateCase } = entry;
      const runId = entry.runId ?? null;
      try {
        const row = rowById.get(planCase);
        if (!row) throw new Error('设计表中没有该用例，未绑定执行');
        const extensions = isRecord(candidateCase.extensions) ? (candidateCase.extensions as Rec) : undefined;
        const doc = extensions && isRecord(extensions.test_case_document) ? (extensions.test_case_document as Rec) : undefined;
        const declared = doc?.source || {};
        const extBinding = extensions && isRecord(extensions.design_binding)
          ? (extensions.design_binding as Rec)
          : {};
        if (
          extBinding.design_version !== undefined
          && extBinding.design_version !== null
          && shown.design_version !== undefined
          && String(extBinding.design_version) !== String(shown.design_version)
        ) {
          const err: CodedError = new Error('设计版本已升级，旧 design_version 的执行结果不能充当新版通过证据');
          err.code = 'STALE_DESIGN_VERSION_EVIDENCE';
          throw err;
        }
        if (extBinding.design_hash && shown.design_hash && extBinding.design_hash !== shown.design_hash) {
          const err: CodedError = new Error('冻结设计哈希已变化，旧候选结果不能绑定到新版设计');
          err.code = 'DESIGN_HASH_MISMATCH';
          throw err;
        }
        const digest = executionInputs.contentHash(candidateCase);
        checkSource(declared, row, shown, root);
        if (runId) {
          const run = one('SELECT * FROM runs WHERE id = ?', [runId as never], root) as Rec | null | undefined;
          if (!run || run.project_id !== projectId) throw new Error('指定运行不存在或属于其他项目');
          const frozenCases = (executionInputs.load(run as Record<string, never>, { root }).cases ?? {}) as Record<string, Rec>;
          const frozen = frozenCases[String(candidateCase.id)];
          if (!frozen || executionInputs.contentHash(frozen) !== digest) {
            throw new Error('候选内容与指定运行的冻结输入不同，未绑定设计结果');
          }
        }
        const binding = makeBinding(value, row, candidateCase, runId, candidateId);
        if (!value.bindings.some((e) => e.plan_case === planCase && e.candidate_hash === digest && e.run_id === runId)) {
          value.bindings.push(binding);
          dirty = true;
        }
        if (value.manual_marks && Object.hasOwn(value.manual_marks, planCase)) {
          delete value.manual_marks[planCase];
          dirty = true;
        }
        rowUpdates.push({ planCase, candidateCase });
        results.push({
          case: planCase,
          task_id: value.task_id,
          candidate_id: candidateId,
          run_id: runId,
          candidate_hash: digest,
        });
      } catch (error) {
        results.push({ error: errorMessage(error), code: errorCode(error), case: planCase, run_id: runId });
      }
    }
    if (dirty) _save(value, { root });
    if (rowUpdates.length) {
      const [book, sheet, columns] = plan._open(root);
      try {
        for (const { planCase, candidateCase } of rowUpdates) {
          const rowNum = plan._find(sheet, columns, planCase);
          if (rowNum !== null) {
            plan._set_text_cell(sheet, rowNum, columns.replay ?? 0, `${projectId}/${candidateCase.id}`);
          }
        }
        plan._save(book, root);
      } finally {
        book.close();
      }
    }
  } catch (error) {
    for (const entry of list) {
      results.push({ error: errorMessage(error), code: errorCode(error), case: entry?.planCase, run_id: entry?.runId ?? null });
    }
  }
  return results;
}

function buildItem(binding: PlanBinding, definition: Rec, root = workspace()): Rec {
  const candidate = (binding.candidate ?? {}) as Rec;
  const extensions = isRecord(candidate.extensions) ? (candidate.extensions as Rec) : undefined;
  const observed = extensions?.recording_result ?? null;
  const candidateHash = binding.candidate_hash || executionInputs.contentHash(candidate);
  const boundDefinition: Rec = {
    ...definition,
    ...(binding.design_version != null && definition?.design_version == null
      ? { design_version: binding.design_version }
      : {}),
    expected_case_content_hash: candidateHash,
    bound_case_content_hash: candidateHash,
  };
  const item: Rec = {
    definition: boundDefinition,
    result: null,
    run_id: binding.run_id ?? null,
    case_id: binding.case_id,
    bound_case_content_hash: candidateHash,
    evidence_valid: false,
    recording_result: structuredClone(observed),
    note: '',
  };
  if (!binding.run_id) {
    item.recording_result = observed || { status: 'Unverified', reason: '候选尚未回放' };
    return item;
  }
  const run = one('SELECT * FROM runs WHERE id = ?', [binding.run_id as never], root) as Rec | null | undefined;
  if (!run) {
    const note = binding.last_result
      ? '关联运行已删除，保留此前事实，不能作为当前通过证据'
      : '准备的运行尚无执行回执（未入队或已删除），本行仍未执行';
    return { ...item, historical_result: binding.last_result ?? null, note };
  }
  item.run_status = run.status;
  item.finished_at = run.finished_at;
  const rows = queryRows('SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id', [run.id as never, binding.case_id as never], root) as Rec[];
  if (!rows.length) return { ...item, note: `指定运行尚无本行结果：${run.reason || run.status}` };
  const res = rows.find((r) => r.status === 'Fail') ?? rows[rows.length - 1];
  if (!res) return { ...item, note: `指定运行尚无本行结果：${run.reason || run.status}` };
  res.detail = JSON.parse(String(res.detail));
  const detail = isRecord(res.detail) ? (res.detail as Rec) : {};
  const valid = executionInputs.resultEvidence(run as never, res as never, candidate as never, { root });
  const enrichedRes: Rec = {
    ...res,
    expected_case_content_hash: candidateHash,
    bound_case_content_hash: candidateHash,
    ...(binding.design_version != null && res.design_version == null
      ? { design_version: binding.design_version }
      : {}),
    ...(candidate.revision != null && res.case_revision == null
      ? { case_revision: candidate.revision }
      : {}),
  };
  binding.last_result = {
    status: res.status,
    business_status: detail.business_status ?? null,
    reason: res.reason ?? '',
  };
  return {
    ...item,
    result: enrichedRes,
    evidence_valid: valid,
    note: valid ? '' : '指定运行的执行证据不足或已变化，不能作为通过证明',
  };
}

function executionReceipt(item: Rec, root = workspace()): Rec {
  const res = (item.result ?? {}) as Rec;
  const detail = isRecord(res.detail) ? (res.detail as Rec) : {};
  let publication: unknown;
  try {
    publication = candidatePublication.receipt(String(item.run_id), root);
  } catch (error) {
    publication = { status: 'unknown', complete: false, published_ids: [], error: errorMessage(error) };
  }
  return {
    run_id: item.run_id,
    result_id: res.id,
    case_id: item.case_id,
    status: taskReportData.observationVerdict(item as Parameters<typeof taskReportData.observationVerdict>[0]),
    run_status: item.run_status,
    evidence_valid: Boolean(item.evidence_valid),
    actual: res.actual || JSON.stringify(detail.assertions || []),
    reason: res.reason || item.note || '',
    finished_at: item.finished_at,
    publication,
  };
}

export function unexecutedItem(row: Rec, definition: Rec): Rec {
  const item: Rec = { definition, result: null, run_id: null, evidence_valid: false };
  if (row.note) item.note = `${row.note}；没有本行执行回执`;
  return item;
}

export function itemsForRow(value: PlanStore, row: Rec, definition: Rec, { root = workspace() }: { root?: string } = {}): Rec[] {
  const bindings = matchingBindings(value, row);
  const mark = manualMarkForRow(value, row);
  if (bindings.length) {
    const items = bindings.map((b) => buildItem(b, definition, root));
    if (mark) items.push(buildManualMarkItem(mark, definition));
    return items;
  }
  return mark ? [buildManualMarkItem(mark, definition)] : [unexecutedItem(row, definition)];
}

function evidenceRecord(overrides: Rec): Rec {
  return {
    status: 'NotRun',
    actual: '',
    executor: '',
    environment: '',
    screenshots: [],
    reason: '',
    result: null,
    run_id: null,
    materialized_case_id: null,
    binding_current: true,
    current: false,
    candidate_bound: true,
    items: [],
    ...overrides,
  };
}

export function evidence(projectId: string, row: Rec, { root = workspace() }: { root?: string } = {}): Rec | null {
  const value = _read({ root });
  const mark = value?.project_id === projectId ? manualMarkForRow(value, row) : null;
  const hasBinding = Boolean(value?.project_id === projectId && value.bindings.some((e) => e.plan_case === row.id));
  if (!value || value.project_id !== projectId || (!hasBinding && !mark)) return null;
  const project = isRecord(value.project) ? (value.project as Rec) : {};
  if (mark) {
    const group = taskReportData.logicalCases({
      project_id: projectId,
      cases: itemsForRow(value, row, buildDefinition(row, 1), { root }),
    } as Parameters<typeof taskReportData.logicalCases>[0])[0] as Rec;
    const groupItems = (group.items ?? []) as Rec[];
    return evidenceRecord({
      status: group.status,
      actual: mark.note || '',
      executor: 'manual',
      environment: project.base_url || '',
      reason: mark.note || '',
      result: groupItems[groupItems.length - 1]?.result || null,
      current: true,
      candidate_bound: hasBinding,
      manual_mark: true,
      items: groupItems,
    });
  }
  const matched = matchingBindings(value, row);
  if (!matched.length) {
    return evidenceRecord({
      reason: '设计已变化；历史候选和结果保留在原任务报告，新设计需要重新执行',
      binding_current: false,
    });
  }
  const group = taskReportData.logicalCases({
    project_id: projectId,
    cases: itemsForRow(value, row, buildDefinition(row, 1), { root }),
  } as Parameters<typeof taskReportData.logicalCases>[0])[0] as Rec;
  const groupItems = (group.items ?? []) as Rec[];
  const history = groupItems.filter((item) => Boolean(item.result && item.run_id)).map((item) => executionReceipt(item, root));
  const historyFields = {
    execution_history: history,
    latest_execution: history.length ? history[history.length - 1] : null,
    has_historical_failure: history.slice(0, -1).some((item) => item.status === 'Fail')
      || groupItems.some((item) => {
        const rec = isRecord(item.recording_result) ? (item.recording_result as Rec) : undefined;
        const hist = isRecord(item.historical_result) ? (item.historical_result as Rec) : undefined;
        return rec?.status === 'Fail' || hist?.status === 'Fail';
      }),
  };
  const last = [...groupItems].reverse().find((item) => item.result) ?? groupItems[groupItems.length - 1] ?? {};
  const res = isRecord(last.result) ? (last.result as Rec) : {};
  const latestBinding = matched[matched.length - 1] as PlanBinding;
  if (latestBinding.linked_existing && last.result) {
    const current = plan._current_cases(projectId, root)[String(latestBinding.case_id)];
    if (!current || !executionInputs.resultScopeCurrent(projectId, current as Parameters<typeof executionInputs.resultScopeCurrent>[1], res as Parameters<typeof executionInputs.resultScopeCurrent>[2], { root })) {
      return evidenceRecord({
        reason: '关联用例已修改或不再有效，需重新回放；历史结果仍保留在原任务报告',
        result: last.result,
        run_id: last.run_id,
        materialized_case_id: latestBinding.case_id,
        binding_current: false,
        ...historyFields,
      });
    }
  }
  const detail = isRecord(res.detail) ? (res.detail as Rec) : {};
  const reasonParts = [...new Set([
    ...groupItems.map((item) => String(item.note || '')),
    ...groupItems.map((item) => textOrEmpty((isRecord(item.result) ? (item.result as Rec).reason : ''))),
  ].filter(Boolean))];
  let reason = reasonParts.join('；');
  const observed = groupItems.filter((item) => item.recording_result).map((item) => item.recording_result);
  if (observed.length) reason = [reason, '录制观察保留，回放结果单独判定'].filter(Boolean).join('；');
  const statusMap = plan.STATUS as Record<string, string>;
  const actual = history
    .map((entry) => `${entry.run_id}：${statusMap[String(entry.status)]}；${entry.actual || entry.reason}`)
    .join('\n');
  const screenshots = Array.isArray(detail.screenshots) ? detail.screenshots : [];
  return evidenceRecord({
    status: group.status,
    actual: actual || JSON.stringify(observed),
    executor: last.result ? 'autoSkill' : '',
    environment: project.base_url || '',
    screenshots: screenshots.map((name: unknown) => `/api/runs/${last.run_id}/files/${String(name)}`),
    reason,
    result: last.result,
    run_id: last.run_id,
    materialized_case_id: latestBinding.case_id,
    current: Boolean(last.evidence_valid),
    items: groupItems,
    ...historyFields,
  });
}

export function publish(value: PlanStore, { initial = null, root = workspace() }: { initial?: string | null; root?: string } = {}): Rec {
  const active = _read({ root });
  const shown: Rec = active && active.task_id === value.task_id ? (plan.show({ root }) as Rec) : {};
  const current = Object.fromEntries(((shown.cases || []) as Rec[]).map((r) => [String(r.id), r]));
  const cases: Rec[] = [];
  for (const saved of value.rows) {
    const definition = saved.definition;
    const row = current[String(definition.id)];
    const original = row && _design_hash(row) === saved.design_hash ? row : saved.source_row;
    if (original === row && row) saved.source_row = structuredClone(row);
    if (original) {
      cases.push(...itemsForRow(value, original, definition, { root }));
    } else {
      cases.push({
        definition,
        result: null,
        run_id: null,
        evidence_valid: false,
        note: '当前设计已变化；本任务仍保留最初设计，不把其他版本结果套入',
      });
    }
  }
  const STATUS_EN_TO_ZH: Readonly<Record<string, string>> = { Pass: '通过', Fail: '失败', Blocked: '阻塞', NotRun: '未执行' };
  const caseRows = cases.map((item) => ({
    id: (isRecord(item.definition) ? (item.definition as Rec).id : undefined),
    status: STATUS_EN_TO_ZH[String(taskReportData.caseVerdict(item as Parameters<typeof taskReportData.caseVerdict>[0]))] || '未执行',
  })).filter((r) => r.id);
  const covReport = plan.evaluateSavedCoverage(plan._folder(root), value.project_id, caseRows as Parameters<typeof plan.evaluateSavedCoverage>[2], root) as Rec | null | undefined;
  const snapshot: Rec = {
    schema: 1,
    kind: 'design',
    task_id: value.task_id,
    project_id: value.project_id,
    project: value.project,
    title: '本次完整用例表与实际结果',
    status: 'Design',
    cases,
    results: cases.filter((item) => item.result).map((item) => item.result),
    run_ids: [...new Set(cases.filter((item) => item.run_id).map((item) => item.run_id))],
    sources: { design_rows: value.rows.map((s) => ({ id: s.definition.id, row_hash: s.row_hash })) },
    notes: ['完整保留初始设计、原步骤与预期；只有绑定候选和指定运行的证据写入结果，失败不会因未入库而消失。'],
    metadata: value.requirement ? { requirement: value.requirement } : {},
    ...(covReport?.measured ? { coverage: covReport } : {}),
  };
  const head = join(dirname(_task_file(value.task_id, { root })), 'delivery-head.json');
  const receipt = taskReports.forDesign(snapshot as unknown as Parameters<typeof taskReports.forDesign>[0], _folder(value.delivery_excel, root), head, {
    initial: (initial ?? undefined) as null | undefined,
    requirement: (value.requirement ?? undefined) as null | undefined,
    root,
  }) as Rec;
  value.report_id = receipt.report_id as string | undefined;
  if (initial !== null) value.initial_report_id = receipt.report_id as string | undefined;
  else if (shown.initial_report_id) value.initial_report_id = shown.initial_report_id as string;
  _save(value, { root });
  return deliveryView(value, receipt, root);
}

function deliveryView(value: PlanStore, report: Rec | null, root = workspace()): Rec {
  const initialReportId = value.initial_report_id
    ?? (report?.initial_excel && report.task_id === value.task_id ? report.report_id : null);
  return {
    delivery_excel: _folder(value.delivery_excel, root),
    initial_excel: _folder(value.initial_excel, root),
    initial_report_id: initialReportId,
    test_report: report,
    task_id: value.task_id,
    ...(value.design_version != null ? { design_version: value.design_version } : {}),
    ...(value.design_hash ? { design_hash: value.design_hash } : {}),
    ...(value.requirement ? { requirement: value.requirement } : {}),
  };
}

function selectedReport(value: PlanStore, root = workspace()): Rec | null {
  const recorded = value.report_id;
  let head: Rec = {};
  try {
    head = taskReports._design_head(join(dirname(_task_file(value.task_id, { root })), 'delivery-head.json')) as Rec;
  } catch { /* ignore */ }
  if (head.report_id && head.report_id !== recorded && (!recorded || head.previous_report_id === recorded)) {
    let selected: Rec;
    try {
      selected = taskReports.get(String(head.report_id), { root }) as Rec;
    } catch (error) {
      return { report_id: head.report_id, status: 'failed', retryable: true, error: errorMessage(error) };
    }
    if (selected.task_id !== value.task_id || selected.project_id !== value.project_id) {
      return { report_id: head.report_id, status: 'failed', retryable: false, error: '设计表报告与原任务不匹配' };
    }
    return selected;
  }
  return recorded ? (taskReports.get(recorded, { root }) as Rec) : null;
}

export function describe({ root = workspace() }: { root?: string } = {}): Rec {
  const value = _read({ root });
  if (!value) return {};
  let report: Rec | null;
  try {
    report = selectedReport(value, root);
  } catch (error) {
    report = { status: 'failed', error: errorMessage(error), report_id: value.report_id };
  }
  return deliveryView(value, report, root);
}

export function previousDeliveries(projectId: string, session: string, { root = workspace() }: { root?: string } = {}): Rec[] {
  const active = _read({ root });
  const rows: Rec[] = [];
  for (const file of taskBindingFiles(root)) {
    const value = readJsonStrict(file) as PlanStore;
    if (value.project_id !== projectId || value.session !== session || (active && value.task_id === active.task_id)) {
      continue;
    }
    let reportId = value.report_id;
    let title: unknown = null;
    let report: Rec | null;
    try {
      report = selectedReport(value, root);
      if (!report) continue;
      reportId = report.report_id as string | undefined;
      const snapshot = readJsonStrict(join(taskReports._folder(String(reportId), root), 'snapshot.json')) as Rec;
      if (report.task_id !== value.task_id || snapshot.task_id !== value.task_id || snapshot.project_id !== projectId) {
        throw new Error('报告归属与原设计任务不一致，未提供其他任务的文件');
      }
      title = snapshot.title;
    } catch (error) {
      report = { report_id: reportId, status: 'failed', error: errorMessage(error) };
    }
    rows.push({ task_id: value.task_id, title, report });
  }
  return rows.sort((a, b) => {
    const repA = isRecord(a.report) ? (a.report as Rec) : undefined;
    const repB = isRecord(b.report) ? (b.report as Rec) : undefined;
    return String(repB?.generated_at || '').localeCompare(String(repA?.generated_at || ''));
  });
}


export const for_run = forRun;
export const previous_deliveries = previousDeliveries;

registerPlanExecutionEvidence(evidence);
