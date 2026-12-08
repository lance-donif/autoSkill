// Manage the user-facing delivery layout, multi-requirement migration and manual-edit diffs.
import { createHash, randomUUID } from 'node:crypto';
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
import { now as dbNow } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isDirectory, isFile, isRecord } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { expandHome, localPath, workspace } from './paths.mjs';
import { deliveryDir as configuredDeliveryDir } from './workspace-settings.mjs';
import { loadWorkbook } from './xlsx.mjs';

export const DELIVERY_FOLDER_NAME = 'autoSkill交付';
export const WORKBOOK_NAME = '功能测试用例.xlsx';
export const REPORT_PREFIX = '测试报告-';
export const BUGS_PREFIX = 'Bug清单-';
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
export const UNSAFE = /[\\/:*?"<>|\x00-\x1f]/g;
export const COMPARE_FIELDS = [
  ['title', '测试说明'],
  ['preconditions', '前置条件'],
  ['steps', '测试步骤'],
  ['expected', '预期结果'],
  ['author', '用例编制人'],
  ['conclusion', '测试结论'],
  ['remarks', '备注'],
];

export function safeName(name, fallback = '交付文件') {
  const cleaned = String(name || '').replace(UNSAFE, '-').trim().replace(/^[.]+|[.]+$/g, '');
  return (cleaned || fallback).slice(0, 120);
}

export function deliveryRoot(target = null, root = workspace()) {
  const base = target ? resolve(expandHome(String(target))) : configuredDeliveryDir(root);
  if (!base) return null;
  return basename(base) === DELIVERY_FOLDER_NAME ? base : join(base, DELIVERY_FOLDER_NAME);
}

export function manifestKey(root) {
  return createHash('sha256').update(resolve(String(root)).toLowerCase(), 'utf8').digest('hex').slice(0, 24);
}

export function manifestPath(deliveryFolder, dataRoot = workspace()) {
  return join(localPath(dataRoot), 'deliveries', `${manifestKey(deliveryFolder)}.json`);
}

export function loadManifest(deliveryFolder, dataRoot = workspace()) {
  const resolvedRoot = resolve(String(deliveryFolder));
  const file = manifestPath(resolvedRoot, dataRoot);
  if (isFile(file)) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (isRecord(data) && isRecord(data.requirements)) {
        if (!data.schema) data.schema = 1;
        if (!data.root) data.root = resolvedRoot;
        if (!data.mode) data.mode = Object.keys(data.requirements).length > 1 ? 'multi' : 'single';
        return data;
      }
    } catch { /* fall back to empty single-mode manifest */ }
  }
  return { schema: 1, root: resolvedRoot, mode: 'single', requirements: {} };
}

export function saveManifest(deliveryFolder, manifest, dataRoot = workspace()) {
  manifest.root = resolve(String(deliveryFolder));
  manifest.updated_at = dbNow();
  executionInputs.writeJson(manifestPath(deliveryFolder, dataRoot), manifest);
}

export function deliveryLock(deliveryFolder, callback, dataRoot = workspace()) {
  return withNamedLock('deliveries', manifestKey(deliveryFolder), callback, dataRoot);
}

export function isFileInUse(error, { path = null } = {}) {
  if (!error) return false;
  if (error.winerror === 32 || error.winerror === 33) return true;
  if (error.code === 'EBUSY') return true;
  return (error.code === 'EPERM' || error.code === 'EACCES') && (!path || existsSync(String(path)));
}

export function fileInUseMessage(filename) {
  return `文件「${filename}」正被其他程序占用（可能正在 Excel 中打开）。请先关闭正在打开的 ${filename} 后再继续。`;
}

export function digest(file) {
  return createHash('sha256').update(readFileSync(String(file))).digest('hex');
}

export function atomicCopy(source, destination) {
  const src = String(source);
  const dst = String(destination);
  mkdirSync(dirname(dst), { recursive: true });
  const temporary = join(dirname(dst), `.${basename(dst)}.${randomUUID().replaceAll('-', '')}.tmp`);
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

function uniqueFolderName(name, used) {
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

export function resolveRequirement(manifest, { requirement = null, project = null, taskId = null, task_id = null } = {}) {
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
    if (matching.length === 1) return [matching[0][0], matching[0][1].name || matching[0][0]];
  }
  const fallback = String(project?.name || projectId || '默认需求').trim();
  return [fallback, fallback];
}

function rootFilesForRequirement(root, entry) {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    const full = resolve(p);
    if (isFile(full) && !seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  };
  add(join(root, entry.excel?.filename || WORKBOOK_NAME));
  add(join(root, WORKBOOK_NAME));
  for (const report of entry.reports || []) {
    for (const key of ['markdown', 'bugs']) {
      if (report[key]) add(join(root, report[key]));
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

function prepareFullRequirementFolder(rootStr, manifest, reqKey, reqName, { projectId = '', taskId = null } = {}) {
  const root = String(rootStr);
  mkdirSync(root, { recursive: true });
  const requirements = manifest.requirements;
  let migrated = null;

  if (!Object.keys(requirements).length) {
    manifest.mode = 'single';
    requirements[reqKey] = {
      key: reqKey,
      name: reqName,
      folder_name: safeName(reqName, '需求'),
      project_id: projectId,
      task_ids: taskId ? [taskId] : [],
      excel: {},
      reports: [],
    };
    return { folder: root, entry: requirements[reqKey], migrated: null };
  }

  if (Object.hasOwn(requirements, reqKey)) {
    const entry = requirements[reqKey];
    if (projectId && !entry.project_id) entry.project_id = projectId;
    if (!Array.isArray(entry.task_ids)) entry.task_ids = [];
    if (taskId && !entry.task_ids.includes(taskId)) entry.task_ids.push(taskId);
    const folder = manifest.mode === 'single' ? root : join(root, entry.folder_name);
    mkdirSync(folder, { recursive: true });
    return { folder, entry, migrated: null };
  }

  let usedFolders = new Set(Object.values(requirements).map((e) => e.folder_name || '').filter(Boolean));
  if (manifest.mode === 'single' && Object.keys(requirements).length === 1) {
    const [existingKey, existingEntry] = Object.entries(requirements)[0];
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
    const moved = [];
    let failing = null;
    try {
      for (const sourceFile of filesToMove) {
        failing = sourceFile;
        const destFile = join(existingDest, basename(sourceFile));
        if (existsSync(destFile)) {
          const existsError = new Error(`目标子目录已存在同名文件：${destFile}`);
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
      const fileName = failing ? basename(failing) : WORKBOOK_NAME;
      const code = error?.code === 'EEXIST'
        ? 'target_exists'
        : (isFileInUse(error, { path: failing }) ? 'file_in_use' : 'permission_denied');
      let reason;
      if (code === 'target_exists') {
        reason = `目标子目录「${existingFolderName}」中已存在同名文件「${fileName}」，已保留原文件未覆盖`;
      } else if (code === 'file_in_use') {
        reason = fileInUseMessage(fileName);
      } else {
        reason = `无法将原需求文件「${fileName}」归入子文件夹：${error.name || 'Error'}：${error.message}`;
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
  requirements[reqKey] = {
    key: reqKey,
    name: reqName,
    folder_name: newFolderName,
    project_id: projectId,
    task_ids: taskId ? [taskId] : [],
    excel: {},
    reports: [],
  };
  manifest.mode = 'multi';
  return { folder: newFolder, entry: requirements[reqKey], migrated };
}

export function prepareRequirementFolder(firstArg, secondArg, thirdArg, fourthArg, options = {}) {
  // Support both deliverables.mjs (projectId, opts) and delivery_layout.py (root, manifest, reqKey, reqName, opts).
  if (typeof firstArg === 'string' && isRecord(secondArg) && !isRecord(secondArg.requirements)) {
    const projectId = firstArg;
    const opts = secondArg;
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
  return prepareFullRequirementFolder(firstArg, secondArg, thirdArg, fourthArg, { projectId, taskId });
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function allocateReportNames(firstArg, secondArg = {}, thirdArg = {}) {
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
  const opts = isRecord(secondArg) ? secondArg : {};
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

function snippet(value, limit = 40) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '（空）';
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`;
}

function findCol(headers, candidates) {
  for (const candidate of candidates) {
    const idx = headers.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return null;
}

function cellText(values, index) {
  if (index === null || index >= values.length || values[index] === null || values[index] === undefined) return '';
  return String(values[index]).trim();
}

function extractWorkbookCases(file) {
  const book = loadWorkbook(String(file));
  try {
    const mapping = new Map();
    if (book.has('编号映射')) {
      for (const row of book.getSheet('编号映射').iter_rows({ min_row: 2, values_only: true })) {
        if (row?.[0] && row.length > 1 && row[1]) {
          mapping.set(String(row[0]).trim(), String(row[1]).trim());
        }
      }
    }
    const sheet = book.has('功能测试用例') ? book.getSheet('功能测试用例') : book.worksheets[0];
    const rowsIter = sheet.iter_rows({ values_only: true });
    const headerNext = rowsIter.next();
    if (headerNext.done || !headerNext.value) return [];
    const headers = headerNext.value.map((c) => String(c ?? '').trim());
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
    const cases = [];
    for (const raw of rowsIter) {
      const caseId = cellText(raw, colMap.id);
      const title = cellText(raw, colMap.title);
      const steps = cellText(raw, colMap.steps);
      const expected = cellText(raw, colMap.expected);
      if (!caseId || (!title && !steps && !expected)) continue;
      const originalId = mapping.get(caseId) || caseId;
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
        remarks: cellText(raw, colMap.remarks),
      });
    }
    return cases;
  } finally {
    book.close();
  }
}

function diffCaseLists(existingCases, incomingCases) {
  const existingByKey = new Map(existingCases.map((r) => [r.key, r]));
  const incomingByKey = new Map(incomingCases.map((r) => [r.key, r]));
  const edited = [];
  const userOnly = [];
  const incomingOnly = [];
  let unchanged = 0;
  for (const [key, current] of existingByKey.entries()) {
    if (!incomingByKey.has(key)) {
      userOnly.push({ id: current.id, original_id: key, title: current.title });
      continue;
    }
    const target = incomingByKey.get(key);
    const changedFields = [];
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

function formatDiffSummary(filename, existingCount, incomingCount, details) {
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

function formatMergePreview(existingCount, details) {
  const previewRows = [];
  const lines = ['合并后你会看到的用例示例：'];
  for (const item of details.edited.slice(0, 2)) {
    const labels = item.fields.slice(0, 3).map((chg) => chg.label).join('、');
    const first = item.fields[0];
    const entry = {
      id: item.id,
      title: item.title,
      action: '保留人工修改并合并',
      detail: `保留你修改的「${labels}」（例如「${first.label}」保持为“${snippet(first.existing)}”），其余未改列同步新版`,
    };
    previewRows.push(entry);
    lines.push(`${previewRows.length}. [保留人工修改] ${entry.id}（${snippet(entry.title, 24)}）：${entry.detail}。`);
  }
  for (const item of details.user_only.slice(0, 2)) {
    const entry = { id: item.id, title: item.title, action: '保留人工新增', detail: '原样保留你手工添加的这条用例' };
    previewRows.push(entry);
    lines.push(`${previewRows.length}. [保留人工新增] ${entry.id}（${snippet(entry.title, 24)}）：${entry.detail}。`);
  }
  for (const item of details.incoming_only.slice(0, 2)) {
    const entry = {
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

export function compareWorkbooks(existingPath, incomingPath) {
  const existingName = basename(String(existingPath));
  let existingCases;
  let incomingCases;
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

export const safe_name = safeName;
export const delivery_root = deliveryRoot;
export const manifest_key = manifestKey;
export const manifest_path = manifestPath;
export const load_manifest = loadManifest;
export const save_manifest = saveManifest;
export const delivery_lock = deliveryLock;
export const is_file_in_use = isFileInUse;
export const file_in_use_message = fileInUseMessage;
export const atomic_copy = atomicCopy;
export const resolve_requirement = resolveRequirement;
export const prepare_requirement_folder = prepareRequirementFolder;
export const allocate_report_names = allocateReportNames;
export const compare_workbooks = compareWorkbooks;
