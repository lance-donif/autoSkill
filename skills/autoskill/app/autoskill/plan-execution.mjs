// Bind complete design rows to frozen candidates and exact runs without requiring publication.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as candidatePublication from './candidate-publication.mjs';
import * as dataRefs from './data-refs.mjs';
import { now, one, rows as queryRows } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { canonicalPath, isDirectory, isFile, isRecord } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';
import * as plan from './plan.mjs';
import * as projects from './projects.mjs';
import { sessionId } from './task-context.mjs';
import * as taskReportData from './task-report-data.mjs';
import * as taskReports from './task-reports.mjs';
import * as taskState from './task-state.mjs';

export const _folder = dataRefs.resolvePlanPath;
export const _reference = dataRefs.storePlanReference;

export function _file(root = workspace()) {
  return join(plan._folder(root), 'execution-bindings.json');
}

const _readCache = new Map();

export function _read({ root = workspace() } = {}) {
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
    const value = JSON.parse(readFileSync(file, 'utf8'));
    _readCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    _readCache.delete(file);
    return null;
  }
}

export function _task_file(taskId, { root = workspace() } = {}) {
  if (typeof taskId !== 'string' || !/^plan-[0-9a-f]{32}$/.test(taskId)) {
    throw new Error('设计任务标识无效，未写入其他任务');
  }
  return join(plan._folder(root), 'execution-tasks', taskId, 'bindings.json');
}

export function compactBindings(value, keep = 2) {
  if (!isRecord(value) || !Array.isArray(value.bindings)) return value;
  const rows = Array.isArray(value.rows) ? value.rows : [];
  const validIds = new Set(
    rows.map((row) => row?.definition?.id ?? row?.source_row?.id).filter(Boolean),
  );
  const kept = [];
  const counts = new Map();
  for (let index = value.bindings.length - 1; index >= 0; index -= 1) {
    const binding = value.bindings[index];
    if (!isRecord(binding)) continue;
    if (validIds.size && !validIds.has(binding.plan_case)) continue;
    const count = counts.get(binding.plan_case) ?? 0;
    if (count >= keep) continue;
    counts.set(binding.plan_case, count + 1);
    kept.push(binding);
  }
  value.bindings = kept.reverse();
  return value;
}

export function _save(value, { root = workspace() } = {}) {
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

function taskBindingFiles(root = workspace()) {
  const dir = join(plan._folder(root), 'execution-tasks');
  if (!isDirectory(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(dir, entry.name, 'bindings.json');
    if (isFile(candidate)) files.push(candidate);
  }
  return files;
}

export function forRun(runId, { root = workspace() } = {}) {
  for (const file of taskBindingFiles(root)) {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value.bindings.some((entry) => entry.task_id === value.task_id && entry.run_id === runId)) {
      return value;
    }
  }
  return null;
}

export function syncOriginal(runId, { root = workspace() } = {}) {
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

function registryPath(root = workspace()) {
  return join(localPath(root), 'case-plans', 'registered.json');
}

export function register(value, { root = workspace() } = {}) {
  withNamedLock('case-plans', 'registered', () => {
    const file = registryPath(root);
    const rows = isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    const entry = {
      project_id: value.project_id,
      session: value.session,
      task_id: value.task_id,
      folder: _reference(plan._folder(root), root),
      updated_at: now(),
    };
    const filtered = rows.filter((row) => row.project_id !== entry.project_id || row.session !== entry.session);
    executionInputs.writeJson(file, [...filtered, entry]);
  }, root);
}

export const DEFAULT_SESSION_SENTINEL = '__default__';

export function registered(projectId, session = '', { root = workspace() } = {}) {
  const file = registryPath(root);
  taskState._watch(file);
  const values = isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const matches = [];
  for (const value of [...values].reverse()) {
    const folder = _folder(value.folder, root);
    const bindingFile = join(folder, 'execution-bindings.json');
    if (value.project_id !== projectId || !isFile(bindingFile)) continue;
    const stored = JSON.parse(readFileSync(bindingFile, 'utf8'));
    if (stored.task_id === value.task_id && stored.project_id === projectId) {
      matches.push({ ...value, folder });
    }
  }
  let chosen;
  if (session === DEFAULT_SESSION_SENTINEL) {
    chosen = matches.find((v) => v.session === '') ?? null;
  } else if (session) {
    chosen = matches.find((v) => v.session === session) ?? null;
  } else {
    chosen = matches[0] ?? null;
  }
  return [chosen, matches];
}

export function retest(projectId, options = {}) {
  const taskId = options.taskId ?? options.task_id ?? null;
  const requirement = options.requirement ?? null;
  const caseIds = options.caseIds ?? options.case_ids ?? null;
  const root = options.root ?? workspace();
  if (taskId && (!taskId.startsWith('plan-') || !taskId.slice(5) || /[^0-9a-f]/.test(taskId.slice(5)))) {
    throw new Error('任务编号格式无效');
  }
  const [, sessions] = registered(projectId, '', { root });
  const matches = [];
  for (const entry of sessions) {
    const folder = entry.folder;
    let value = JSON.parse(readFileSync(join(folder, 'execution-bindings.json'), 'utf8'));
    if (taskId && value.task_id !== taskId) {
      const archived = join(folder, 'execution-tasks', taskId, 'bindings.json');
      if (!isFile(archived)) continue;
      value = JSON.parse(readFileSync(archived, 'utf8'));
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
  const value = matches[0];
  const retryList = [];
  const replay = [];
  const unrecorded = [];
  const pending = new Set();
  const assets = new Set(projects.cases(projectId, { root }).map((c) => c.id));
  for (const entry of value.rows) {
    const { source_row: row, definition } = entry;
    const cid = row.id;
    const latest = [...matchingBindings(value, row)].reverse().find((b) => b.run_id) ?? null;
    const item = latest ? buildItem(latest, definition, root) : unexecutedItem(row, definition);
    const verdict = taskReportData.observationVerdict(item);
    if (verdict === 'Pass' && item.evidence_valid) {
      if (assets.has(latest.case_id)) replay.push(latest.case_id);
      else unrecorded.push({ plan_case: cid, status: 'Unverified', reason: '原通过脚本已不在用例库' });
      continue;
    }
    pending.add(cid);
    if (caseIds !== null && !caseIds.includes(cid)) continue;
    if (latest?.candidate_id) retryList.push({ plan_case: cid, candidate_id: latest.candidate_id, case_id: latest.case_id });
    else unrecorded.push({ plan_case: cid, status: verdict });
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

export function existingDelivery(projectId, items, sourceDocHash = null, { requirement = null, root = workspace() } = {}) {
  const [chosen] = registered(projectId, sessionId() || '', { root });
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

function buildDefinition(item, number) {
  const identity = item.id || `TC-${String(number).padStart(3, '0')}`;
  const docFields = [
    'description', 'preconditions', 'steps', 'expected', 'source',
    'business_path', 'prefix', 'author', 'remarks', 'needs_reverify', 'reverify_reason',
  ];
  const document = {};
  for (const key of docFields) {
    if (item[key]) document[key] = structuredClone(item[key]);
  }
  if (!document.description) document.description = item.title;
  const priority = plan.normalizePriority(item.priority);
  document.priority = priority;
  const out = {};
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

export function _design_hash(row) {
  const fields = [...plan.COLUMNS.slice(0, 8).map(([k]) => k), 'description', 'requirement_ids', 'source', 'business_path'];
  const picked = {};
  for (const key of fields) picked[key] = row[key] ?? null;
  return executionInputs.contentHash(picked);
}

export function executionSources(rows, { root = workspace() } = {}) {
  const value = _read({ root });
  if (!value) return {};
  const original = new Map(value.rows.map((saved) => [saved.definition.id, saved]));
  const out = {};
  for (const row of rows) {
    const saved = original.get(row.id);
    if (saved && _design_hash(row) === saved.design_hash) {
      out[row.id] = {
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

export function initialize(projectId, info, items, destination, options = {}) {
  const {
    taskId = null, sourceDocHash = null, requirement = null,
    designVersion = null, designHash = null, root = workspace(),
  } = options;
  const tid = taskId || `plan-${randomUUID().replaceAll('-', '')}`;
  const destStr = String(destination);
  const dotIdx = destStr.lastIndexOf('.');
  const stem = dotIdx === -1 ? destStr : destStr.slice(0, dotIdx);
  const initial = `${stem}-initial-${tid.slice(-8)}.xlsx`;
  const current = Object.fromEntries(plan.show({ root }).cases.map((r) => [r.id, r]));
  const cleanReq = typeof requirement === 'string' && requirement.trim() ? requirement.trim() : '';
  const value = {
    schema: 1,
    task_id: tid,
    project_id: projectId,
    session: sessionId() || '',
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
      const id = item.id || `TC-${String(idx + 1).padStart(3, '0')}`;
      const row = current[id];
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

const STATUS_ZH_TO_EN = Object.freeze({ 通过: 'Pass', 失败: 'Fail', 未执行: 'NotRun', 阻塞: 'NotRun', Pass: 'Pass', Fail: 'Fail', NotRun: 'NotRun', Blocked: 'NotRun' });

function manualMarkForRow(value, row) {
  const mark = value?.manual_marks?.[row.id];
  if (!mark || mark.task_id !== value.task_id) return null;
  return mark.row_hash === plan._source_hash(row) && mark.design_hash === _design_hash(row) ? mark : null;
}

function buildManualMarkItem(mark, definition) {
  const isBlockedMark = mark.raw_status === '阻塞' || mark.raw_status === 'Blocked';
  const status = STATUS_ZH_TO_EN[mark.status] || 'NotRun';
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

export function recordMark(planCase, normalizedStatus, note = '', rawStatus = normalizedStatus, { root = workspace() } = {}) {
  const value = _read({ root });
  if (!value) return {};
  const row = (plan.show({ root }).cases || []).find((item) => item.id === planCase);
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

function matchingBindings(value, row) {
  const rowHash = plan._source_hash(row);
  const designHash = _design_hash(row);
  return value.bindings.filter(
    (entry) => entry.task_id === value.task_id
      && entry.plan_case === row.id
      && entry.row_hash === rowHash
      && entry.design_hash === designHash,
  );
}

function makeBinding(value, row, candidate, runId, candidateId = null) {
  return {
    task_id: value.task_id,
    plan_case: row.id,
    row_hash: plan._source_hash(row),
    design_hash: _design_hash(row),
    design_version: value.design_version ?? null,
    plan_design_hash: value.design_hash ?? null,
    candidate_id: candidateId,
    case_id: candidate.id,
    candidate_hash: executionInputs.contentHash(candidate),
    candidate: structuredClone(candidate),
    run_id: runId,
    bound_at: now(),
  };
}

export function captureLinked(prepared, manifest, { root = workspace() } = {}) {
  const value = _read({ root });
  if (!value || value.project_id !== prepared.project_id) return;
  const originals = new Map(value.rows.map((saved) => [saved.definition.id, saved]));
  const planned = new Set(executionInputs.buildPlan(manifest.selected, manifest.cases).map(([id]) => id));
  let changed = false;
  for (const row of plan.show({ root }).cases) {
    const [projectId, caseId] = plan.splitReplayRef(row.replay);
    const saved = originals.get(row.id);
    if (projectId !== prepared.project_id || !planned.has(caseId) || !saved || _design_hash(row) !== saved.design_hash) {
      continue;
    }
    const binding = { ...makeBinding(value, row, manifest.cases[caseId], prepared.id), linked_existing: true };
    if (!value.bindings.some((entry) => entry.plan_case === row.id && entry.run_id === prepared.id)) {
      value.bindings.push(binding);
      changed = true;
    }
  }
  if (changed) _save(value, { root });
}

function checkSource(declared, row, shown, root = workspace()) {
  if (!isRecord(declared)) return;
  if (declared.business_row_hash && declared.business_row_hash !== plan._source_hash(row)) {
    throw new Error('录制期间设计已经变化；保留候选和运行证据，不将旧结果套到新设计');
  }
  if (declared.kind !== 'case_plan') return;
  if (
    (declared.case_id ?? row.id) !== row.id
    || (declared.file && canonicalPath(_folder(declared.file, root)) !== canonicalPath(plan._file(root)))
  ) {
    throw new Error('录制绑定的设计表或行与当前选择不同，未回填执行结果');
  }
  if (declared.design_hash && declared.design_hash !== _design_hash(row)) {
    throw new Error('录制期间功能设计已经变化，未将旧候选绑定到新设计');
  }
  if ('design_version' in declared && shown.design_version !== undefined && String(declared.design_version) !== String(shown.design_version)) {
    throw new Error('录制期间在线设计版本已经变化，未将旧候选绑定到新版本');
  }
  if (declared.plan_design_hash && shown.design_hash && declared.plan_design_hash !== shown.design_hash) {
    throw new Error('录制期间冻结设计哈希已经变化，未将旧候选绑定到新设计');
  }
  if ((declared.upstream || null) !== (row.source || null)) {
    throw new Error('录制期间设计来源已经变化，未将旧候选绑定为当前设计结果');
  }
  if (declared.task_id !== (shown.task_id || shown.draft_task_id)) {
    throw new Error('录制属于另一份设计任务；保留原候选和运行证据，不回填到当前新任务');
  }
}

export function bind(planCase, projectId, candidateCase, runId, { candidateId = null, root = workspace() } = {}) {
  const results = bindBatch([{ planCase, candidateCase, runId }], projectId, { candidateId, root });
  const result = results[0];
  if (result?.error) {
    const err = new Error(result.error);
    if (result.code) err.code = result.code;
    throw err;
  }
  return result;
}

/** Bind a batch of plan cases with one design-table read/write cycle instead of one per case. */
export function bindBatch(entries, projectId, { candidateId = null, root = workspace() } = {}) {
  const results = [];
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return results;
  try {
    const shown = plan.show({ recording: true, root });
    if (shown.project !== projectId) throw new Error('用例设计表属于其他项目，未绑定执行');
    const rowById = new Map(shown.cases.map((item) => [item.id, item]));
    let value = _read({ root });
    if (!value || value.project_id !== projectId) {
      const destination = join(plan._folder(root), 'exports', `functional-design-${randomUUID().replaceAll('-', '').slice(0, 16)}.xlsx`);
      initialize(projectId, projects.get(projectId, { root }), shown.cases, destination, {
        taskId: shown.draft_task_id ?? null,
        root,
      });
      value = _read({ root });
    }
    let dirty = false;
    const rowUpdates = [];
    for (const entry of list) {
      const { planCase, candidateCase } = entry;
      const runId = entry.runId ?? null;
      try {
        const row = rowById.get(planCase);
        if (!row) throw new Error('设计表中没有该用例，未绑定执行');
        const declared = candidateCase.extensions?.test_case_document?.source || {};
        const extBinding = isRecord(candidateCase.extensions?.design_binding)
          ? candidateCase.extensions.design_binding
          : {};
        if (
          extBinding.design_version !== undefined
          && extBinding.design_version !== null
          && shown.design_version !== undefined
          && String(extBinding.design_version) !== String(shown.design_version)
        ) {
          const err = new Error('设计版本已升级，旧 design_version 的执行结果不能充当新版通过证据');
          err.code = 'STALE_DESIGN_VERSION_EVIDENCE';
          throw err;
        }
        if (extBinding.design_hash && shown.design_hash && extBinding.design_hash !== shown.design_hash) {
          const err = new Error('冻结设计哈希已变化，旧候选结果不能绑定到新版设计');
          err.code = 'DESIGN_HASH_MISMATCH';
          throw err;
        }
        const digest = executionInputs.contentHash(candidateCase);
        checkSource(declared, row, shown, root);
        if (runId) {
          const run = one('SELECT * FROM runs WHERE id = ?', [runId], root);
          if (!run || run.project_id !== projectId) throw new Error('指定运行不存在或属于其他项目');
          const frozen = executionInputs.load(run, { root }).cases?.[candidateCase.id];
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
        results.push({ error: error.message, code: error.code ?? null, case: planCase, run_id: runId });
      }
    }
    if (dirty) _save(value, { root });
    if (rowUpdates.length) {
      const [book, sheet, columns] = plan._open(root);
      try {
        for (const { planCase, candidateCase } of rowUpdates) {
          plan._set_text_cell(sheet, plan._find(sheet, columns, planCase), columns.replay, `${projectId}/${candidateCase.id}`);
        }
        plan._save(book, root);
      } finally {
        book.close();
      }
    }
  } catch (error) {
    for (const entry of list) results.push({ error: error.message, code: error.code ?? null, case: entry?.planCase, run_id: entry?.runId ?? null });
  }
  return results;
}

function buildItem(binding, definition, root = workspace()) {
  const observed = binding.candidate.extensions?.recording_result ?? null;
  const candidateHash = binding.candidate_hash || executionInputs.contentHash(binding.candidate);
  const boundDefinition = {
    ...definition,
    ...(binding.design_version != null && definition?.design_version == null
      ? { design_version: binding.design_version }
      : {}),
    expected_case_content_hash: candidateHash,
    bound_case_content_hash: candidateHash,
  };
  const item = {
    definition: boundDefinition,
    result: null,
    run_id: binding.run_id,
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
  const run = one('SELECT * FROM runs WHERE id = ?', [binding.run_id], root);
  if (!run) {
    const note = binding.last_result
      ? '关联运行已删除，保留此前事实，不能作为当前通过证据'
      : '准备的运行尚无执行回执（未入队或已删除），本行仍未执行';
    return { ...item, historical_result: binding.last_result ?? null, note };
  }
  item.run_status = run.status;
  item.finished_at = run.finished_at;
  const rows = queryRows('SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id', [run.id, binding.case_id], root);
  if (!rows.length) return { ...item, note: `指定运行尚无本行结果：${run.reason || run.status}` };
  const res = rows.find((r) => r.status === 'Fail') ?? rows[rows.length - 1];
  res.detail = JSON.parse(res.detail);
  const valid = executionInputs.resultEvidence(run, res, binding.candidate, { root });
  const enrichedRes = {
    ...res,
    expected_case_content_hash: candidateHash,
    bound_case_content_hash: candidateHash,
    ...(binding.design_version != null && res.design_version == null
      ? { design_version: binding.design_version }
      : {}),
    ...(binding.candidate?.revision != null && res.case_revision == null
      ? { case_revision: binding.candidate.revision }
      : {}),
  };
  binding.last_result = {
    status: res.status,
    business_status: res.detail.business_status ?? null,
    reason: res.reason ?? '',
  };
  return {
    ...item,
    result: enrichedRes,
    evidence_valid: valid,
    note: valid ? '' : '指定运行的执行证据不足或已变化，不能作为通过证明',
  };
}

function executionReceipt(item, root = workspace()) {
  const res = item.result;
  const detail = res.detail || {};
  let publication;
  try {
    publication = candidatePublication.receipt(item.run_id, root);
  } catch (error) {
    publication = { status: 'unknown', complete: false, published_ids: [], error: error.message };
  }
  return {
    run_id: item.run_id,
    result_id: res.id,
    case_id: item.case_id,
    status: taskReportData.observationVerdict(item),
    run_status: item.run_status,
    evidence_valid: Boolean(item.evidence_valid),
    actual: res.actual || JSON.stringify(detail.assertions || []),
    reason: res.reason || item.note || '',
    finished_at: item.finished_at,
    publication,
  };
}

export function unexecutedItem(row, definition) {
  const item = { definition, result: null, run_id: null, evidence_valid: false };
  if (row.note) item.note = `${row.note}；没有本行执行回执`;
  return item;
}

export function itemsForRow(value, row, definition, { root = workspace() } = {}) {
  const bindings = matchingBindings(value, row);
  const mark = manualMarkForRow(value, row);
  if (bindings.length) {
    const items = bindings.map((b) => buildItem(b, definition, root));
    if (mark) items.push(buildManualMarkItem(mark, definition));
    return items;
  }
  return mark ? [buildManualMarkItem(mark, definition)] : [unexecutedItem(row, definition)];
}

function evidenceRecord(overrides) {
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

export function evidence(projectId, row, { root = workspace() } = {}) {
  const value = _read({ root });
  const mark = value?.project_id === projectId ? manualMarkForRow(value, row) : null;
  const hasBinding = Boolean(value?.project_id === projectId && value.bindings.some((e) => e.plan_case === row.id));
  if (!value || value.project_id !== projectId || (!hasBinding && !mark)) return null;
  if (mark) {
    const group = taskReportData.logicalCases({
      project_id: projectId,
      cases: itemsForRow(value, row, buildDefinition(row, 1), { root }),
    })[0];
    return evidenceRecord({
      status: group.status,
      actual: mark.note || '',
      executor: 'manual',
      environment: value.project.base_url || '',
      reason: mark.note || '',
      result: group.items[group.items.length - 1]?.result || null,
      current: true,
      candidate_bound: hasBinding,
      manual_mark: true,
      items: group.items,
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
  })[0];
  const history = group.items.filter((item) => Boolean(item.result && item.run_id)).map((item) => executionReceipt(item, root));
  const historyFields = {
    execution_history: history,
    latest_execution: history.length ? history[history.length - 1] : null,
    has_historical_failure: history.slice(0, -1).some((item) => item.status === 'Fail')
      || group.items.some((item) => item.recording_result?.status === 'Fail' || item.historical_result?.status === 'Fail'),
  };
  const last = [...group.items].reverse().find((item) => item.result) ?? group.items[group.items.length - 1];
  const res = last.result || {};
  const latestBinding = matched[matched.length - 1];
  if (latestBinding.linked_existing && last.result) {
    const current = plan._current_cases(projectId, root)[latestBinding.case_id];
    if (!current || !executionInputs.resultScopeCurrent(projectId, current, res, { root })) {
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
  const detail = res.detail || {};
  const reasonParts = [...new Set([
    ...group.items.map((item) => item.note || ''),
    ...group.items.map((item) => String(item.result?.reason ?? '')),
  ].filter(Boolean))];
  let reason = reasonParts.join('；');
  const observed = group.items.filter((item) => item.recording_result).map((item) => item.recording_result);
  if (observed.length) reason = [reason, '录制观察保留，回放结果单独判定'].filter(Boolean).join('；');
  const actual = history
    .map((entry) => `${entry.run_id}：${plan.STATUS[entry.status]}；${entry.actual || entry.reason}`)
    .join('\n');
  return evidenceRecord({
    status: group.status,
    actual: actual || JSON.stringify(observed),
    executor: last.result ? 'autoSkill' : '',
    environment: value.project.base_url || '',
    screenshots: (detail.screenshots || []).map((name) => `/api/runs/${last.run_id}/files/${name}`),
    reason,
    result: last.result,
    run_id: last.run_id,
    materialized_case_id: latestBinding.case_id,
    current: Boolean(last.evidence_valid),
    items: group.items,
    ...historyFields,
  });
}

export function publish(value, { initial = null, root = workspace() } = {}) {
  const active = _read({ root });
  const shown = active && active.task_id === value.task_id ? plan.show({ root }) : {};
  const current = Object.fromEntries((shown.cases || []).map((r) => [r.id, r]));
  const cases = [];
  for (const saved of value.rows) {
    const definition = saved.definition;
    const row = current[definition.id];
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
  const STATUS_EN_TO_ZH = { Pass: '通过', Fail: '失败', Blocked: '阻塞', NotRun: '未执行' };
  const caseRows = cases.map((item) => ({
    id: item.definition?.id,
    status: STATUS_EN_TO_ZH[taskReportData.caseVerdict(item)] || '未执行',
  })).filter((r) => r.id);
  const covReport = plan.evaluateSavedCoverage(plan._folder(root), value.project_id, caseRows, root);
  const snapshot = {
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
  const receipt = taskReports.forDesign(snapshot, _folder(value.delivery_excel, root), head, {
    initial,
    requirement: value.requirement || null,
    root,
  });
  value.report_id = receipt.report_id;
  if (initial !== null) value.initial_report_id = receipt.report_id;
  else if (shown.initial_report_id) value.initial_report_id = shown.initial_report_id;
  _save(value, { root });
  return deliveryView(value, receipt, root);
}

function deliveryView(value, report, root = workspace()) {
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

function selectedReport(value, root = workspace()) {
  const recorded = value.report_id;
  let head = {};
  try {
    head = taskReports._design_head(join(dirname(_task_file(value.task_id, { root })), 'delivery-head.json'));
  } catch { /* ignore */ }
  if (head.report_id && head.report_id !== recorded && (!recorded || head.previous_report_id === recorded)) {
    let selected;
    try {
      selected = taskReports.get(head.report_id, { root });
    } catch (error) {
      return { report_id: head.report_id, status: 'failed', retryable: true, error: error.message };
    }
    if (selected.task_id !== value.task_id || selected.project_id !== value.project_id) {
      return { report_id: head.report_id, status: 'failed', retryable: false, error: '设计表报告与原任务不匹配' };
    }
    return selected;
  }
  return recorded ? taskReports.get(recorded, { root }) : null;
}

export function describe({ root = workspace() } = {}) {
  const value = _read({ root });
  if (!value) return {};
  let report;
  try {
    report = selectedReport(value, root);
  } catch (error) {
    report = { status: 'failed', error: error.message, report_id: value.report_id };
  }
  return deliveryView(value, report, root);
}

export function previousDeliveries(projectId, session, { root = workspace() } = {}) {
  const active = _read({ root });
  const rows = [];
  for (const file of taskBindingFiles(root)) {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value.project_id !== projectId || value.session !== session || (active && value.task_id === active.task_id)) {
      continue;
    }
    let reportId = value.report_id;
    let title = null;
    let report;
    try {
      report = selectedReport(value, root);
      if (!report) continue;
      reportId = report.report_id;
      const snapshot = JSON.parse(readFileSync(join(taskReports._folder(reportId, root), 'snapshot.json'), 'utf8'));
      if (report.task_id !== value.task_id || snapshot.task_id !== value.task_id || snapshot.project_id !== projectId) {
        throw new Error('报告归属与原设计任务不一致，未提供其他任务的文件');
      }
      title = snapshot.title;
    } catch (error) {
      report = { report_id: reportId, status: 'failed', error: error.message };
    }
    rows.push({ task_id: value.task_id, title, report });
  }
  return rows.sort((a, b) => String(b.report?.generated_at || '').localeCompare(String(a.report?.generated_at || '')));
}

export function verifyDesignAlignment(expected = {}, { root = workspace() } = {}) {
  const value = _read({ root });
  if (!value) {
    return {
      aligned: false,
      task_id: null,
      design_version: null,
      design_hash: null,
      reasons: ['当前会话没有已冻结的设计执行绑定'],
    };
  }
  const reasons = [];
  const expectedVersion = expected.design_version ?? expected.designVersion ?? null;
  const expectedHash = String(expected.design_hash ?? expected.designHash ?? '').trim();
  if (expectedVersion !== null && expectedVersion !== undefined && String(value.design_version ?? '') !== String(expectedVersion)) {
    reasons.push(`冻结设计版本不一致：期望 ${expectedVersion}，实际 ${value.design_version ?? '无'}`);
  }
  if (expectedHash && String(value.design_hash ?? '') !== expectedHash) {
    reasons.push(`冻结设计哈希不一致：期望 ${expectedHash}，实际 ${value.design_hash ?? '无'}`);
  }
  return {
    aligned: reasons.length === 0,
    task_id: value.task_id,
    design_version: value.design_version ?? null,
    design_hash: value.design_hash ?? null,
    reasons,
  };
}

export const for_run = forRun;
export const previous_deliveries = previousDeliveries;
