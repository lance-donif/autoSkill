// Manage the user-facing delivery layout, multi-requirement migration and manual-edit diffs.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { now as dbNow } from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId, isDirectory, isFile, isRecord, readJsonStrict, sha256File, shortSha256 } from './files.mts';
import { withNamedLock } from './locking.mts';
import { expandHome, localPath, workspace } from './paths.mts';
import { deliveryDir as configuredDeliveryDir } from './workspace-settings.mts';
import { loadWorkbook } from './xlsx.mts';

export const DELIVERY_FOLDER_NAME = 'autoSkill交付';
export const WORKBOOK_NAME = '功能测试用例.xlsx';
export const REPORT_PREFIX = '测试报告-';
export const BUGS_PREFIX = 'Bug清单-';
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
export const UNSAFE = /[\\/:*?"<>|\x00-\x1f]/g;

export type CompareFieldKey = 'title' | 'preconditions' | 'steps' | 'expected' | 'author' | 'actual' | 'conclusion' | 'remarks';

export const COMPARE_FIELDS: readonly (readonly [CompareFieldKey, string])[] = [
  ['title', '测试说明'],
  ['preconditions', '前置条件'],
  ['steps', '测试步骤'],
  ['expected', '预期结果'],
  ['author', '用例编制人'],
  ['actual', '实际结果'],
  ['conclusion', '测试结论'],
  ['remarks', '备注'],
];

export interface ManifestReportEntry {
  markdown?: string;
  bugs?: string;
  [key: string]: unknown;
}

export interface ManifestRequirementEntry {
  key: string;
  name: string;
  folder_name: string;
  project_id: string;
  task_ids: string[];
  excel: { filename?: string; [key: string]: unknown };
  reports: ManifestReportEntry[];
}

export interface DeliveryManifest {
  schema: number;
  root: string;
  mode: 'single' | 'multi';
  updated_at?: string;
  requirements: Record<string, ManifestRequirementEntry>;
}

export interface DeliveryMigrationInfo {
  requirement: string;
  from: string;
  to: string;
  files: string[];
}

export interface DeliveryFolderError {
  name: string;
  path: string;
  code: 'target_exists' | 'file_in_use' | 'permission_denied';
  reason: string;
}

export interface PreparedFolderSuccess {
  folder: string;
  entry: ManifestRequirementEntry;
  migrated: DeliveryMigrationInfo | null;
  error?: undefined;
}

export interface PreparedFolderFailure {
  error: DeliveryFolderError;
  folder?: undefined;
  entry?: undefined;
  migrated?: undefined;
}

export type PreparedFolderResult = PreparedFolderSuccess | PreparedFolderFailure;

export interface PrepareRequirementOptions {
  root?: string;
  deliveryDir?: string | null;
  requirement?: string | null;
  title?: string | null;
  projectName?: string | null;
  projectId?: string | null;
  project_id?: string | null;
  taskId?: string | null;
  task_id?: string | null;
}

export interface ResolveRequirementOptions {
  requirement?: string | null;
  project?: { id?: string | null; name?: string | null } | null;
  taskId?: string | null;
  task_id?: string | null;
}

export interface AllocateReportOptions extends PrepareRequirementOptions {
  now?: Date;
  stamp?: string;
}

export interface AllocatedReportPaths {
  workbook: string;
  brief: string;
  bugs: string;
  folder: string;
  requirement: string;
  migrated?: DeliveryMigrationInfo;
  error?: undefined;
}

export interface AllocatedReportFailure {
  error: DeliveryFolderError;
  requirement: string;
}

interface SystemErrorLike {
  winerror?: number;
  code?: string;
  name?: string;
  message?: string;
}

function asSystemError(error: unknown): SystemErrorLike | null {
  return isRecord(error) ? (error as SystemErrorLike) : null;
}

export function safeName(name: unknown, fallback = '交付文件'): string {
  const cleaned = String(name || '').replace(UNSAFE, '-').trim().replace(/^[.]+|[.]+$/g, '');
  return (cleaned || fallback).slice(0, 120);
}

export function deliveryRoot(target: string | null = null, root: string = workspace()): string | null {
  const base = target ? resolve(expandHome(String(target))) : configuredDeliveryDir(root);
  if (!base) return null;
  return basename(base) === DELIVERY_FOLDER_NAME ? base : join(base, DELIVERY_FOLDER_NAME);
}

export function manifestKey(root: string): string {
  return shortSha256(resolve(String(root)).toLowerCase(), 24);
}

export function manifestPath(deliveryFolder: string, dataRoot: string = workspace()): string {
  return join(localPath(dataRoot), 'deliveries', `${manifestKey(deliveryFolder)}.json`);
}

export function loadManifest(deliveryFolder: string, dataRoot: string = workspace()): DeliveryManifest {
  const resolvedRoot = resolve(String(deliveryFolder));
  const file = manifestPath(resolvedRoot, dataRoot);
  if (isFile(file)) {
    try {
      const data = readJsonStrict(file);
      if (isRecord(data) && isRecord(data.requirements)) {
        const reqs = data.requirements as Record<string, ManifestRequirementEntry>;
        const mode: 'single' | 'multi' = data.mode === 'multi' || data.mode === 'single'
          ? data.mode
          : (Object.keys(reqs).length > 1 ? 'multi' : 'single');
        return {
          schema: typeof data.schema === 'number' ? data.schema : 1,
          root: typeof data.root === 'string' && data.root ? data.root : resolvedRoot,
          mode,
          ...(typeof data.updated_at === 'string' ? { updated_at: data.updated_at } : {}),
          requirements: reqs,
        };
      }
    } catch { /* fall back to empty single-mode manifest */ }
  }
  return { schema: 1, root: resolvedRoot, mode: 'single', requirements: {} };
}

export function saveManifest(deliveryFolder: string, manifest: DeliveryManifest, dataRoot: string = workspace()): void {
  manifest.root = resolve(String(deliveryFolder));
  manifest.updated_at = dbNow();
  executionInputs.writeJson(manifestPath(deliveryFolder, dataRoot), manifest);
}

export function deliveryLock<T>(deliveryFolder: string, callback: () => T, dataRoot: string = workspace()): T {
  return withNamedLock('deliveries', manifestKey(deliveryFolder), callback, dataRoot) as T;
}

export function isFileInUse(error: unknown, { path = null }: { path?: string | null } = {}): boolean {
  const err = asSystemError(error);
  if (!err) return false;
  if (err.winerror === 32 || err.winerror === 33) return true;
  if (err.code === 'EBUSY') return true;
  return (err.code === 'EPERM' || err.code === 'EACCES') && (!path || existsSync(String(path)));
}

export function fileInUseMessage(filename: string): string {
  return `文件「${filename}」正被其他程序占用（可能正在 Excel 中打开）。请先关闭正在打开的 ${filename} 后再继续。`;
}

export function digest(file: string): string {
  return sha256File(String(file));
}

export function atomicCopy(source: string, destination: string): void {
  const src = String(source);
  const dst = String(destination);
  mkdirSync(dirname(dst), { recursive: true });
  const temporary = join(dirname(dst), `.${basename(dst)}.${hexId()}.tmp`);
  try {
    const data = readFileSync(src);
    const fd = openSync(temporary, 'w');
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, dst);
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
}

function uniqueFolderName(name: string, used: Set<string>): string {
  const base = safeName(name, '需求');
  const lowered = new Set([...used].map((item) => item.toLowerCase()));
  let candidate = base;
  let index = 2;
  while (lowered.has(candidate.toLowerCase())) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  return candidate;
}

export function resolveRequirement(
  manifest: DeliveryManifest,
  { requirement = null, project = null, taskId = null, task_id = null }: ResolveRequirementOptions = {},
): [string, string] {
  if (typeof requirement === 'string' && requirement.trim()) {
    const clean = requirement.trim();
    return [clean, clean];
  }
  const tid = taskId ?? task_id ?? null;
  const projectId = project?.id || '';
  const requirements = manifest.requirements || {};
  if (tid) {
    for (const [key, entry] of Object.entries(requirements)) {
      if ((entry.task_ids || []).includes(tid)) return [key, entry.name || key];
    }
  }
  if (projectId) {
    const matching = Object.entries(requirements).filter(([, entry]) => entry.project_id === projectId);
    const first = matching[0];
    if (matching.length === 1 && first) return [first[0], first[1].name || first[0]];
  }
  const fallback = String(project?.name || projectId || '默认需求').trim();
  return [fallback, fallback];
}

function rootFilesForRequirement(root: string, entry: ManifestRequirementEntry): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const full = resolve(p);
    if (isFile(full) && !seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  };
  add(join(root, entry.excel?.filename || WORKBOOK_NAME));
  add(join(root, WORKBOOK_NAME));
  for (const report of entry.reports || []) {
    for (const key of ['markdown', 'bugs'] as const) {
      const val = report[key];
      if (typeof val === 'string' && val) add(join(root, val));
    }
  }
  if (isDirectory(root)) {
    for (const name of readdirSync(root).sort()) {
      const full = join(root, name);
      if (isFile(full) && (name.startsWith(REPORT_PREFIX) || name.startsWith(BUGS_PREFIX)) && name.endsWith('.md')) {
        add(full);
      }
    }
  }
  return candidates;
}

function prepareFullRequirementFolder(
  rootStr: string,
  manifest: DeliveryManifest,
  reqKey: string,
  reqName: string,
  { projectId = '', taskId = null }: { projectId?: string; taskId?: string | null } = {},
): PreparedFolderResult {
  const root = String(rootStr);
  mkdirSync(root, { recursive: true });
  const requirements = manifest.requirements;
  let migrated: DeliveryMigrationInfo | null = null;

  if (!Object.keys(requirements).length) {
    manifest.mode = 'single';
    const created: ManifestRequirementEntry = {
      key: reqKey,
      name: reqName,
      folder_name: safeName(reqName, '需求'),
      project_id: projectId,
      task_ids: taskId ? [taskId] : [],
      excel: {},
      reports: [],
    };
    requirements[reqKey] = created;
    return { folder: root, entry: created, migrated: null };
  }

  if (Object.hasOwn(requirements, reqKey)) {
    const entry = requirements[reqKey];
    if (entry) {
      if (projectId && !entry.project_id) entry.project_id = projectId;
      if (!Array.isArray(entry.task_ids)) entry.task_ids = [];
      if (taskId && !entry.task_ids.includes(taskId)) entry.task_ids.push(taskId);
      const folder = manifest.mode === 'single' ? root : join(root, entry.folder_name);
      mkdirSync(folder, { recursive: true });
      return { folder, entry, migrated: null };
    }
  }

  let usedFolders = new Set(Object.values(requirements).map((e) => e.folder_name || '').filter(Boolean));
  const existingPair = Object.entries(requirements)[0];
  if (manifest.mode === 'single' && Object.keys(requirements).length === 1 && existingPair) {
    const [existingKey, existingEntry] = existingPair;
    const existingFolderName = uniqueFolderName(existingEntry.name || existingKey, new Set());
    const existingDest = join(root, existingFolderName);
    const filesToMove = rootFilesForRequirement(root, existingEntry);
    // Refuse migration before moving anything if any target file already exists on disk.
    const existingCollision = filesToMove
      .map((sourceFile) => join(existingDest, basename(sourceFile)))
      .find((destFile) => existsSync(destFile));
    if (existingCollision) {
      const fileName = basename(existingCollision);
      return {
        error: {
          name: fileName,
          path: existingCollision,
          code: 'target_exists',
          reason: `目标子目录「${existingFolderName}」中已存在同名文件「${fileName}」，已保留原文件未覆盖`,
        },
      };
    }
    mkdirSync(existingDest, { recursive: true });
    const moved: Array<[string, string]> = [];
    let failing: string | null = null;
    try {
      for (const sourceFile of filesToMove) {
        failing = sourceFile;
        const destFile = join(existingDest, basename(sourceFile));
        if (existsSync(destFile)) {
          const existsError = new Error(`目标子目录已存在同名文件：${destFile}`) as Error & { code?: string };
          existsError.code = 'EEXIST';
          throw existsError;
        }
        renameSync(sourceFile, destFile);
        moved.push([sourceFile, destFile]);
      }
    } catch (error) {
      for (const [originalFile, destFile] of [...moved].reverse()) {
        try {
          if (existsSync(destFile)) renameSync(destFile, originalFile);
        } catch { /* ignore */ }
      }
      try {
        if (isDirectory(existingDest) && !readdirSync(existingDest).length) rmdirSync(existingDest);
      } catch { /* ignore */ }
      const err = asSystemError(error);
      const fileName = failing ? basename(failing) : WORKBOOK_NAME;
      const code: DeliveryFolderError['code'] = err?.code === 'EEXIST'
        ? 'target_exists'
        : (isFileInUse(error, { path: failing }) ? 'file_in_use' : 'permission_denied');
      let reason: string;
      if (code === 'target_exists') {
        reason = `目标子目录「${existingFolderName}」中已存在同名文件「${fileName}」，已保留原文件未覆盖`;
      } else if (code === 'file_in_use') {
        reason = fileInUseMessage(fileName);
      } else {
        const errName = error instanceof Error ? error.name : (err?.name || 'Error');
        const errMsg = error instanceof Error ? error.message : String(error);
        reason = `无法将原需求文件「${fileName}」归入子文件夹：${errName}：${errMsg}`;
      }
      return { error: { name: fileName, path: failing || root, code, reason } };
    }
    existingEntry.folder_name = existingFolderName;
    manifest.mode = 'multi';
    usedFolders = new Set([existingFolderName]);
    migrated = {
      requirement: existingEntry.name || existingKey,
      from: root,
      to: existingDest,
      files: moved.map(([, dest]) => basename(dest)),
    };
  }

  // Avoid colliding with untracked pre-existing folders or files in the delivery root.
  if (isDirectory(root)) {
    for (const entryName of readdirSync(root)) {
      usedFolders.add(entryName);
    }
  }
  const newFolderName = uniqueFolderName(reqName, usedFolders);
  const newFolder = join(root, newFolderName);
  mkdirSync(newFolder, { recursive: true });
  const created: ManifestRequirementEntry = {
    key: reqKey,
    name: reqName,
    folder_name: newFolderName,
    project_id: projectId,
    task_ids: taskId ? [taskId] : [],
    excel: {},
    reports: [],
  };
  requirements[reqKey] = created;
  manifest.mode = 'multi';
  return { folder: newFolder, entry: created, migrated };
}

export function prepareRequirementFolder(
  projectId: string,
  opts: PrepareRequirementOptions,
): (PreparedFolderSuccess & { path: string; requirement: string }) | { error: DeliveryFolderError; requirement: string };
export function prepareRequirementFolder(
  rootStr: string,
  manifest: DeliveryManifest,
  reqKey: string,
  reqName: string,
  options?: PrepareRequirementOptions,
): PreparedFolderResult;
export function prepareRequirementFolder(
  firstArg: string,
  secondArg: PrepareRequirementOptions | DeliveryManifest,
  thirdArg?: string,
  fourthArg?: string,
  options: PrepareRequirementOptions = {},
): (PreparedFolderSuccess & { path: string; requirement: string }) | { error: DeliveryFolderError; requirement: string } | PreparedFolderResult {
  // Support both (projectId, opts) and (root, manifest, reqKey, reqName, opts) call signatures.
  if (typeof firstArg === 'string' && isRecord(secondArg) && !('requirements' in secondArg && isRecord(secondArg.requirements))) {
    const projectId = firstArg;
    const opts = secondArg as PrepareRequirementOptions;
    const dataRoot = opts.root || workspace();
    const dRoot = deliveryRoot(opts.deliveryDir || null, dataRoot) || join(dataRoot, DELIVERY_FOLDER_NAME);
    return deliveryLock(dRoot, () => {
      const manifest = loadManifest(dRoot, dataRoot);
      const [reqKey, reqName] = resolveRequirement(manifest, {
        requirement: opts.requirement || opts.title || null,
        project: { id: projectId, name: opts.projectName || projectId },
        taskId: opts.taskId || null,
      });
      const res = prepareFullRequirementFolder(dRoot, manifest, reqKey, reqName, {
        projectId,
        taskId: opts.taskId || null,
      });
      if (res.error) return { error: res.error, requirement: reqName };
      saveManifest(dRoot, manifest, dataRoot);
      return { ...res, path: res.folder, requirement: reqName };
    }, dataRoot);
  }
  const projectId = options.projectId ?? options.project_id ?? '';
  const taskId = options.taskId ?? options.task_id ?? null;
  return prepareFullRequirementFolder(
    firstArg,
    secondArg as DeliveryManifest,
    thirdArg ?? '',
    fourthArg ?? '',
    { projectId, taskId },
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function allocateReportNames(
  projectId: string,
  runId: string,
  opts?: AllocateReportOptions,
): AllocatedReportPaths | AllocatedReportFailure;
export function allocateReportNames(
  folder: string,
  opts?: AllocateReportOptions,
): [string, string, string, string];
export function allocateReportNames(
  firstArg: string,
  secondArg: string | AllocateReportOptions = {},
  thirdArg: AllocateReportOptions = {},
): AllocatedReportPaths | AllocatedReportFailure | [string, string, string, string] {
  if (typeof secondArg === 'string') {
    const projectId = firstArg;
    const runId = secondArg;
    const opts = thirdArg || {};
    const dataRoot = opts.root || workspace();
    const dRoot = deliveryRoot(opts.deliveryDir || null, dataRoot) || join(dataRoot, DELIVERY_FOLDER_NAME);
    return deliveryLock(dRoot, () => {
      const manifest = loadManifest(dRoot, dataRoot);
      const [reqKey, reqName] = resolveRequirement(manifest, {
        requirement: opts.requirement || null,
        project: { id: projectId, name: opts.projectName || projectId },
        taskId: runId,
      });
      const prepared = prepareFullRequirementFolder(dRoot, manifest, reqKey, reqName, { projectId, taskId: runId });
      if (prepared.error) return { error: prepared.error, requirement: reqName };
      saveManifest(dRoot, manifest, dataRoot);
      const folder = prepared.folder;
      const [mdName, bugsName] = allocateReportNames(folder, opts);
      return {
        workbook: join(folder, WORKBOOK_NAME),
        brief: join(folder, mdName),
        bugs: join(folder, bugsName),
        folder,
        requirement: reqName,
        ...(prepared.migrated ? { migrated: prepared.migrated } : {}),
      };
    }, dataRoot);
  }
  const folder = String(firstArg);
  const opts = isRecord(secondArg) ? (secondArg as AllocateReportOptions) : {};
  const current = opts.now instanceof Date ? opts.now : new Date();
  const minuteStamp = opts.stamp || `${current.getFullYear()}${pad2(current.getMonth() + 1)}${pad2(current.getDate())}-${pad2(current.getHours())}${pad2(current.getMinutes())}`;
  let index = 1;
  while (true) {
    const suffix = index === 1 ? '' : `-${index}`;
    const markdownName = `${REPORT_PREFIX}${minuteStamp}${suffix}.md`;
    const bugsName = `${BUGS_PREFIX}${minuteStamp}${suffix}.md`;
    if (!existsSync(join(folder, markdownName)) && !existsSync(join(folder, bugsName))) {
      return [markdownName, bugsName, minuteStamp, suffix];
    }
    index += 1;
  }
}

function snippet(value: unknown, limit = 40): string {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '（空）';
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`;
}

function findCol(headers: string[], candidates: string[]): number | null {
  for (const candidate of candidates) {
    const idx = headers.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return null;
}

function cellText(values: readonly unknown[], index: number | null): string {
  if (index === null || index >= values.length || values[index] === null || values[index] === undefined) return '';
  return String(values[index]).trim();
}

export interface ExtractedWorkbookCase {
  key: string;
  id: string;
  original_id: string;
  name: string;
  title: string;
  preconditions: string;
  steps: string;
  expected: string;
  author: string;
  actual: string;
  conclusion: string;
  remarks: string;
}

export interface ChangedCaseField {
  field: CompareFieldKey;
  label: string;
  existing: string;
  incoming: string;
}

export interface EditedCaseDiff {
  id: string;
  original_id: string;
  title: string;
  fields: ChangedCaseField[];
}

export interface UserOnlyCaseDiff {
  id: string;
  original_id: string;
  title: string;
}

export interface IncomingOnlyCaseDiff {
  id: string;
  original_id: string;
  title: string;
  conclusion: string;
}

export interface WorkbookDiffDetails {
  edited: EditedCaseDiff[];
  user_only: UserOnlyCaseDiff[];
  incoming_only: IncomingOnlyCaseDiff[];
  unchanged: number;
  unreadable?: boolean;
}

export interface MergePreviewRow {
  id: string;
  title: string;
  action: string;
  detail: string;
}

export interface WorkbookComparisonResult {
  modified: boolean;
  manual_edits: boolean;
  diff_summary: string;
  merge_preview: string;
  merge_preview_rows: MergePreviewRow[];
  diff_details: WorkbookDiffDetails;
}

function extractOriginalIdFromCommentOrRemarks(commentText: string, remarks: string, fallbackId: string): string {
  const commentMatch = commentText.match(/原始用例标识：([^\r\n]+)/);
  if (commentMatch?.[1]?.trim()) return commentMatch[1].trim();
  const remarkMatch = remarks.match(/原始标识：([^；;\r\n]+)/);
  if (remarkMatch?.[1]?.trim()) return remarkMatch[1].trim();
  return fallbackId;
}

function extractWorkbookCases(file: string): ExtractedWorkbookCase[] {
  const book = loadWorkbook(String(file));
  try {
    const sheet = book.has('功能测试用例') ? book.getSheet('功能测试用例') : book.worksheets[0];
    if (!sheet) return [];
    const rowsIter = sheet.iter_rows();
    const headerNext = rowsIter.next();
    if (headerNext.done || !headerNext.value) return [];
    const headers = headerNext.value.map((c) => String(c.value ?? '').trim());
    const colMap = {
      id: findCol(headers, ['用例标识', '用例编号', '编号']),
      name: findCol(headers, ['用例名称']),
      title: findCol(headers, ['测试说明', '用例标题', '标题']),
      preconditions: findCol(headers, ['前置条件']),
      steps: findCol(headers, ['测试步骤', '操作步骤', '步骤']),
      expected: findCol(headers, ['预期结果', '期望结果']),
      author: findCol(headers, ['用例编制人']),
      actual: findCol(headers, ['实际结果']),
      conclusion: findCol(headers, ['测试结论', '执行结果', '结果']),
      remarks: findCol(headers, ['备注']),
    };
    const cases: ExtractedWorkbookCase[] = [];
    for (const rawCells of rowsIter) {
      const raw = rawCells.map((c) => c.value);
      const caseId = cellText(raw, colMap.id);
      const title = cellText(raw, colMap.title);
      const steps = cellText(raw, colMap.steps);
      const expected = cellText(raw, colMap.expected);
      if (!caseId || (!title && !steps && !expected)) continue;
      const remarks = cellText(raw, colMap.remarks);
      const idCell = colMap.id !== null && colMap.id >= 0 ? rawCells[colMap.id] : undefined;
      const commentText = typeof idCell?.comment?.text === 'string' ? idCell.comment.text : '';
      const originalId = extractOriginalIdFromCommentOrRemarks(commentText, remarks, caseId);
      cases.push({
        key: originalId,
        id: caseId,
        original_id: originalId,
        name: cellText(raw, colMap.name),
        title: title || cellText(raw, colMap.name) || caseId,
        preconditions: cellText(raw, colMap.preconditions),
        steps,
        expected,
        author: cellText(raw, colMap.author),
        actual: cellText(raw, colMap.actual),
        conclusion: cellText(raw, colMap.conclusion),
        remarks,
      });
    }
    return cases;
  } finally {
    book.close();
  }
}

function diffCaseLists(existingCases: ExtractedWorkbookCase[], incomingCases: ExtractedWorkbookCase[]): WorkbookDiffDetails {
  const existingByKey = new Map(existingCases.map((r) => [r.key, r]));
  const incomingByKey = new Map(incomingCases.map((r) => [r.key, r]));
  const edited: EditedCaseDiff[] = [];
  const userOnly: UserOnlyCaseDiff[] = [];
  const incomingOnly: IncomingOnlyCaseDiff[] = [];
  let unchanged = 0;
  for (const [key, current] of existingByKey.entries()) {
    const target = incomingByKey.get(key);
    if (!target) {
      userOnly.push({ id: current.id, original_id: key, title: current.title });
      continue;
    }
    const changedFields: ChangedCaseField[] = [];
    for (const [field, label] of COMPARE_FIELDS) {
      if ((current[field] || '') !== (target[field] || '')) {
        changedFields.push({ field, label, existing: current[field] || '', incoming: target[field] || '' });
      }
    }
    if (changedFields.length) {
      edited.push({ id: current.id, original_id: key, title: current.title, fields: changedFields });
    } else {
      unchanged += 1;
    }
  }
  for (const [key, target] of incomingByKey.entries()) {
    if (!existingByKey.has(key)) {
      incomingOnly.push({
        id: target.id,
        original_id: key,
        title: target.title,
        conclusion: target.conclusion || '未执行',
      });
    }
  }
  return { edited, user_only: userOnly, incoming_only: incomingOnly, unchanged };
}

function formatDiffSummary(filename: string, existingCount: number, incomingCount: number, details: WorkbookDiffDetails): string {
  const { edited, user_only: userOnly, incoming_only: incomingOnly } = details;
  const lines = [`检测到你手工修改过「${filename}」，我已先保留你当前的表格，没有直接覆盖。`, '具体改动如下：'];
  if (edited.length) {
    lines.push(`- 你手工修改了 ${edited.length} 条用例：`);
    for (const item of edited.slice(0, 4)) {
      const notes = item.fields
        .slice(0, 2)
        .map((chg) => `「${chg.label}」你改成了“${snippet(chg.existing)}”（新版是“${snippet(chg.incoming)}”）`)
        .join('；');
      lines.push(`  · ${item.id}（${snippet(item.title, 24)}）：${notes}`);
    }
    if (edited.length > 4) lines.push(`  · 另外还有 ${edited.length - 4} 条你手工改过的用例。`);
  }
  if (userOnly.length) {
    const names = userOnly.slice(0, 3).map((item) => `${item.id}（${snippet(item.title, 18)}）`).join('、');
    lines.push(`- 你在表里手工保留/新增了 ${userOnly.length} 条用例：${names}。`);
  }
  if (incomingOnly.length) {
    const names = incomingOnly.slice(0, 3).map((item) => `${item.id}（${snippet(item.title, 18)}）`).join('、');
    lines.push(`- 本次新版准备补充 ${incomingOnly.length} 条用例：${names}。`);
  }
  if (!edited.length && !userOnly.length && !incomingOnly.length) {
    lines.push(`- 用例行内容基本一致（当前 ${existingCount} 条，新版 ${incomingCount} 条），但表格样式或附表有手工修改。`);
  }
  const mergedTotal = incomingCount + userOnly.length;
  lines.push(
    `如果按下面的示例合并更新，你会看到保留你手工修改内容并合入本次更新的最新版「${filename}」（共 ${mergedTotal} 条用例）。`
      + '要按这样更新吗？确认后可带上 --overwrite-delivery 完成更新。',
  );
  return lines.join('\n');
}

function formatMergePreview(existingCount: number, details: WorkbookDiffDetails): [string, MergePreviewRow[]] {
  const previewRows: MergePreviewRow[] = [];
  const lines = ['合并后你会看到的用例示例：'];
  for (const item of details.edited.slice(0, 2)) {
    const labels = item.fields.slice(0, 3).map((chg) => chg.label).join('、');
    const first = item.fields[0];
    if (!first) continue;
    const entry: MergePreviewRow = {
      id: item.id,
      title: item.title,
      action: '保留人工修改并合并',
      detail: `保留你修改的「${labels}」（例如「${first.label}」保持为“${snippet(first.existing)}”），其余未改列同步新版`,
    };
    previewRows.push(entry);
    lines.push(`${previewRows.length}. [保留人工修改] ${entry.id}（${snippet(entry.title, 24)}）：${entry.detail}。`);
  }
  for (const item of details.user_only.slice(0, 2)) {
    const entry: MergePreviewRow = { id: item.id, title: item.title, action: '保留人工新增', detail: '原样保留你手工添加的这条用例' };
    previewRows.push(entry);
    lines.push(`${previewRows.length}. [保留人工新增] ${entry.id}（${snippet(entry.title, 24)}）：${entry.detail}。`);
  }
  for (const item of details.incoming_only.slice(0, 2)) {
    const entry: MergePreviewRow = {
      id: item.id,
      title: item.title,
      action: '合入新版新增',
      detail: `补充到用例表，当前结论为「${item.conclusion}」`,
    };
    previewRows.push(entry);
    lines.push(`${previewRows.length}. [本次新增] ${entry.id}（${snippet(entry.title, 24)}）：${entry.detail}。`);
  }
  if (!previewRows.length) {
    lines.push(`1. [更新新版] 保留原有 ${existingCount} 条用例并同步本次最新生成结果。`);
  }
  return [lines.join('\n'), previewRows];
}

export function compareWorkbooks(existingPath: string, incomingPath: string): WorkbookComparisonResult {
  const existingName = basename(String(existingPath));
  let existingCases: ExtractedWorkbookCase[];
  let incomingCases: ExtractedWorkbookCase[];
  try {
    existingCases = extractWorkbookCases(existingPath);
    incomingCases = extractWorkbookCases(incomingPath);
  } catch {
    const summary = `检测到你手工修改过「${existingName}」，我已先保留你当前的文件，没有直接覆盖。\n`
      + '因为当前文件无法按标准用例表逐行比对，建议先核对你手工改过的内容；'
      + '如果确认直接替换成最新生成的版本，请告诉我，或重新执行并加上 --overwrite-delivery。';
    const preview = `合并后示例：确认覆盖后，「${existingName}」将更新为本次生成的最新版用例表。`;
    return {
      modified: true,
      manual_edits: true,
      diff_summary: summary,
      merge_preview: preview,
      merge_preview_rows: [],
      diff_details: { edited: [], user_only: [], incoming_only: [], unchanged: 0, unreadable: true },
    };
  }
  const details = diffCaseLists(existingCases, incomingCases);
  const summary = formatDiffSummary(existingName, existingCases.length, incomingCases.length, details);
  const [preview, previewRows] = formatMergePreview(existingCases.length, details);
  const hasEdits = details.edited.length > 0 || details.user_only.length > 0 || details.incoming_only.length > 0
    || (existsSync(String(existingPath)) && existsSync(String(incomingPath)) && digest(existingPath) !== digest(incomingPath));
  return {
    modified: hasEdits,
    manual_edits: hasEdits,
    diff_summary: summary,
    merge_preview: preview,
    merge_preview_rows: previewRows,
    diff_details: details,
  };
}

export const delivery_lock = deliveryLock;
