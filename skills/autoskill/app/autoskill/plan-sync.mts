// Status marking, replay case linking, execution binding, and run-result synchronization.
import { join, resolve } from 'node:path';
import * as browserDraft from './browser-draft.mts';
import { isFile, readJsonStrict } from './files.mts';
import { workspace } from './paths.mts';
import { evaluateSavedCoverage, executionGate } from './plan-coverage.mts';
import * as planExecution from './plan-execution.mts';
import {
  STATUS,
  STATUS_VALUES,
  asRecord,
  errorMessage,
  isPlainRecord,
  normalizeStatusValue,
  type BindExecutionBatchEntry,
  type BindExecutionBatchOptions,
  type BindExecutionOptions,
  type JsonRecord,
  type PlanLinkOptions,
  type PlanMarkOptions,
  type PlanRow,
  type PlanSyncOptions,
  type PreparedExecutionRef,
} from './plan-schema.mts';
import {
  _current_cases,
  _file,
  _find,
  _folder,
  _managed_project,
  _open,
  _rows,
  _save,
  _set_status,
  _sheet_lock,
  resolveProjectPlanFolder,
  summarizeSheet,
  useFolder,
} from './plan-sheet.mts';
import { show } from './plan-writer.mts';
import * as reporting from './reporting.mts';
import * as runtimeLog from './runtime-log.mts';
import { sessionId } from './task-context.mts';
import * as taskReportData from './task-report-data.mts';

export interface CasePlansHooks {
  recordedBinding: (projectId: string, caseId: string, replayCase: string, assertions: unknown, options: { root: string }) => unknown;
  _evidence: (projectId: string, row: PlanRow, designRow: Record<string, unknown>, latest: Record<string, unknown>, cases: Record<string, unknown>, options: { root: string }) => unknown;
  STATUS: Readonly<Record<string, string>>;
}

let casePlansHooks: CasePlansHooks | null = null;

export function registerCasePlansHooks(hooks: CasePlansHooks): void {
  casePlansHooks = hooks;
}

export function mark(
  caseId: string,
  status: string,
  note = '',
  { manual = false, projectId = null, root = workspace() }: PlanMarkOptions = {},
): JsonRecord {
  if (projectId) {
    const targetFolder = resolveProjectPlanFolder(projectId, { root });
    if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
      return useFolder(targetFolder, () => markInternal(caseId, status, note, { manual, root }));
    }
  }
  return markInternal(caseId, status, note, { manual, root });
}

function markInternal(
  caseId: string,
  status: string,
  note = '',
  { manual = false, root = workspace() }: { manual?: boolean; root?: string } = {},
): JsonRecord {
  return _sheet_lock(null, () => {
    const [book, sheet, columns] = _open(root);
    try {
      const number = _find(sheet, columns, caseId);
      if (number === null) throw new Error(`用例表里没有 ${caseId}`);
      const normalized = status === '阻塞' || status === 'Blocked' ? '未执行' : status;
      if (!STATUS_VALUES.has(normalized)) {
        throw new Error('执行结果须为未执行、通过或失败');
      }
      if (normalized === '通过' && !manual) {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const projectId = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        const replayCol = columns.replay ?? 11;
        const replayRaw = String(sheet.cell(number, replayCol).value ?? '').trim();
        const slash = replayRaw.indexOf('/');
        const replayId = slash === -1 ? replayRaw : replayRaw.slice(slash + 1);
        const savedCases = projectId ? _current_cases(projectId, root) : {};
        if (!replayId || !Object.hasOwn(savedCases, replayId)) {
          throw new Error(
            `拒绝将 ${caseId} 标记为通过：用例库中无对应可回放用例（面板无法回放）。`
            + '请先通过 case submit --wait 或 record stop --wait 冷启回放并入库；仅人工无法自动化的项可加 --manual 放行。',
          );
        }
      }
      _set_status(sheet, columns, number, normalized, note);
      const saved: JsonRecord = {
        case: caseId,
        status: normalized,
        excel: _save(book, root),
        summary: summarizeSheet(sheet, columns),
      };
      const publishedRaw: unknown = planExecution.recordMark(caseId, normalized, note, status, { root });
      if (isPlainRecord(publishedRaw) && Object.keys(publishedRaw).length) Object.assign(saved, publishedRaw);
      if (normalized === '通过' || normalized === '失败' || status === '阻塞' || status === 'Blocked') {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const proj = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        browserDraft.clearDraftWritesForScope({
          projectId: proj,
          taskSessionId: String(sessionId() || ''),
          root,
        });
      }
      runtimeLog.info('task', 'plan.mark', { case_id: caseId, status: normalized });
      return saved;
    } finally {
      book.close();
    }
  }, root);
}

export function link(
  caseId: string,
  projectId: string,
  replayCase: string,
  assertions: unknown,
  { root = workspace() }: PlanLinkOptions = {},
): JsonRecord {
  try {
    const folder = _folder(root);
    const managed = _managed_project(folder, root);
    if (managed !== null && managed !== projectId) {
      throw new Error('项目内设计表不能关联其他项目的用例');
    }
    _sheet_lock(projectId, () => {
      const [book, sheet, columns] = _open(root);
      try {
        const number = _find(sheet, columns, caseId);
        if (number === null) throw new Error(`用例表里没有 ${caseId}，没有关联；用例本身已保存`);
        const replayCol = columns.replay ?? 11;
        const replayCell = sheet.cell(number, replayCol, `${projectId}/${replayCase}`);
        replayCell.data_type = 's';
        replayCell.literalString = true;
        if (!assertions && columns.note !== undefined) {
          const noteCell = sheet.cell(number, columns.note, '录制时没有写断言：只能证明动作可以完成');
          noteCell.data_type = 's';
          noteCell.literalString = true;
        }
        _save(book, root);
        if (managed !== null && isFile(join(folder, 'design.json'))) {
          casePlansHooks?.recordedBinding(projectId, caseId, replayCase, assertions, { root });
        }
      } finally {
        book.close();
      }
    }, root);
  } catch (error) {
    return { error: errorMessage(error) };
  }
  runtimeLog.info('task', 'plan.link', { project_id: projectId, case_id: caseId, meta: { replay_case: replayCase } });
  return {
    case: caseId,
    replay: `${projectId}/${replayCase}`,
    next: 'autoskill run 回放后，结果会写回用例表',
  };
}

export function bindExecution(
  planCase: string,
  projectId: string,
  candidateCase: string,
  runId: string | null,
  options: BindExecutionOptions = {},
): JsonRecord {
  const { folder = null, candidateId = null, candidate_id = null, sync: doSync = true, root = workspace() } = options;
  const cid = candidateId ?? candidate_id ?? null;
  try {
    const bindFn = planExecution.bind as unknown as (
      planCase: string,
      projectId: string,
      candidateCase: string,
      runId: string | null,
      opts: { candidateId: string | null; root: string },
    ) => unknown;
    return useFolder(folder || _folder(root), () => _sheet_lock(projectId, () => {
      const binding = asRecord(bindFn(planCase, projectId, candidateCase, runId, { candidateId: cid, root }));
      return doSync ? { ...binding, sync: syncInternal(false, { runId, root }) } : binding;
    }, root));
  } catch (error) {
    return { error: errorMessage(error), case: planCase, run_id: runId };
  }
}

/** Bind many design rows in one workbook cycle (keeps batch case submit linear). */
export function bindExecutionBatch(
  entries: ReadonlyArray<BindExecutionBatchEntry>,
  projectId: string,
  options: BindExecutionBatchOptions = {},
): unknown {
  const { folder = null, candidateId = null, candidate_id = null, root = workspace() } = options;
  const cid = candidateId ?? candidate_id ?? null;
  const list = Array.isArray(entries) ? entries : [];
  const bindBatchFn = planExecution.bindBatch as unknown as (
    entries: Array<{ planCase: string; candidateCase: string; runId: string | null }>,
    projectId: string,
    opts: { candidateId: string | null; root: string },
  ) => unknown;
  try {
    return useFolder(folder || _folder(root), () => _sheet_lock(
      projectId,
      () => bindBatchFn(
        list.map((entry) => ({ planCase: entry.planCase, candidateCase: entry.candidateCase, runId: entry.runId ?? null })),
        projectId,
        { candidateId: cid, root },
      ),
      root,
    ));
  } catch (error) {
    const msg = errorMessage(error);
    return list.map((entry) => ({ error: msg, case: entry.planCase, run_id: entry.runId ?? null }));
  }
}

export function captureLinkedExecution(
  prepared: PreparedExecutionRef,
  manifest: unknown,
  { root = workspace() }: { root?: string } = {},
): void {
  useFolder(prepared.plan_path, () => {
    if (!isFile(_file(root)) || !isFile(String(planExecution._file(root)))) return;
    _sheet_lock(prepared.project_id, () => {
      planExecution.captureLinked(prepared as unknown as Record<string, unknown>, manifest as Record<string, unknown>, { root });
    }, root);
  });
}

export function sync(
  quietOrOptions: boolean | PlanSyncOptions = false,
  extraOptions: PlanSyncOptions = {},
): unknown {
  let quiet = false;
  let opts: PlanSyncOptions = extraOptions;
  if (isPlainRecord(quietOrOptions)) {
    opts = quietOrOptions as PlanSyncOptions;
    quiet = Boolean(opts.quiet);
  } else {
    quiet = Boolean(quietOrOptions);
  }
  const folder = opts.folder ?? null;
  const runId = opts.runId ?? opts.run_id ?? null;
  const root = opts.root ?? workspace();
  if (folder !== null) {
    return useFolder(folder, () => syncInternal(quiet, { runId, root }));
  }
  return syncInternal(quiet, { runId, root });
}

function syncInternal(
  quiet: boolean,
  { runId = null, root = workspace() }: { runId?: string | null; root?: string } = {},
): unknown {
  try {
    return _sheet_lock(null, () => {
      const folder = _folder(root);
      const [book, sheet, columns] = _open(root);
      try {
        const metadataFile = join(folder, 'design.json');
        const designRaw: unknown = isFile(metadataFile) ? readJsonStrict(metadataFile) : null;
        const design = isPlainRecord(designRaw) ? designRaw : null;
        const designRows = design && isPlainRecord(design.rows) ? design.rows : {};
        const managedProject = _managed_project(folder, root);
        const latest: Record<string, JsonRecord> = {};
        const cases: Record<string, Record<string, JsonRecord>> = {};
        let updated = 0;
        const executionRaw: unknown = planExecution._read({ root });
        const execution = isPlainRecord(executionRaw) ? executionRaw : null;
        const execBindings = Array.isArray(execution?.bindings) ? execution.bindings : [];
        const designedRows: Record<string, PlanRow> = execution
          ? Object.fromEntries(
            ((Array.isArray(show({ root }).cases) ? show({ root }).cases : []) as PlanRow[]).map((r) => [r.id, r]),
          )
          : {};
        if (
          runId
          && execution
          && !execBindings.some((b) => isPlainRecord(b) && b.run_id === runId && b.task_id === execution.task_id)
        ) {
          return planExecution.syncOriginal(runId, { root });
        }
        const unverifiedOrBlocked = new Set(['Unverified', 'Blocked', '未验证', '业务未验证', '阻塞']);
        const rowStatusOverrides = new Map<string, string>();
        for (const [number, row] of _rows(sheet, columns)) {
          const execProj = typeof execution?.project_id === 'string' ? execution.project_id : '';
          const boundRaw: unknown = execution
            ? planExecution.evidence(execProj, designedRows[row.id] ?? row, { root })
            : null;
          const bound = isPlainRecord(boundRaw) ? boundRaw : null;
          if (bound) {
            const boundStatus = typeof bound.status === 'string' ? bound.status.trim() : '';
            if (unverifiedOrBlocked.has(boundStatus)) rowStatusOverrides.set(row.id, boundStatus);
            _set_status(sheet, columns, number, normalizeStatusValue(bound.status), typeof bound.reason === 'string' ? bound.reason : '');
            updated += 1;
            continue;
          }
          const replayStr = String(row.replay || '');
          const slash = replayStr.indexOf('/');
          const projectId = slash === -1 ? replayStr : replayStr.slice(0, slash);
          const replayCase = slash === -1 ? '' : replayStr.slice(slash + 1);
          if (!replayCase) continue;
          if (managedProject !== null && projectId !== managedProject) {
            _set_status(sheet, columns, number, '未执行', '关联属于其他项目，不能借用其执行结果');
            updated += 1;
            continue;
          }
          if (!(projectId in latest)) {
            latest[projectId] = asRecord(reporting.latestResults(projectId, root));
            cases[projectId] = _current_cases(projectId, root);
          }
          const projLatest = latest[projectId] ?? {};
          const projCases = cases[projectId] ?? {};
          const resRaw = projLatest[replayCase];
          const res = isPlainRecord(resRaw) ? resRaw : null;
          if (design !== null) {
            const designRow = isPlainRecord(designRows[row.id]) ? designRows[row.id] as Record<string, unknown> : {};
            const evRaw: unknown = casePlansHooks?._evidence(projectId, row, designRow, projLatest, projCases, { root }) ?? null;
            const ev = isPlainRecord(evRaw) ? evRaw : {};
            const casePlanStatus = asRecord(casePlansHooks?.STATUS ?? STATUS);
            const evStatusKey = typeof ev.status === 'string' ? ev.status.trim() : '';
            if (unverifiedOrBlocked.has(evStatusKey)) rowStatusOverrides.set(row.id, evStatusKey);
            const mappedStatus = typeof casePlanStatus[evStatusKey] === 'string'
              ? String(casePlanStatus[evStatusKey])
              : STATUS.NotRun;
            _set_status(sheet, columns, number, mappedStatus, typeof ev.reason === 'string' ? ev.reason : '');
            updated += 1;
            continue;
          }
          if (res) {
            const caseObj = projCases[replayCase];
            if (!caseObj) {
              _set_status(sheet, columns, number, '未执行', '关联的用例已删除');
            } else {
              const currentCaseItemFn = taskReportData.currentCaseItem as unknown as (
                pid: string, c: JsonRecord, r: JsonRecord, opts: { root: string },
              ) => unknown;
              const caseVerdictFn = taskReportData.caseVerdict as unknown as (item: JsonRecord) => unknown;
              const item = asRecord(currentCaseItemFn(projectId, caseObj, res, { root }));
              const rawVerdict = caseVerdictFn(item);
              const rawVerdictStr = typeof rawVerdict === 'string' ? rawVerdict.trim() : '';
              if (unverifiedOrBlocked.has(rawVerdictStr)) rowStatusOverrides.set(row.id, rawVerdictStr);
              const verdict = normalizeStatusValue(rawVerdict);
              const noteText = typeof item.note === 'string' && item.note
                ? item.note
                : (typeof res.reason === 'string' ? res.reason : '');
              _set_status(sheet, columns, number, verdict, noteText);
            }
            updated += 1;
          }
        }
        if (!updated && !execution) {
          return quiet ? null : { updated: 0, note: '没有已关联并回放过的用例；录制时加 --plan <用例编号> 关联' };
        }
        const rowsAfter = _rows(sheet, columns).map(([, row]) => {
          const override = rowStatusOverrides.get(row.id);
          return override ? { ...row, status: override } : row;
        });
        const baseSummary = summarizeSheet(sheet, columns);
        let unverifiedCount = 0;
        let blockedCount = 0;
        for (const override of rowStatusOverrides.values()) {
          if (override === 'Blocked' || override === '阻塞') blockedCount += 1;
          else unverifiedCount += 1;
        }
        const summary = (unverifiedCount > 0 || blockedCount > 0)
          ? {
            ...baseSummary,
            未执行: Math.max(0, baseSummary.未执行 - unverifiedCount - blockedCount),
            ...(unverifiedCount > 0 ? { 未验证: unverifiedCount } : {}),
            ...(blockedCount > 0 ? { 阻塞: blockedCount } : {}),
          }
          : baseSummary;
        const execProjId = typeof execution?.project_id === 'string' ? execution.project_id : null;
        const projForGate = execProjId || managedProject || null;
        const covReport = evaluateSavedCoverage(folder, projForGate, rowsAfter, root);
        const result: JsonRecord = {
          excel: _save(book, root),
          updated,
          summary,
          ...executionGate(projForGate, rowsAfter, root, { coverage: covReport }),
        };
        if (execution) {
          const publishFn = planExecution.publish as unknown as (value: JsonRecord, opts: { root: string }) => unknown;
          Object.assign(result, asRecord(publishFn(execution, { root })));
        }
        runtimeLog.info('task', 'plan.sync', { run_id: runId, meta: { updated } });
        return result;
      } finally {
        book.close();
      }
    }, root);
  } catch (error) {
    const msg = errorMessage(error);
    if (quiet) {
      return msg.includes('还没有用例表') ? null : { error: msg };
    }
    throw error;
  }
}

export const bind_execution = bindExecution;
export const capture_linked_execution = captureLinkedExecution;
