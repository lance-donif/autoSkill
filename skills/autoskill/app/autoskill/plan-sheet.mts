// Workbook I/O, folder scoping, locking, source metadata, and project plan folder resolution.
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as browserDraft from './browser-draft.mts';
import * as executionInputs from './execution-inputs.mts';
import { canonicalPath, hexId, isDirectory, isFile, readJsonStrict } from './files.mts';
import { withFileLock, withNamedLock, withProjectLock } from './locking.mts';
import { localPath, projectsDir, workspace } from './paths.mts';
import * as planExecutionStore from './plan-execution-store.mts';
import {
  ALIASES,
  COLUMNS,
  FILL,
  SAFE_PLAN_KEY_RE,
  STATUS,
  STATUS_VALUES,
  _source_hash,
  computeDesignHash,
  errorCode,
  isPlainRecord,
  isSameTaskSession,
  normalizePriority,
  normalizeRoutePath,
  normalizeStatusValue,
  resolveRowModule,
  type DesignChangesSummary,
  type DesignFreezeRecord,
  type JsonRecord,
  type PlanColumns,
  type PlanFolderResolveOptions,
  type PlanRow,
  type RememberedPlanEntry,
  type TaskDesignSnapshotOptions,
  type WorkbookLike,
  type WorksheetLike,
} from './plan-schema.mts';
import * as projects from './projects.mts';
import { sessionId } from './task-context.mts';
import { freezeDesignPlan } from './testing/index.mts';
import { caseSkill } from './workspace-settings.mts';
import { PatternFill, loadWorkbook } from './xlsx.mts';

const selectedFolderScope = new AsyncLocalStorage<string>();

export function useFolder<T>(folder: string, callback: () => T): T {
  return selectedFolderScope.run(resolve(String(folder)), callback);
}

export function _folder(root: string = workspace()): string {
  return selectedFolderScope.getStore() || String(caseSkill(root));
}

export function _file(root: string = workspace()): string {
  const folder = _folder(root);
  if (isDirectory(folder)) {
    const found = readdirSync(folder)
      .filter((name) => name.endsWith('.xlsx') && !name.startsWith('~$') && isFile(join(folder, name)))
      .sort();
    const first = found[0];
    if (first !== undefined) return join(folder, first);
  }
  return join(folder, 'cases.xlsx');
}

export function missingSheetError(root: string = workspace()): Error {
  return new Error(`还没有用例表；先用 autoskill plan write <项目> --file <用例.json> 生成，或把用例 Excel 放到 ${_folder(root)}`);
}

export function _set_text_cell(sheet: WorksheetLike, row: number, column: number, value: unknown): ReturnType<WorksheetLike['cell']> {
  const cell = sheet.cell(row, column, value);
  cell.data_type = 's';
  cell.literalString = true;
  return cell;
}

export function createPatternFill(patternType?: string | null, fgColor?: string | null): unknown {
  const PatternFillCtor = PatternFill as unknown as new (pattern?: string | null, fg?: string | null) => unknown;
  if (patternType === undefined) return new PatternFillCtor();
  return new PatternFillCtor(patternType, fgColor);
}

export function _managed_project(folder: string, root: string = workspace()): string | null {
  try {
    const base = String(canonicalPath(projectsDir(root)));
    const target = String(canonicalPath(folder));
    const rel = relative(base, target);
    if (!rel || rel.startsWith('..')) return null;
    const parts = rel.split(/[\\/]/);
    const projectPart = parts[0];
    if (parts.length === 4 && parts[1] === 'testcases' && parts[2] === 'design-plans' && projectPart !== undefined && projects.ID.test(projectPart)) {
      return projectPart;
    }
    return null;
  } catch {
    return null;
  }
}

export function _open(root: string = workspace()): [WorkbookLike, WorksheetLike, PlanColumns] {
  const file = _file(root);
  if (!isFile(file)) throw missingSheetError(root);
  const book = loadWorkbook(file) as unknown as WorkbookLike;
  const sheet = book.worksheets[0];
  if (!sheet) {
    book.close();
    throw new Error(`用例表 ${file} 缺少工作表`);
  }
  const labels = new Map<string, PlanColumns extends Record<string, number> ? string : never>(
    COLUMNS.map(([key, label]) => [label, key]),
  );
  const columns: PlanColumns = {};
  for (const cell of sheet.row(1)) {
    const text = String(cell.value ?? '').trim();
    const key = labels.get(text) ?? ALIASES[text];
    if (key && !(key in columns)) columns[key] = cell.column;
  }
  if (!('id' in columns) || !('title' in columns)) {
    book.close();
    throw new Error(`用例表 ${file} 的第一行需要有「用例编号」和「用例标题」两列`);
  }
  let maxCol = sheet.max_column;
  for (const [key, label] of COLUMNS) {
    if ((key === 'status' || key === 'note' || key === 'replay') && !(key in columns)) {
      maxCol += 1;
      columns[key] = maxCol;
      const cell = sheet.cell(1, maxCol, label);
      cell.data_type = 's';
      cell.literalString = true;
    }
  }
  return [book, sheet, columns];
}

export function _save(book: WorkbookLike, root: string = workspace()): string {
  const file = _file(root);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.autoskill-plan-${String(hexId())}.tmp`);
  try {
    writeFileSync(temporary, '');
    if (isFile(file) && process.platform !== 'win32') {
      chmodSync(temporary, statSync(file).mode & 0o777);
    }
    book.save(temporary);
    renameSync(temporary, file);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      throw new Error(`用例表正被其他程序打开（例如 Excel），关闭后重试：${file}`);
    }
    throw error;
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
  return file;
}

export function _rows(sheet: WorksheetLike, columns: PlanColumns): Array<[number, PlanRow]> {
  const out: Array<[number, PlanRow]> = [];
  const idCol = columns.id ?? 1;
  for (let number = 2; number <= sheet.max_row; number += 1) {
    if (sheet.cell(number, idCol).value) {
      const row: JsonRecord = {};
      for (const [key, column] of Object.entries(columns)) {
        row[key] = String(sheet.cell(number, column).value ?? '');
      }
      const status = String(row.status || '');
      if (!STATUS_VALUES.has(status)) {
        const unverified = ['Unverified', '未验证', '业务未验证'].includes(status) && Boolean(row.replay);
        const mapped = status === 'NotRun'
          ? STATUS.NotRun
          : (status === 'Pass' ? STATUS.Pass : (status === 'Fail' ? STATUS.Fail : undefined));
        row.status = mapped ?? (unverified ? STATUS.Fail : STATUS.NotRun);
      }
      out.push([number, row as PlanRow]);
    }
  }
  return out;
}

export function summarizeSheet(sheet: WorksheetLike, columns: PlanColumns): Record<'未执行' | '通过' | '失败', number> {
  const counts: Record<'未执行' | '通过' | '失败', number> = { 未执行: 0, 通过: 0, 失败: 0 };
  for (const [, row] of _rows(sheet, columns)) {
    const key = normalizeStatusValue(row.status);
    counts[key] += 1;
  }
  return counts;
}

export function _set_status(
  sheet: WorksheetLike,
  columns: PlanColumns,
  number: number,
  status: string,
  note: string | null | undefined = null,
): void {
  const statusCol = columns.status;
  if (statusCol === undefined) return;
  const cell = sheet.cell(number, statusCol, status);
  cell.data_type = 's';
  cell.literalString = true;
  const fillHex = FILL[status];
  cell.fill = fillHex !== undefined ? createPatternFill('solid', fillHex) : createPatternFill();
  if (note !== null && note !== undefined && columns.note !== undefined) {
    const noteCell = sheet.cell(number, columns.note, note);
    noteCell.data_type = 's';
    noteCell.literalString = true;
  }
}

export function _find(sheet: WorksheetLike, columns: PlanColumns, caseId: string): number | null {
  const found = _rows(sheet, columns).find(([, row]) => row.id === caseId);
  return found ? found[0] : null;
}

export function sheetProjects(projectId: string | null, root: string = workspace()): string[] {
  const folder = _folder(root);
  const identities = new Set<string>();
  if (projectId) identities.add(projectId);
  const managed = _managed_project(folder, root);
  if (managed) identities.add(managed);
  const binding = join(folder, 'execution-bindings.json');
  if (isFile(binding)) {
    const parsed: unknown = readJsonStrict(binding);
    const pid = isPlainRecord(parsed) ? parsed.project_id : undefined;
    if (typeof pid === 'string' && pid) identities.add(pid);
  }
  if (isFile(_file(root))) {
    const [book, sheet, columns] = _open(root);
    try {
      if (book.has('信息')) {
        const infoPid = String(book.getSheet('信息').cell(1, 2).value ?? '');
        if (infoPid) identities.add(infoPid);
      }
      for (const [, row] of _rows(sheet, columns)) {
        const prefix = String(row.replay || '').split('/')[0];
        if (prefix) identities.add(prefix);
      }
    } finally {
      book.close();
    }
  }
  return [...identities].filter((id) => projects.ID.test(id)).sort();
}

export function _sheet_lock<T>(
  projectIdOrCallback: string | null | (() => T),
  callback?: (() => T) | undefined,
  root: string = workspace(),
): T {
  const fn = typeof projectIdOrCallback === 'function' ? projectIdOrCallback : callback;
  if (typeof fn !== 'function') {
    throw new Error('_sheet_lock requires a callback function');
  }
  const targetProjectId = typeof projectIdOrCallback === 'function' ? null : projectIdOrCallback;
  const lockFile = join(_folder(root), '.autoskill-plan.lock');
  const acquireProjectLocks = (ids: string[], idx: number, runnerFn: () => T): T | 'RETRY' => {
    const id = ids[idx];
    if (idx >= ids.length || id === undefined) {
      return withFileLock(lockFile, () => {
        const updated = sheetProjects(targetProjectId, root);
        if (updated.some((updatedId) => !ids.includes(updatedId))) {
          return 'RETRY';
        }
        return runnerFn();
      }, root);
    }
    return withProjectLock(id, () => acquireProjectLocks(ids, idx + 1, runnerFn), root);
  };
  try {
    while (true) {
      const ids = sheetProjects(targetProjectId, root);
      const outcome = acquireProjectLocks(ids, 0, fn);
      if (outcome !== 'RETRY') return outcome;
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EPERM' || code === 'EACCES') {
      throw new Error(`用例表正被其他程序打开（例如 Excel），关闭后重试：${_file(root)}`);
    }
    throw error;
  }
}

export function readDesignFreeze(folder: string): DesignFreezeRecord | null {
  const file = join(folder, 'design-freeze.json');
  if (!isFile(file)) return null;
  try {
    const parsed: unknown = readJsonStrict(file);
    return isPlainRecord(parsed) ? (parsed as unknown as DesignFreezeRecord) : null;
  } catch {
    return null;
  }
}

export function persistDesignFreeze(
  folder: string,
  projectId: string | null,
  designPayload: unknown,
  { designVersion = null, taskId = null, root = workspace() }: {
    designVersion?: number | null;
    taskId?: string | null;
    root?: string;
  } = {},
): DesignFreezeRecord {
  const designHash = computeDesignHash(designPayload);
  const previous = readDesignFreeze(folder);
  let nextVersion: number;
  if (designVersion !== null && designVersion !== undefined) {
    nextVersion = designVersion;
  } else if (previous?.design_hash === designHash && previous.design_version) {
    nextVersion = previous.design_version;
  } else {
    const prevNum = Number.isInteger(previous?.design_version) ? (previous?.design_version ?? 0) : 0;
    nextVersion = prevNum + 1;
  }
  const frozenAt = new Date().toISOString();
  const record: DesignFreezeRecord = {
    schema: 1,
    project_id: projectId,
    design_version: nextVersion,
    design_hash: designHash,
    frozen_at: frozenAt,
  };
  executionInputs.writeJson(join(folder, 'design-freeze.json'), record);
  if (projectId) {
    const payloadRec = isPlainRecord(designPayload) ? designPayload : {};
    const effectiveTask = String(sessionId() || '').trim() || 'default';
    freezeDesignPlan(
      projectId,
      {
        features: Array.isArray(payloadRec.features) ? payloadRec.features : [],
        scenarios: Array.isArray(payloadRec.scenarios) ? payloadRec.scenarios : [],
        cases: Array.isArray(payloadRec.cases) ? payloadRec.cases : [],
        designVersion: nextVersion,
        designHash,
        designId: taskId,
      },
      {
        taskId: effectiveTask,
        session: effectiveTask,
        root,
      },
    );
  }
  return record;
}

export function sourceRowsFor(rows: ReadonlyArray<PlanRow>, root: string = workspace()): Record<string, JsonRecord> {
  const folder = _folder(root);
  const sourceFile = join(folder, 'functional-design.json');
  if (!isFile(sourceFile)) return {};
  const sourceRaw: unknown = readJsonStrict(sourceFile);
  if (!isPlainRecord(sourceRaw)) return {};
  const metadataFile = join(folder, 'design.json');
  const revision = isFile(metadataFile)
    ? executionInputs.contentHash(readJsonStrict(metadataFile))
    : null;
  if (sourceRaw.online_revision !== revision) return {};
  const sourceRowsMap = isPlainRecord(sourceRaw.rows) ? sourceRaw.rows : {};
  const out: Record<string, JsonRecord> = {};
  for (const row of rows) {
    const entry = sourceRowsMap[row.id];
    if (isPlainRecord(entry) && entry.row_hash === _source_hash(row) && isPlainRecord(entry.document)) {
      out[row.id] = entry.document;
    }
  }
  return out;
}

export function sourceMetadata(root: string = workspace()): Record<string, JsonRecord> {
  const folder = _folder(root);
  if (!isFile(join(folder, 'functional-design.json')) || !isFile(_file(root))) return {};
  const [book, sheet, columns] = _open(root);
  try {
    return sourceRowsFor(_rows(sheet, columns).map(([, row]) => row), root);
  } finally {
    book.close();
  }
}

export function readPreviousRows(
  projectId: string,
  requirement: string | null | undefined,
  root: string = workspace(),
): Record<string, PlanRow> {
  if (!isFile(_file(root))) return {};
  const existing: unknown = planExecutionStore.readBindingFile(join(_folder(root), 'execution-bindings.json'));
  if (existing && !isSameTaskSession(existing, String(sessionId() || ''))) return {};
  const existingRec = isPlainRecord(existing) ? existing : {};
  const existingReq = typeof existingRec.requirement === 'string' ? existingRec.requirement : '';
  const incomingReq = (requirement || '').trim();
  if (incomingReq && existingReq && existingReq !== incomingReq) return {};
  try {
    const [book, sheet, columns] = _open(root);
    try {
      const meta = book.has('信息') ? book.getSheet('信息') : null;
      const sheetProject = meta ? String(meta.cell(1, 2).value ?? '') : '';
      if (sheetProject && sheetProject !== projectId) return {};
      return Object.fromEntries(_rows(sheet, columns).map(([, row]) => [row.id, row]));
    } finally {
      book.close();
    }
  } catch {
    return {};
  }
}

export function diffUpdates(
  previous: Record<string, PlanRow>,
  rows: PlanRow[],
): [PlanRow[], DesignChangesSummary | null] {
  if (!Object.keys(previous).length) return [rows, null];
  const added: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];
  const incomingIds = new Set<string>();
  const annotated: PlanRow[] = [];
  for (const item of rows) {
    const identity = item.id;
    incomingIds.add(identity);
    const comparable = {
      ...item,
      module: resolveRowModule(item),
      priority: normalizePriority(item.priority),
    };
    const prevRow = previous[identity];
    if (prevRow === undefined) {
      added.push(identity);
      annotated.push({ ...item, needs_reverify: true, reverify_reason: '本次新增用例，需验证' });
    } else if (_source_hash(comparable) !== _source_hash(prevRow)) {
      modified.push(identity);
      annotated.push({ ...item, needs_reverify: true, reverify_reason: '规则或文案已更新，需重验' });
    } else {
      unchanged.push(identity);
      annotated.push(item);
    }
  }
  const removed = Object.keys(previous).filter((id) => !incomingIds.has(id));
  if (!added.length && !modified.length && !removed.length) return [rows, null];
  return [annotated, {
    updated_existing: true,
    added,
    modified,
    unchanged,
    removed,
    needs_reverify: [...modified, ...added],
  }];
}

export function _current_cases(projectId: string, root: string = workspace()): Record<string, JsonRecord> {
  try {
    if (!isDirectory(projects.path(projectId, root))) return {};
  } catch {
    return {};
  }
  const rawCases: unknown = projects.cases(projectId, { root });
  const list = Array.isArray(rawCases) ? rawCases : [];
  const out: Record<string, JsonRecord> = {};
  for (const item of list) {
    if (isPlainRecord(item) && typeof item.id === 'string') {
      out[item.id] = item;
    }
  }
  return out;
}

export function resetExploratoryDrafts(projectId: string, info: unknown, root: string = workspace()): void {
  try {
    const infoRec = isPlainRecord(info) ? info : {};
    const cfgRaw: unknown = projects.config(projectId, root);
    const cfg = isPlainRecord(cfgRaw) ? cfgRaw : {};
    const allowed = Array.isArray(cfg.allowed_origins) ? cfg.allowed_origins : [];
    const sites = [infoRec.base_url, infoRec.start_url, ...allowed]
      .map((u) => projects.siteOf(u))
      .filter(Boolean);
    const clearDraftsFn = browserDraft.clearProjectDrafts as unknown as (
      projectId: string,
      opts: { sites: string[]; session: string; root: string },
    ) => void;
    clearDraftsFn(projectId, { sites: sites.filter((s): s is string => typeof s === 'string'), session: String(sessionId() || ''), root });
  } catch {
    // Exploratory draft reset must never fail plan write.
  }
}

export function hasWorkbookInFolder(folder: string | null | undefined, root: string = workspace()): boolean {
  if (!folder || !isDirectory(folder)) return false;
  return Boolean(isFile(useFolder(folder, () => _file(root))));
}

export function readRememberedPlanEntry(
  projectId: string,
  root: string = workspace(),
  session: string | null = null,
): RememberedPlanEntry | null {
  const file = join(localPath(root), 'case-plans', 'by-project.json');
  if (!isFile(file)) return null;
  try {
    const map: unknown = readJsonStrict(file);
    if (!isPlainRecord(map)) return null;
    const cleanSess = typeof session === 'string' ? session.trim() : '';
    if (cleanSess) {
      const scoped = map[`${projectId}::${cleanSess}`];
      if (isPlainRecord(scoped) && typeof scoped.folder === 'string' && hasWorkbookInFolder(scoped.folder, root)) {
        return scoped as RememberedPlanEntry;
      }
      const fallback = map[projectId];
      if (
        isPlainRecord(fallback)
        && fallback.session === cleanSess
        && typeof fallback.folder === 'string'
        && hasWorkbookInFolder(fallback.folder, root)
      ) {
        return fallback as RememberedPlanEntry;
      }
      return null;
    }
    const entry = map[projectId];
    if (isPlainRecord(entry) && typeof entry.folder === 'string' && hasWorkbookInFolder(entry.folder, root)) {
      return entry as RememberedPlanEntry;
    }
  } catch {
    // Ignore malformed index file.
  }
  return null;
}

export function rememberProjectPlanFolder(
  projectId: string,
  folder: string,
  root: string = workspace(),
  { visitedRoutes = null }: { visitedRoutes?: unknown } = {},
): void {
  if (!projectId || !folder) return;
  try {
    withNamedLock('case-plans', 'by-project', () => {
      const file = join(localPath(root), 'case-plans', 'by-project.json');
      const current: unknown = isFile(file) ? readJsonStrict(file) : {};
      const next: JsonRecord = isPlainRecord(current) ? current : {};
      const curSess = String(sessionId() || '').trim();
      const cleanRoutes = Array.isArray(visitedRoutes)
        ? [...new Set(visitedRoutes.map((r) => normalizeRoutePath(r)).filter(Boolean))]
        : [];
      const entry: RememberedPlanEntry = {
        folder: resolve(String(folder)),
        session: curSess,
        ...(cleanRoutes.length ? { visited_routes: cleanRoutes } : {}),
        updated_at: new Date().toISOString(),
      };
      if (curSess) next[`${projectId}::${curSess}`] = entry;
      next[projectId] = entry;
      executionInputs.writeJson(file, next);
    }, root);
  } catch {
    // Recording project plan index must never fail plan write.
  }
}

interface RegisteredPlanMatch {
  folder?: string;
  task_id?: string;
  updated_at?: string;
}

function parseRegistered(projectId: string, sess: string, root: string): [RegisteredPlanMatch | null, RegisteredPlanMatch[]] {
  const raw: unknown = planExecutionStore.readRegisteredPlans(projectId, sess, { root });
  if (!Array.isArray(raw)) return [null, []];
  const chosen = isPlainRecord(raw[0]) ? (raw[0] as RegisteredPlanMatch) : null;
  const matches = Array.isArray(raw[1])
    ? raw[1].filter((item): item is RegisteredPlanMatch => isPlainRecord(item))
    : [];
  return [chosen, matches];
}

export function resolveSessionPlanFolder(
  projectId: string | null | undefined,
  curSess: string = String(sessionId() || ''),
  root: string = workspace(),
): string | null {
  const currentFolder = _folder(root);
  if (hasWorkbookInFolder(currentFolder, root)) {
    let projectOk = !projectId;
    if (projectId) {
      const [book] = _open(root);
      try {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const metaProj = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        projectOk = !metaProj || metaProj === projectId;
      } finally {
        book.close();
      }
    }
    if (projectOk) {
      const exec: unknown = planExecutionStore.readBindingFile(join(_folder(root), 'execution-bindings.json'));
      if (isSameTaskSession(exec, curSess)) return currentFolder;
    }
  }
  if (!projectId) return null;
  const cleanSess = String(curSess || '').trim();
  if (cleanSess) {
    const [chosen, matches] = parseRegistered(projectId, cleanSess, root);
    if (chosen?.folder && hasWorkbookInFolder(chosen.folder, root)) return chosen.folder;
    const firstMatch = matches[0];
    if (matches.length === 1 && firstMatch?.folder && hasWorkbookInFolder(firstMatch.folder, root)) {
      return firstMatch.folder;
    }
    return null;
  }
  return resolveProjectPlanFolder(projectId, { root });
}

export function resolveProjectPlanFolder(
  projectId: string | null | undefined,
  { folder = null, taskId = null, root = workspace() }: PlanFolderResolveOptions = {},
): string | null {
  if (folder) {
    const explicit = resolve(String(folder));
    if (hasWorkbookInFolder(explicit, root)) return explicit;
  }
  const currentFolder = _folder(root);
  if (hasWorkbookInFolder(currentFolder, root)) {
    if (!projectId && !taskId) return currentFolder;
    let projectOk = !projectId;
    let taskOk = !taskId;
    if (projectId) {
      const [book] = _open(root);
      try {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const metaProj = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        projectOk = !metaProj || metaProj === projectId;
      } finally {
        book.close();
      }
    }
    if (taskId) {
      const exec: unknown = planExecutionStore.readBindingFile(join(_folder(root), 'execution-bindings.json'));
      taskOk = isPlainRecord(exec) && exec.task_id === taskId;
    }
    const curSessForCurrent = String(sessionId() || '').trim();
    const sessOk = !curSessForCurrent || isSameTaskSession(planExecutionStore.readBindingFile(join(_folder(root), 'execution-bindings.json')), curSessForCurrent);
    if (projectOk && taskOk && sessOk) return currentFolder;
  }
  if (projectId) {
    const sess = String(sessionId() || '').trim();
    const [chosen, matches] = parseRegistered(projectId, sess, root);
    if (taskId) {
      const byTask = matches.find((item) => item.task_id === taskId && hasWorkbookInFolder(item.folder, root));
      return byTask?.folder ?? null;
    }
    if (sess) {
      if (chosen?.folder && hasWorkbookInFolder(chosen.folder, root)) return chosen.folder;
      const scopedRemembered = readRememberedPlanEntry(projectId, root, sess);
      if (scopedRemembered?.folder) return scopedRemembered.folder;
      const firstMatch = matches[0];
      if (matches.length === 1 && firstMatch?.folder && hasWorkbookInFolder(firstMatch.folder, root)) {
        return firstMatch.folder;
      }
      return null;
    }
    const remembered = readRememberedPlanEntry(projectId, root);
    const latestReg = matches.find((item) => hasWorkbookInFolder(item.folder, root)) ?? null;
    if (latestReg?.folder && remembered) {
      return String(remembered.updated_at || '') > String(latestReg.updated_at || '')
        ? remembered.folder
        : latestReg.folder;
    }
    if (latestReg?.folder) return latestReg.folder;
    if (remembered) return remembered.folder;
    try {
      const designDir = join(String(projects.path(projectId, root)), 'testcases', 'design-plans');
      if (isDirectory(designDir)) {
        const dirs = readdirSync(designDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && hasWorkbookInFolder(join(designDir, d.name), root))
          .map((d) => {
            const sub = join(designDir, d.name);
            const xlsx = useFolder(sub, () => _file(root));
            return { folder: sub, mtime: statSync(xlsx).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime);
        const newest = dirs[0];
        if (newest !== undefined) return newest.folder;
      }
    } catch {
      // Ignore missing project design-plans directory.
    }
  } else if (taskId) {
    const regFile = join(localPath(root), 'case-plans', 'registered.json');
    if (isFile(regFile)) {
      try {
        const rows: unknown = readJsonStrict(regFile);
        if (Array.isArray(rows)) {
          for (const row of [...rows].reverse()) {
            if (!isPlainRecord(row) || row.task_id !== taskId || typeof row.folder !== 'string') continue;
            const resolved = String(planExecutionStore._folder(row.folder, root));
            if (hasWorkbookInFolder(resolved, root)) return resolved;
          }
        }
      } catch {
        // Ignore malformed registry file.
      }
    }
  }
  return null;
}

export function taskDesignSnapshotFile(projectId: string, taskId: string, root: string = workspace()): string {
  const safeProj = String(projectId || 'default').trim().replace(SAFE_PLAN_KEY_RE, '_');
  const safeTask = String(taskId || 'default').trim().replace(SAFE_PLAN_KEY_RE, '_');
  return join(localPath(root), 'design-plans', safeProj, `${safeTask}.json`);
}

export function persistTaskDesignSnapshot(
  projectId: string,
  designPlan: unknown,
  { session = '', taskId = '', root = workspace() }: TaskDesignSnapshotOptions = {},
): JsonRecord {
  const effectiveTask = String(taskId || session || sessionId() || 'default').trim() || 'default';
  const file = taskDesignSnapshotFile(projectId, effectiveTask, root);
  const plan = isPlainRecord(designPlan) ? designPlan : {};
  const record: JsonRecord = {
    schema: 1,
    project_id: projectId,
    task_id: effectiveTask,
    design_version: plan.design_version ?? null,
    design_hash: plan.design_hash ?? null,
    frozen_at: plan.frozen_at ?? null,
    features: Array.isArray(plan.features) ? plan.features : [],
    scenarios: Array.isArray(plan.scenarios) ? plan.scenarios : [],
    cases: Array.isArray(plan.cases) ? plan.cases : [],
    out_of_scope: Array.isArray(plan.out_of_scope) ? plan.out_of_scope : [],
    updated_at: new Date().toISOString(),
  };
  executionInputs.writeJson(file, record);
  return record;
}
