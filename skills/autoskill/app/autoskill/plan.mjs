// The case sheet: test cases designed from a requirement document, kept as an Excel file in a swappable skill.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import * as browserDraft from './browser-draft.mjs';
import * as casePlans from './case-plans.mjs';
import * as commandInput from './command-input.mjs';
import * as coverage from './coverage.mjs';
import * as dependencyGraph from './dependency-graph.mjs';
import * as inPageAsserter from './in-page-asserter.mjs';
import * as observedTestIds from './observed-testids.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { canonicalPath, isDirectory, isFile, isRecord } from './files.mjs';
import { withFileLock, withNamedLock, withProjectLock } from './locking.mjs';
import { localPath, projectsDir, workspace } from './paths.mjs';
import * as planExecution from './plan-execution.mjs';
import * as projects from './projects.mjs';
import * as reporting from './reporting.mjs';
import * as runtimeLog from './runtime-log.mjs';
import { sessionId, withSession } from './task-context.mjs';
import * as taskReportData from './task-report-data.mjs';
import { freezeDesignPlan } from './testing/index.mjs';
import { caseSkill } from './workspace-settings.mjs';
import { Alignment, Font, PatternFill, Workbook, loadWorkbook } from './xlsx.mjs';

export const COLUMNS = [
  ['id', '用例编号', 12],
  ['module', '子项目', 14],
  ['title', '用例标题', 32],
  ['type', '操作类型', 10],
  ['priority', '优先级', 8],
  ['preconditions', '前置条件', 24],
  ['steps', '操作步骤', 50],
  ['expected', '预期结果', 40],
  ['status', '执行结果', 10],
  ['note', '备注', 40],
  ['replay', '回放用例', 22],
];

export const FUNCTIONAL_FIELDS = [
  'description', 'author', 'remarks', 'source', 'requirement_ids',
  'business_path', 'prefix', 'needs_reverify', 'reverify_reason',
  'feature_id', 'feature_name', 'scenario_id', 'scenario_type', 'scenario_name', 'covers',
];

export const ALIASES = Object.freeze({
  编号: 'id',
  用例ID: 'id',
  模块: 'module',
  标题: 'title',
  用例名称: 'title',
  类型: 'type',
  步骤: 'steps',
  测试步骤: 'steps',
  期望结果: 'expected',
  结果: 'status',
  是否通过: 'status',
});

export const PRIORITY_ALIASES = Object.freeze({
  p0: 'P0', 高: 'P0', 高优: 'P0', 高风险: 'P0', high: 'P0', critical: 'P0',
  p1: 'P1', 中: 'P1', 中优: 'P1', 中风险: 'P1', medium: 'P1', normal: 'P1',
  p2: 'P2', 低: 'P2', 低优: 'P2', 低风险: 'P2', low: 'P2',
});

export const STATUS = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });
export const FILL = Object.freeze({ 通过: 'E2F0D9', 失败: 'FCE4D6' });

const selectedFolderScope = new AsyncLocalStorage();

const SKILL_TEMPLATE = `---
name: autoskill-cases
description: autoSkill 内部读取的测试用例表（Excel），由同一技能执行和汇报；用户无需另行调用。整个文件夹可以替换成同名的另一份用例。
---
# 测试用例表

用例在本目录的内部编辑表（{file}），共 {count} 条{project}。该 11 列表供命令读写，不作为用户交付 Excel。
按上传 test-cases 规范生成的正式 14 列设计文档在 {delivery}；向用户提供正式文件，设计阶段执行结论为未执行。

执行本目录的用例表时，把当前任务进程的 \`AUTOSKILL_CASE_SKILL\` 设置为本 \`SKILL.md\` 所在目录，确保读取的是这一份表。
正在使用命名会话时，下面每条命令都继续使用相同的 \`--session\` 标识；不要切换到另一个任务的录制。以下示例省略了该全局前缀。

1. \`autoskill plan show\` 读出全部用例及初版报告编号。首份正式表按该回执的 SHA-256 核对，先交付独立的初版 Excel，再执行各行。
2. 按用例逐条执行：\`autoskill record start <项目>\` → 按「操作步骤」操作页面 → 用 \`autoskill check\` 写上「预期结果」→
   \`autoskill record stop --title <用例标题> --subproject <子项目> --plan <用例编号>\`。
3. 普通 \`record stop --plan\` 会安排候选验证；用 \`autoskill run-status <运行ID>\` 等待实际结果。正式14列 Excel 与内部结果同步回填，失败不因未入库而消失。
4. 无法自动执行的用例：\`autoskill plan mark <用例编号> 未执行 --note <原因>\`。
`;

export function normalizePriority(value) {
  if (value === null || value === undefined) return 'P1';
  const cleaned = String(value).trim();
  if (!cleaned) return 'P1';
  return PRIORITY_ALIASES[cleaned.toLowerCase()] ?? cleaned;
}

export function useFolder(folder, callback) {
  return selectedFolderScope.run(resolve(String(folder)), callback);
}

export function _folder(root = workspace()) {
  return selectedFolderScope.getStore() || caseSkill(root);
}

export function _file(root = workspace()) {
  const folder = _folder(root);
  if (isDirectory(folder)) {
    const found = readdirSync(folder)
      .filter((name) => name.endsWith('.xlsx') && !name.startsWith('~$') && isFile(join(folder, name)))
      .sort();
    if (found.length) return join(folder, found[0]);
  }
  return join(folder, 'cases.xlsx');
}

function missingSheetError(root = workspace()) {
  return new Error(`还没有用例表；先用 autoskill plan write <项目> --file <用例.json> 生成，或把用例 Excel 放到 ${_folder(root)}`);
}

export function _set_text_cell(sheet, row, column, value) {
  const cell = sheet.cell(row, column, value);
  cell.data_type = 's';
  cell.literalString = true;
  return cell;
}

export function _sheet_project(book) {
  return book.has('信息') ? String(book.getSheet('信息').cell(1, 2).value ?? '').trim() : '';
}

export function splitReplayRef(value) {
  const text = String(value ?? '').trim();
  const slash = text.indexOf('/');
  return slash === -1 ? [text, '', text] : [text.slice(0, slash), text.slice(slash + 1), text.slice(slash + 1)];
}

export function _managed_project(folder, root = workspace()) {
  try {
    const base = canonicalPath(projectsDir(root));
    const target = canonicalPath(folder);
    const rel = relative(base, target);
    if (!rel || rel.startsWith('..')) return null;
    const parts = rel.split(/[\\/]/);
    if (parts.length === 4 && parts[1] === 'testcases' && parts[2] === 'design-plans' && projects.ID.test(parts[0])) {
      return parts[0];
    }
    return null;
  } catch {
    return null;
  }
}

export function _open(root = workspace()) {
  const file = _file(root);
  if (!isFile(file)) throw missingSheetError(root);
  const book = loadWorkbook(file);
  const sheet = book.worksheets[0];
  const labels = new Map(COLUMNS.map(([, label, ], idx) => [label, COLUMNS[idx][0]]));
  const columns = {};
  for (const cell of sheet.row(1)) {
    const text = String(cell.value ?? '').trim();
    const key = labels.get(text) || ALIASES[text];
    if (key && !(key in columns)) columns[key] = cell.column;
  }
  if (!('id' in columns) || !('title' in columns)) {
    book.close();
    throw new Error(`用例表 ${file} 的第一行需要有「用例编号」和「用例标题」两列`);
  }
  let maxCol = sheet.max_column;
  for (const [key, label] of COLUMNS) {
    if (['status', 'note', 'replay'].includes(key) && !(key in columns)) {
      maxCol += 1;
      columns[key] = maxCol;
      const cell = sheet.cell(1, maxCol, label);
      cell.data_type = 's';
      cell.literalString = true;
    }
  }
  return [book, sheet, columns];
}

export function _save(book, root = workspace()) {
  const file = _file(root);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.autoskill-plan-${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    writeFileSync(temporary, '');
    if (isFile(file) && process.platform !== 'win32') {
      chmodSync(temporary, statSync(file).mode & 0o777);
    }
    book.save(temporary);
    renameSync(temporary, file);
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'EBUSY') {
      throw new Error(`用例表正被其他程序打开（例如 Excel），关闭后重试：${file}`);
    }
    throw error;
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
  return file;
}

export function _rows(sheet, columns) {
  const out = [];
  for (let number = 2; number <= sheet.max_row; number += 1) {
    if (sheet.cell(number, columns.id).value) {
      const row = {};
      for (const [key, column] of Object.entries(columns)) {
        row[key] = String(sheet.cell(number, column).value ?? '');
      }
      const status = row.status || '';
      const validValues = Object.values(STATUS);
      if (!validValues.includes(status)) {
        const unverified = ['Unverified', '未验证', '业务未验证'].includes(status) && row.replay;
        row.status = STATUS[status] ?? (unverified ? '失败' : '未执行');
      }
      out.push([number, row]);
    }
  }
  return out;
}

function summarizeSheet(sheet, columns) {
  const counts = { 未执行: 0, 通过: 0, 失败: 0 };
  for (const [, row] of _rows(sheet, columns)) {
    const key = row.status in counts ? row.status : '未执行';
    counts[key] += 1;
  }
  return counts;
}

export function _set_status(sheet, columns, number, status, note = null) {
  const cell = sheet.cell(number, columns.status, status);
  cell.data_type = 's';
  cell.literalString = true;
  cell.fill = status in FILL ? new PatternFill('solid', FILL[status]) : new PatternFill();
  if (note !== null && note !== undefined) {
    const noteCell = sheet.cell(number, columns.note, note);
    noteCell.data_type = 's';
    noteCell.literalString = true;
  }
}

function sheetProjects(projectId, root = workspace()) {
  const folder = _folder(root);
  const identities = new Set();
  if (projectId) identities.add(projectId);
  const managed = _managed_project(folder, root);
  if (managed) identities.add(managed);
  const binding = join(folder, 'execution-bindings.json');
  if (isFile(binding)) {
    const pid = JSON.parse(readFileSync(binding, 'utf8')).project_id;
    if (pid) identities.add(pid);
  }
  if (isFile(_file(root))) {
    const [book, sheet, columns] = _open(root);
    try {
      if (book.has('信息')) {
        const infoPid = String(book.getSheet('信息').cell(1, 2).value ?? '');
        if (infoPid) identities.add(infoPid);
      }
      for (const [, row] of _rows(sheet, columns)) {
        const prefix = (row.replay || '').split('/')[0];
        if (prefix) identities.add(prefix);
      }
    } finally {
      book.close();
    }
  }
  return [...identities].filter((id) => typeof id === 'string' && projects.ID.test(id)).sort();
}

export function _sheet_lock(projectId, callback, root = workspace()) {
  const fn = typeof projectId === 'function' ? projectId : callback;
  const targetProjectId = typeof projectId === 'function' ? null : projectId;
  const lockFile = join(_folder(root), '.autoskill-plan.lock');
  const acquireProjectLocks = (ids, idx, runnerFn) => {
    if (idx >= ids.length) {
      return withFileLock(lockFile, () => {
        const updated = sheetProjects(targetProjectId, root);
        if (updated.some((id) => !ids.includes(id))) {
          return 'RETRY';
        }
        return runnerFn();
      }, root);
    }
    return withProjectLock(ids[idx], () => acquireProjectLocks(ids, idx + 1, runnerFn), root);
  };
  try {
    while (true) {
      const ids = sheetProjects(targetProjectId, root);
      const outcome = acquireProjectLocks(ids, 0, fn);
      if (outcome !== 'RETRY') return outcome;
    }
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      throw new Error(`用例表正被其他程序打开（例如 Excel），关闭后重试：${_file(root)}`);
    }
    throw error;
  }
}

export function _source_hash(row) {
  const picked = {};
  for (const [key] of COLUMNS.slice(0, 8)) {
    picked[key] = String(row?.[key] ?? '');
  }
  return executionInputs.contentHash(picked);
}

const VOLATILE_DESIGN_KEYS = new Set([
  'status', 'note', 'replay', 'execution_source', 'needs_reverify', 'reverify_reason',
]);

function canonicalDesignCase(item) {
  if (!isRecord(item)) return item;
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (!VOLATILE_DESIGN_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function computeDesignHash(designOrRows) {
  if (Array.isArray(designOrRows)) {
    return executionInputs.contentHash({ cases: designOrRows.map(canonicalDesignCase) });
  }
  if (isRecord(designOrRows)) {
    const payload = {
      ...(designOrRows.project_id ? { project_id: designOrRows.project_id } : {}),
      ...(Array.isArray(designOrRows.features) ? { features: designOrRows.features } : {}),
      ...(Array.isArray(designOrRows.scenarios)
        ? { scenarios: designOrRows.scenarios.map(canonicalDesignCase) }
        : {}),
      ...(Array.isArray(designOrRows.cases) ? { cases: designOrRows.cases.map(canonicalDesignCase) } : {}),
      ...(Array.isArray(designOrRows.out_of_scope) ? { out_of_scope: designOrRows.out_of_scope } : {}),
    };
    return executionInputs.contentHash(payload);
  }
  return executionInputs.contentHash(designOrRows ?? null);
}

function readDesignFreeze(folder) {
  const file = join(folder, 'design-freeze.json');
  if (!isFile(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function persistDesignFreeze(folder, projectId, designPayload, { designVersion = null, taskId = null, root = workspace() } = {}) {
  const designHash = computeDesignHash(designPayload);
  const previous = readDesignFreeze(folder);
  let nextVersion;
  if (designVersion !== null && designVersion !== undefined) {
    nextVersion = designVersion;
  } else if (previous?.design_hash === designHash && previous?.design_version) {
    nextVersion = previous.design_version;
  } else {
    const prevNum = Number.isInteger(previous?.design_version) ? previous.design_version : 0;
    nextVersion = prevNum + 1;
  }
  const frozenAt = new Date().toISOString();
  const record = {
    schema: 1,
    project_id: projectId,
    design_version: nextVersion,
    design_hash: designHash,
    frozen_at: frozenAt,
  };
  executionInputs.writeJson(join(folder, 'design-freeze.json'), record);
  if (projectId) {
    const effectiveTask = String(sessionId() || '').trim() || 'default';
    freezeDesignPlan(
      projectId,
      {
        features: Array.isArray(designPayload?.features) ? designPayload.features : [],
        scenarios: Array.isArray(designPayload?.scenarios) ? designPayload.scenarios : [],
        cases: Array.isArray(designPayload?.cases) ? designPayload.cases : [],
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

export function freezePlanDesign(projectId, { folder = null, designVersion = null, root = workspace() } = {}) {
  const targetFolder = folder
    ? resolve(String(folder))
    : (resolveProjectPlanFolder(projectId, { root }) || _folder(root));
  return useFolder(targetFolder, () => _sheet_lock(projectId, () => {
    const [book, sheet, columns] = _open(root);
    let rows;
    try {
      rows = _rows(sheet, columns).map(([, row]) => row);
    } finally {
      book.close();
    }
    let features = [];
    const covFile = join(targetFolder, 'coverage.json');
    if (isFile(covFile)) {
      try {
        const cov = JSON.parse(readFileSync(covFile, 'utf8'));
        if (Array.isArray(cov?.features)) features = cov.features;
      } catch { /* ignore unreadable coverage metadata */ }
    }
    const existingExec = planExecution._read({ root });
    const freeze = persistDesignFreeze(
      targetFolder,
      projectId,
      { project_id: projectId, features, cases: rows },
      { designVersion, taskId: existingExec?.task_id ?? null, root },
    );
    if (existingExec && existingExec.project_id === projectId) {
      const updatedExec = {
        ...existingExec,
        design_version: freeze.design_version,
        design_hash: freeze.design_hash,
      };
      executionInputs.writeJson(planExecution._file(root), updatedExec);
      planExecution._save(updatedExec, { root });
    }
    return {
      project_id: projectId,
      folder: targetFolder,
      ...freeze,
    };
  }, root));
}

function sourceRowsFor(rows, root = workspace()) {
  const folder = _folder(root);
  const sourceFile = join(folder, 'functional-design.json');
  if (!isFile(sourceFile)) return {};
  const source = JSON.parse(readFileSync(sourceFile, 'utf8'));
  const metadataFile = join(folder, 'design.json');
  const revision = isFile(metadataFile)
    ? executionInputs.contentHash(JSON.parse(readFileSync(metadataFile, 'utf8')))
    : null;
  if (source.online_revision !== revision) return {};
  const out = {};
  for (const row of rows) {
    const entry = source.rows?.[row.id];
    if (entry && entry.row_hash === _source_hash(row)) {
      out[row.id] = entry.document;
    }
  }
  return out;
}

export function sourceMetadata(root = workspace()) {
  const folder = _folder(root);
  if (!isFile(join(folder, 'functional-design.json')) || !isFile(_file(root))) return {};
  const [book, sheet, columns] = _open(root);
  try {
    return sourceRowsFor(_rows(sheet, columns).map(([, row]) => row), root);
  } finally {
    book.close();
  }
}

function normalizeDesignText(item) {
  const value = { ...item };
  for (const field of ['steps', 'expected']) {
    let lines = value[field];
    if (Array.isArray(lines)) {
      if (!lines.every((line) => typeof line === 'string')) {
        throw new Error(`设计字段 ${field} 需要文字或文字数组`);
      }
      if (field === 'steps') {
        lines = lines.map((line, i) => (/^\d+\.\s/.test(line) ? line : `${i + 1}. ${line}`));
      }
      value[field] = lines.join('\n');
    }
  }
  return value;
}

export function validateCaseCount(items, expected) {
  if (expected < 1) throw new Error('--expected-cases 需要填写根据验收目标确定的正整数');
  if (!Array.isArray(items)) throw new Error('用例文件需要是 JSON 数组，每项代表一条用例');
  if (items.length !== expected) {
    const guidance = expected === 1
      ? '请把通往同一目标的连续操作写进一条用例的 steps，把对应的检查写进 expected。'
      : '请按可独立验收的目标核对每条用例，然后重新提交。';
    throw new Error(`本次计划期望 ${expected} 条用例，设计文件实际有 ${items.length} 条。${guidance}`);
  }
}

function buildDesignRows(items) {
  if (!Array.isArray(items) || !items.length || !items.every((item) => isRecord(item) && item.title)) {
    throw new Error('用例文件需要是数组，每条至少有 title；可用字段：id module title type priority preconditions steps expected');
  }
  const numbers = new Map();
  const rows = [];
  items.forEach((item, idx) => {
    const number = idx + 1;
    const identity = item.id || `TC-${String(number).padStart(3, '0')}`;
    if (typeof identity !== 'string' || !identity.trim()) {
      throw new Error(`第 ${number} 行的用例编号需要是非空文字，省略 id 可按行自动编号`);
    }
    if (numbers.has(identity)) {
      throw new Error(`用例编号 ${identity} 重复，设计文件第 ${numbers.get(identity)} 行和第 ${number} 行需要不同编号`);
    }
    numbers.set(identity, number);
    rows.push({ ...normalizeDesignText(item), id: identity });
  });
  return rows;
}

function deliveryNextMessage(report) {
  if (report.status === 'ready') {
    return '请先按本次报告的 sha256 核对初版正式 14 列 Excel，用 initial_excel 交付独立副本。'
      + '宿主交付成功后沿用本次会话，按 autoskill plan show 逐条执行，录制结束时加 --plan <用例编号>。';
  }
  const recovery = report.code === 'delivery_conflict'
    ? '保留手工修改的 Excel，按回执核对 report_artifacts 中的冻结原件，处理文件冲突后'
    : '请先按回执中的错误修复导出条件，再';
  return `首份正式 14 列 Excel 尚待交付。${recovery}执行 autoskill task-report ${report.report_id} --retry，`
    + '从原任务快照恢复文件。回执为 ready 后核对 SHA-256 并交付初版，再继续执行本任务。';
}

function documentHash(sourceDoc) {
  if (!sourceDoc) return null;
  const file = resolve(String(sourceDoc));
  if (!isFile(file)) throw new Error(`找不到需求文档：${file}`);
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function checkDuplicate(projectId, items, sourceDocHash, requirement = null, root = workspace()) {
  if (planExecution.existingDelivery(projectId, items, sourceDocHash, { requirement, root }) === null) {
    return null;
  }
  const view = planExecution.describe({ root });
  if (view.task_id === null || view.task_id === undefined) return null;
  return {
    skill: _folder(root),
    excel: _file(root),
    cases: items.length,
    project: projectId,
    ...(view.requirement ? { requirement: view.requirement } : {}),
    excel_role: '内部编辑表（11 列），非用户交付 Excel',
    duplicate: true,
    task_id: view.task_id,
    delivery_excel: view.delivery_excel,
    initial_excel: view.initial_excel,
    initial_report_id: view.initial_report_id,
    test_report: view.test_report,
    next: '本次设计内容与当前会话已交付的版本一致，已复用原任务和正式 Excel；直接按原设计行执行，不要重复写表。',
  };
}

export function normalizeRoutePath(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text === 'about:blank' || text.startsWith('chrome-error:')) return '';
  if (/^https?:\/\//i.test(text)) {
    try {
      const parsed = new URL(text);
      const basePath = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
      const hash = parsed.hash && /^#!?\//.test(parsed.hash)
        ? parsed.hash.split('?')[0].replace(/\/+$/, '')
        : '';
      return hash ? `${basePath === '/' ? '/' : basePath}${hash}` : basePath;
    } catch {
      return '';
    }
  }
  if (text.startsWith('/')) {
    const qIdx = text.indexOf('?');
    const hashIdx = text.indexOf('#');
    if (hashIdx !== -1 && /^#!?\//.test(text.slice(hashIdx))) {
      const basePart = text.slice(0, qIdx !== -1 && qIdx < hashIdx ? qIdx : hashIdx).replace(/\/+$/, '') || '/';
      const hashPart = text.slice(hashIdx).split('?')[0].replace(/\/+$/, '');
      return `${basePart === '/' ? '/' : basePart}${hashPart}`;
    }
    const clean = text.split(/[?#]/, 1)[0].replace(/\/+$/, '');
    return clean || '/';
  }
  return '';
}

function collectInputRoutes(rawInput, options = {}) {
  const candidates = [];
  const pushList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) candidates.push(item);
  };
  pushList(options.visitedRoutes);
  pushList(options.visited_routes);
  if (options.route) candidates.push(options.route);
  if (isRecord(rawInput)) {
    pushList(rawInput.visited_routes);
    if (rawInput.route) candidates.push(rawInput.route);
    if (Array.isArray(rawInput.features)) {
      for (const feat of rawInput.features) {
        if (isRecord(feat) && feat.route) candidates.push(feat.route);
      }
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    const norm = normalizeRoutePath(item);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function filterObservedForRoutes(observed, visitedRoutes) {
  if (!observed || !Array.isArray(visitedRoutes) || visitedRoutes.length === 0) return observed;
  const routeSet = new Set(visitedRoutes.map((r) => normalizeRoutePath(r)).filter(Boolean));
  if (routeSet.size === 0) return observed;
  const filteredRoutes = {};
  const testids = new Set();
  for (const [route, ids] of Object.entries(observed.routes || {})) {
    if (!routeSet.has(normalizeRoutePath(route))) continue;
    filteredRoutes[route] = ids;
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (id) testids.add(id);
      }
    }
  }
  const filteredControls = {};
  for (const [route, list] of Object.entries(observed.controls || {})) {
    if (routeSet.has(normalizeRoutePath(route))) filteredControls[route] = list;
  }
  const allControls = (Array.isArray(observed.all_controls) ? observed.all_controls : []).filter(
    (ctrl) => routeSet.has(normalizeRoutePath(ctrl?.route || '')),
  );
  return {
    routes: filteredRoutes,
    all_testids: [...testids].sort(),
    controls: filteredControls,
    all_controls: allControls,
  };
}

function isSameTaskSession(existingExec, currentSession = sessionId() || '') {
  if (!existingExec) return true;
  const savedSess = String(existingExec.session || '').trim();
  const curSess = String(currentSession || '').trim();
  if (!savedSess && !curSess) return true;
  return savedSess === curSess;
}

function readPreviousRows(projectId, requirement, root = workspace()) {
  if (!isFile(_file(root))) return {};
  const existing = planExecution._read({ root });
  if (existing && !isSameTaskSession(existing, sessionId() || '')) return {};
  const existingReq = existing?.requirement || '';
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

function diffUpdates(previous, rows) {
  if (!Object.keys(previous).length) return [rows, null];
  const added = [];
  const modified = [];
  const unchanged = [];
  const incomingIds = new Set();
  const annotated = [];
  for (const item of rows) {
    const identity = item.id;
    incomingIds.add(identity);
    const comparable = {
      ...item,
      module: resolveRowModule(item),
      priority: normalizePriority(item.priority),
    };
    if (!(identity in previous)) {
      added.push(identity);
      annotated.push({ ...item, needs_reverify: true, reverify_reason: '本次新增用例，需验证' });
    } else if (_source_hash(comparable) !== _source_hash(previous[identity])) {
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

function resolveRowModule(item) {
  const explicit = String(item.module || '').trim();
  if (explicit) return explicit;
  const path = item.business_path;
  if (Array.isArray(path)) {
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const part = String(path[i] || '').trim();
      if (part) return part;
    }
  }
  return '未分组';
}

function createInitialDelivery(projectId, info, items, folder, sourceDocHash, requirement, root = workspace(), freeze = null) {
  const identity = executionInputs.contentHash(items);
  const destination = join(folder, 'exports', `functional-design-${identity.slice(0, 16)}-${randomUUID().replaceAll('-', '').slice(0, 8)}.xlsx`);
  return planExecution.initialize(projectId, info, items, destination, {
    sourceDocHash,
    requirement,
    ...(freeze ? { designVersion: freeze.design_version, designHash: freeze.design_hash } : {}),
    root,
  });
}

function buildExecutionDefinition(item, number) {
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
  const priority = normalizePriority(item.priority);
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

function updateExistingDelivery(existingExec, projectId, info, items, sourceDocHash, requirement, root = workspace(), freeze = null) {
  const current = Object.fromEntries(readSheet(false, root).cases.map((r) => [r.id, r]));
  const oldRowById = new Map(
    (Array.isArray(existingExec.rows) ? existingExec.rows : [])
      .map((saved) => [saved?.definition?.id || saved?.source_row?.id, saved])
      .filter(([id]) => Boolean(id)),
  );
  const cleanReq = typeof requirement === 'string' && requirement.trim()
    ? requirement.trim()
    : (existingExec.requirement || '');
  const nextRows = items.map((item, idx) => {
    const id = item.id || `TC-${String(idx + 1).padStart(3, '0')}`;
    const row = current[id];
    const rowHash = _source_hash(row);
    const designHash = planExecution._design_hash(row);
    const prevSaved = oldRowById.get(id);
    if (!item.needs_reverify && prevSaved && prevSaved.row_hash === rowHash && prevSaved.design_hash === designHash) {
      return {
        ...prevSaved,
        source_row: row,
      };
    }
    return {
      definition: buildExecutionDefinition(item, idx + 1),
      source_row: row,
      row_hash: rowHash,
      design_hash: designHash,
    };
  });
  const nextValue = {
    ...existingExec,
    project_id: projectId,
    session: sessionId() || existingExec.session || '',
    requirement: cleanReq,
    content_hash: executionInputs.contentHash(items),
    ...(freeze ? { design_version: freeze.design_version, design_hash: freeze.design_hash } : {}),
    source_doc_hash: sourceDocHash ?? existingExec.source_doc_hash ?? null,
    project: { id: projectId, name: info.name, base_url: info.base_url },
    bindings: Array.isArray(existingExec.bindings) ? [...existingExec.bindings] : [],
    manual_marks: isRecord(existingExec.manual_marks) ? { ...existingExec.manual_marks } : {},
    rows: nextRows,
  };
  planExecution.compactBindings(nextValue);
  executionInputs.writeJson(planExecution._file(root), nextValue);
  planExecution._save(nextValue, { root });
  planExecution.register(nextValue, { root });
  return planExecution.publish(nextValue, { root });
}


function buildDagAndReportTrack({ rawInput = null, effectiveSourceDoc = null, cleanRequirement = null, info = null } = {}) {
  let prdContent = null;
  if (effectiveSourceDoc) {
    const resolvedDoc = resolve(String(effectiveSourceDoc));
    if (isFile(resolvedDoc)) {
      const lower = resolvedDoc.toLowerCase();
      if (['.md', '.markdown', '.txt', '.json'].some((ext) => lower.endsWith(ext))) {
        prdContent = commandInput.readTextAuto(resolvedDoc);
      }
    }
  }
  const baseTrack = effectiveSourceDoc
    ? inPageAsserter.selectReportTrack({ prdPath: String(effectiveSourceDoc), prdContent })
    : inPageAsserter.selectReportTrack({});
  const reportTrack = {
    ...baseTrack,
    extracted_formulas: prdContent ? dependencyGraph.extractPrdFormulas(prdContent) : [],
  };

  const inferredDag = dependencyGraph.buildBoundedDag({
    targetPage: dependencyGraph.inferTargetPageRole(cleanRequirement || '', info),
    prompt: cleanRequirement || '',
    ...(isRecord(rawInput?.knowledge) ? { knowledge: rawInput.knowledge } : {}),
    ...(Array.isArray(rawInput?.nav_items) ? { navItems: rawInput.nav_items } : {}),
    ...(isRecord(rawInput?.endpoints) ? { endpoints: rawInput.endpoints } : {}),
    ...(isRecord(rawInput?.permissions) ? { permissions: rawInput.permissions } : {}),
    prdPath: effectiveSourceDoc,
  });
  const hasExplicitDag = isRecord(rawInput) && (
    isRecord(rawInput.dag_plan)
    || Array.isArray(rawInput.dag_nodes)
    || Array.isArray(rawInput.capabilities)
  );
  const dagPlan = hasExplicitDag
    ? {
      ...inferredDag,
      ...(isRecord(rawInput.dag_plan) ? rawInput.dag_plan : {}),
      ...(Array.isArray(rawInput.capabilities) ? { capabilities: rawInput.capabilities } : {}),
      ...(Array.isArray(rawInput.dag_nodes) ? { nodes: rawInput.dag_nodes } : {}),
      ...(Array.isArray(rawInput.degradation_notes) ? { degradation_notes: rawInput.degradation_notes } : {}),
    }
    : inferredDag;

  return { dagPlan, reportTrack };
}

function readSavedPlanTracks(folder, projectId = null, requirement = null, root = workspace()) {
  const file = join(folder, 'coverage.json');
  let saved = null;
  if (isFile(file)) {
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      saved = null;
    }
  }
  if (saved?.dag_plan && saved?.report_track) {
    return { dag_plan: saved.dag_plan, report_track: saved.report_track };
  }
  let info = null;
  if (projectId) {
    try {
      info = projects.meta(projectId, root);
    } catch {
      info = null;
    }
  }
  const { dagPlan, reportTrack } = buildDagAndReportTrack({
    rawInput: saved,
    effectiveSourceDoc: saved?.prd_path || null,
    cleanRequirement: requirement,
    info,
  });
  return {
    dag_plan: saved?.dag_plan || dagPlan,
    report_track: saved?.report_track || reportTrack,
  };
}

function saveCoverageMetadata(folder, projectId, design, extraMeta = {}) {
  const file = join(folder, 'coverage.json');
  if (!design || design.legacy) {
    try {
      if (isFile(file)) unlinkSync(file);
    } catch { /* ignore */ }
    return;
  }
  const dagPlan = isRecord(extraMeta.dag_plan) ? extraMeta.dag_plan : null;
  const reportTrack = isRecord(extraMeta.report_track) ? extraMeta.report_track : null;
  const capabilities = Array.isArray(extraMeta.capabilities)
    ? extraMeta.capabilities
    : (Array.isArray(dagPlan?.capabilities) ? dagPlan.capabilities : undefined);
  const dagNodes = Array.isArray(extraMeta.dag_nodes)
    ? extraMeta.dag_nodes
    : (Array.isArray(dagPlan?.nodes) ? dagPlan.nodes : undefined);
  const degradationNotes = Array.isArray(extraMeta.degradation_notes)
    ? extraMeta.degradation_notes
    : (Array.isArray(dagPlan?.degradation_notes) ? dagPlan.degradation_notes : undefined);
  const visitedRoutes = Array.isArray(extraMeta.visited_routes)
    ? [...new Set(extraMeta.visited_routes.map((r) => normalizeRoutePath(r)).filter(Boolean))]
    : [];
  const preservedCaseKeys = [
    'module', 'priority', 'preconditions', 'description', 'author',
    'remarks', 'source', 'requirement_ids', 'business_path', 'prefix',
  ];
  executionInputs.writeJson(file, {
    schema: 1,
    project_id: projectId,
    session: sessionId() || '',
    features: design.features,
    out_of_scope: design.out_of_scope,
    ...(visitedRoutes.length ? { visited_routes: visitedRoutes } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(dagNodes ? { dag_nodes: dagNodes } : {}),
    ...(degradationNotes ? { degradation_notes: degradationNotes } : {}),
    ...(extraMeta.prd_path ? { prd_path: extraMeta.prd_path } : {}),
    ...(dagPlan ? { dag_plan: dagPlan } : {}),
    ...(reportTrack ? { report_track: reportTrack } : {}),
    cases: design.cases.map((c) => {
      const extraFields = {};
      for (const key of preservedCaseKeys) {
        if (c[key] !== undefined && c[key] !== null && c[key] !== '') extraFields[key] = structuredClone(c[key]);
      }
      return {
        id: c.id,
        title: c.title,
        scenario: c.scenario_id,
        covers: design.caseScenarios?.get(c.id) || (Array.isArray(c.covers) && c.covers.length ? [...c.covers] : (c.scenario_id ? [c.scenario_id] : [])),
        type: c.type || '功能',
        ...extraFields,
        steps: c.steps || '',
        expected: c.expected || '',
      };
    }),
  });
}

function buildPlanRowExecutions(folder, pid, rows, root) {
  if (!pid || !Array.isArray(rows) || !rows.length) return {};
  const out = {};
  let latestByCase = null;
  useFolder(folder, () => {
    for (const row of rows) {
      if (!row?.id) continue;
      const ev = planExecution.evidence(pid, row, { root });
      if (ev?.result) {
        out[row.id] = {
          ...ev.result,
          case_id: row.id,
          ...(ev.current === false ? { stale_evidence: true } : {}),
        };
        continue;
      }
      const [refProj, replayCase] = splitReplayRef(row.replay);
      if (replayCase && (!refProj || refProj === pid)) {
        if (!latestByCase) latestByCase = reporting.latestResults(pid, root);
        const latest = latestByCase[replayCase];
        if (latest) {
          out[row.id] = {
            ...latest,
            case_id: row.id,
            ...(latest.case_content_hash ? { expected_case_content_hash: latest.case_content_hash } : {}),
          };
          continue;
        }
      }
      out[row.id] = { case_id: row.id, status: row.status || '未执行' };
    }
  });
  return out;
}

export function evaluateSavedCoverage(folder, projectId, rows = [], root = workspace()) {
  const file = join(folder, 'coverage.json');
  if (!isFile(file)) return null;
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const design = coverage.normalizeDesign({
      features: saved.features,
      cases: saved.cases,
      out_of_scope: saved.out_of_scope,
    }, { strictStructure: true });
    const pid = projectId || saved.project_id || null;
    const savedRoutes = Array.isArray(saved.visited_routes) && saved.visited_routes.length ? saved.visited_routes : null;
    const rawObserved = pid
      ? observedTestIds.loadObservedControls(pid, {
        root,
        ...(savedRoutes ? { activeRoutes: savedRoutes } : (saved.session ? { session: saved.session } : {})),
      })
      : { all_testids: [], all_controls: [] };
    const observed = filterObservedForRoutes(rawObserved, saved.visited_routes);
    const caseStatuses = Object.fromEntries((rows || []).map((r) => [r.id, r.status || '未执行']));
    const executions = buildPlanRowExecutions(folder, pid, rows, root);
    const designOutOfScope = Array.isArray(design.out_of_scope) ? design.out_of_scope : [];
    return coverage.evaluate(
      { ...design, out_of_scope: [] },
      {
        observed,
        caseStatuses,
        ...(Object.keys(executions).length > 0 ? { executions } : {}),
        outOfScope: designOutOfScope,
      },
    );
  } catch {
    return null;
  }
}

export function checkCoverage(projectId = null, { root = workspace() } = {}) {
  if (projectId) {
    const targetFolder = resolveProjectPlanFolder(projectId, { root });
    if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
      return useFolder(targetFolder, () => checkCoverageInternal(projectId, root));
    }
  }
  return checkCoverageInternal(projectId, root);
}

function checkCoverageInternal(projectId = null, root = workspace()) {
  const folder = _folder(root);
  let rows = [];
  let sheetProject = projectId;
  if (isFile(_file(root))) {
    const [book, sheet, columns] = _open(root);
    try {
      rows = _rows(sheet, columns).map(([, row]) => row);
      const meta = book.has('信息') ? book.getSheet('信息') : null;
      if (!sheetProject && meta) sheetProject = String(meta.cell(1, 2).value ?? '') || null;
    } finally {
      book.close();
    }
  }
  const report = evaluateSavedCoverage(folder, sheetProject, rows, root);
  if (!report) {
    const warning = '当前设计表尚未使用功能点 → 场景 → 用例三级结构，无法统计覆盖率；请使用三级结构重新 plan write';
    return {
      project: sheetProject || null,
      has_structure: false,
      coverage: { measured: false, passed: false, warnings: [warning] },
      coverage_warnings: [warning],
    };
  }
  const out = {
    project: sheetProject || null,
    has_structure: true,
    coverage: report,
  };
  if (report.warnings?.length) out.coverage_warnings = report.warnings;
  return out;
}

function parseDesignInput(file) {
  if (isRecord(file) || Array.isArray(file)) return file;
  try {
    return JSON.parse(commandInput.readTextAuto(String(file)));
  } catch (error) {
    throw new Error(`读不了用例文件 ${file}：${error.message}`);
  }
}

function writeInternal(projectId, file, {
  delivery = true,
  sourceDoc = null,
  prdPath = null,
  requirement = null,
  strictStructure = false,
  preserveBindings = false,
  isAppend = false,
  visitedRoutes = null,
  root = workspace(),
} = {}) {
  const effectiveSourceDoc = sourceDoc || prdPath || null;
  const started = performance.now();
  const folder = _folder(root);
  const managed = _managed_project(folder, root);
  if (managed !== null && managed !== projectId) {
    throw new Error('项目内设计表不能写入其他项目的用例');
  }
  const info = projects.get(projectId, { root });
  const rawInput = parseDesignInput(file);
  const effectiveVisitedRoutes = collectInputRoutes(rawInput, { visitedRoutes });
  const normalizedDesign = coverage.normalizeDesign(rawInput, { strictStructure });
  let items = buildDesignRows(normalizedDesign.cases).map((row) => ({ ...row, priority: normalizePriority(row.priority) }));
  const rawObserved = observedTestIds.loadObservedControls(projectId, { root });
  const normalizedOutOfScope = Array.isArray(normalizedDesign.out_of_scope) ? normalizedDesign.out_of_scope : [];
  const coverageReport = coverage.evaluate(
    { ...normalizedDesign, out_of_scope: [] },
    {
      observed: filterObservedForRoutes(rawObserved, effectiveVisitedRoutes),
      outOfScope: normalizedOutOfScope,
    },
  );
  if (strictStructure && !normalizedDesign.legacy && !coverageReport.passed) {
    const lines = ['设计覆盖不完整，已拒绝写入：', ...(coverageReport.warnings || [])];
    if (coverageReport.uncovered_scenarios?.length) {
      lines.push(`缺口：${coverageReport.uncovered_scenarios.join('、')}`);
    }
    lines.push(
      '请补齐场景与用例（输入拆正常/无效/边界，开关拆开/关，操作拆成功/失败），'
      + '确实不测的写入 out_of_scope:[{target,reason}] 后重新 plan write。登录前置不可写入 out_of_scope 豁免。',
    );
    throw new Error(lines.join('\n'));
  }
  const existingExec = delivery ? planExecution._read({ root }) : null;
  const cleanRequirement = typeof requirement === 'string' && requirement.trim() ? requirement.trim() : null;
  const sameSessionAndProject = Boolean(
    existingExec
    && existingExec.project_id === projectId
    && isSameTaskSession(existingExec, sessionId() || '')
    && (!cleanRequirement || !existingExec.requirement || existingExec.requirement === cleanRequirement),
  );
  const shouldPreserveExecution = Boolean(
    delivery
    && sameSessionAndProject
    && (
      preserveBindings
      || (Array.isArray(existingExec.bindings) && existingExec.bindings.length > 0)
      || (isRecord(existingExec.manual_marks) && Object.keys(existingExec.manual_marks).length > 0)
    ),
  );
  const sourceDocHash = documentHash(effectiveSourceDoc);
  const { dagPlan, reportTrack } = buildDagAndReportTrack({
    rawInput,
    effectiveSourceDoc,
    cleanRequirement,
    info,
  });
  const duplicate = delivery && sourceDocHash ? checkDuplicate(projectId, items, sourceDocHash, cleanRequirement, root) : null;
  if (duplicate !== null) {
    saveCoverageMetadata(folder, projectId, normalizedDesign, {
      capabilities: rawInput?.capabilities,
      dag_nodes: rawInput?.dag_nodes,
      degradation_notes: rawInput?.degradation_notes,
      prd_path: effectiveSourceDoc,
      dag_plan: dagPlan,
      report_track: reportTrack,
      visited_routes: effectiveVisitedRoutes,
    });
    rememberProjectPlanFolder(projectId, folder, root, { visitedRoutes: effectiveVisitedRoutes });
    if (!isAppend) resetExploratoryDrafts(projectId, info, root);
    duplicate.coverage = coverageReport;
    duplicate.dag_plan = dagPlan;
    duplicate.report_track = reportTrack;
    if (effectiveVisitedRoutes.length) duplicate.visited_routes = effectiveVisitedRoutes;
    if (coverageReport.warnings?.length) duplicate.coverage_warnings = coverageReport.warnings;
    runtimeLog.info('task', isAppend ? 'plan.append' : 'plan.write', {
      project_id: projectId,
      ms: runtimeLog.elapsedMs(started),
      meta: { cases: items.length, duplicate: true, requirement: cleanRequirement || '' },
    });
    return duplicate;
  }
  const previous = delivery ? readPreviousRows(projectId, cleanRequirement, root) : {};
  const [annotated, changes] = diffUpdates(previous, items);
  items = annotated;
  mkdirSync(folder, { recursive: true });
  const book = new Workbook();
  const sheet = book.active;
  sheet.title = '用例';
  sheet.append(COLUMNS.map(([, label]) => label));
  const statusColIndex = COLUMNS.findIndex(([key]) => key === 'status') + 1;
  const sourceRows = {};
  const writtenSheetRows = [];
  const preservedStatusRows = [];
  for (const item of items) {
    const prevRow = shouldPreserveExecution && !item.needs_reverify ? previous[item.id] : null;
    const status = prevRow?.status && Object.values(STATUS).includes(prevRow.status) ? prevRow.status : '未执行';
    const note = prevRow ? (prevRow.note || '') : (item.needs_reverify ? (item.reverify_reason || '') : '');
    const replay = prevRow ? (prevRow.replay || '') : '';
    const row = {
      ...item,
      module: resolveRowModule(item),
      steps: item.steps || '',
      priority: normalizePriority(item.priority),
      status,
      note,
      replay,
    };
    sheet.append(COLUMNS.map(([key]) => String(row[key] ?? '')));
    if (status in FILL && statusColIndex > 0) {
      preservedStatusRows.push([sheet.max_row, status]);
    }
    writtenSheetRows.push(row);
    const doc = {};
    for (const key of FUNCTIONAL_FIELDS) {
      if (key in item) doc[key] = item[key];
    }
    sourceRows[String(row.id)] = { row_hash: _source_hash(row), document: doc };
  }
  COLUMNS.forEach(([, , width], idx) => {
    const colIdx = idx + 1;
    sheet.column_dimensions[sheet.cell(1, colIdx).column_letter].width = width;
    sheet.cell(1, colIdx).font = new Font({ bold: true });
  });
  const align = new Alignment({ wrap_text: true, vertical: 'top' });
  for (const line of sheet.iter_rows({ min_row: 2 })) {
    for (const cell of line) {
      cell.data_type = 's';
      cell.literalString = true;
      cell.alignment = align;
    }
  }
  for (const [rowNum, rowStatus] of preservedStatusRows) {
    sheet.cell(rowNum, statusColIndex).fill = new PatternFill('solid', FILL[rowStatus]);
  }
  sheet.freeze_panes = 'A2';
  const effectiveReq = cleanRequirement || (shouldPreserveExecution ? (existingExec?.requirement || null) : null);
  const meta = book.create_sheet('信息');
  const pairs = [['项目', projectId], ['名称', info.name], ['被测地址', info.base_url]];
  if (effectiveReq) pairs.push(['需求', effectiveReq]);
  for (const pair of pairs) {
    meta.append(pair);
    const cell = meta.cell(meta.max_row, 2);
    cell.data_type = 's';
    cell.literalString = true;
  }
  const saved = _save(book, root);
  book.close();

  saveCoverageMetadata(folder, projectId, normalizedDesign, {
    capabilities: rawInput?.capabilities,
    dag_nodes: rawInput?.dag_nodes,
    degradation_notes: rawInput?.degradation_notes,
    prd_path: effectiveSourceDoc,
    dag_plan: dagPlan,
    report_track: reportTrack,
    visited_routes: effectiveVisitedRoutes,
  });
  rememberProjectPlanFolder(projectId, folder, root, { visitedRoutes: effectiveVisitedRoutes });
  if (!isAppend) resetExploratoryDrafts(projectId, info, root);
  if (delivery) {
    const metadataFile = join(folder, 'design.json');
    const revision = isFile(metadataFile)
      ? executionInputs.contentHash(JSON.parse(readFileSync(metadataFile, 'utf8')))
      : null;
    executionInputs.writeJson(join(folder, 'functional-design.json'), {
      schema: 1,
      online_revision: revision,
      rows: sourceRows,
    });
  }
  const freeze = delivery
    ? persistDesignFreeze(
      folder,
      projectId,
      { project_id: projectId, features: normalizedDesign.features ?? [], cases: items },
      { taskId: existingExec?.task_id ?? null, root },
    )
    : null;
  const published = delivery
    ? (shouldPreserveExecution
      ? updateExistingDelivery(existingExec, projectId, info, items, sourceDocHash, effectiveReq, root, freeze)
      : createInitialDelivery(projectId, info, items, folder, sourceDocHash, effectiveReq, root, freeze))
    : planExecution.describe({ root });
  const publicFile = delivery ? published.delivery_excel : null;
  const skillContent = SKILL_TEMPLATE
    .replace('{file}', basename(saved))
    .replace('{count}', String(items.length))
    .replace('{project}', `，项目 ${projectId}`)
    .replace('{delivery}', publicFile || '在线设计用例表的「下载 14 列 Excel」');
  writeFileSync(join(folder, 'SKILL.md'), skillContent, 'utf8');
  const hasPreservedExecuted = writtenSheetRows.some((r) => r.status === '通过' || r.status === '失败');
  const gate = shouldPreserveExecution && hasPreservedExecuted
    ? {
      ...executionGate(projectId, writtenSheetRows, root, { coverage: coverageReport }),
      coverage_gap: !coverageReport.passed,
    }
    : {
      task_complete: false,
      can_claim_done: false,
      execution_gate: 'NOT_STARTED',
      executed_cases: 0,
      published_cases_count: Object.keys(_current_cases(projectId, root)).length,
      unpublished_passed_cases: [],
      coverage_gap: !coverageReport.passed,
      next_required_action: `${!coverageReport.passed ? `${coverageReport.next_required_action}；` : ''}仅完成建表，尚未执行任何用例；禁止此时宣称测试完成，请立即执行 qa start / qa batch / case submit --wait`,
    };
  const result = {
    skill: folder,
    excel: saved,
    cases: items.length,
    project: projectId,
    excel_role: '内部编辑表（11 列），非用户交付 Excel',
    delivery_excel: publicFile,
    ...published,
    ...(freeze ? { design_version: freeze.design_version, design_hash: freeze.design_hash } : {}),
    ...gate,
    coverage: coverageReport,
    dag_plan: dagPlan,
    report_track: reportTrack,
    ...(effectiveVisitedRoutes.length ? { visited_routes: effectiveVisitedRoutes } : {}),
    ...(isAppend ? { appended: true } : {}),
    ...(coverageReport.warnings?.length ? { coverage_warnings: coverageReport.warnings } : {}),
    next: delivery ? deliveryNextMessage(published.test_report) : '可在在线设计用例表下载正式 14 列 Excel。',
  };
  if (effectiveReq) result.requirement = effectiveReq;
  if (changes) result.changes = changes;
  runtimeLog.info('task', isAppend ? 'plan.append' : 'plan.write', {
    project_id: projectId,
    ms: runtimeLog.elapsedMs(started),
    meta: { cases: items.length, duplicate: false, requirement: effectiveReq || '' },
  });
  return result;
}

export function write(projectId, file, options = {}) {
  const explicitSess = String(options.session ?? options.taskId ?? options.task_id ?? '').trim();
  if (explicitSess && explicitSess !== String(sessionId() || '').trim()) {
    return withSession(explicitSess, () => write(projectId, file, { ...options, session: '', taskId: '' }));
  }
  const delivery = options.delivery ?? true;
  const sourceDoc = options.sourceDoc ?? options.source_doc ?? null;
  const prdPath = options.prdPath ?? options.prd ?? options.prd_path ?? null;
  const requirement = options.requirement ?? null;
  const strictStructure = Boolean(options.strictStructure ?? options.strict_structure ?? false);
  const preserveBindings = Boolean(options.preserveBindings ?? options.preserve_bindings ?? false);
  const visitedRoutes = options.visitedRoutes ?? options.visited_routes ?? (options.route ? [options.route] : null);
  const root = options.root ?? workspace();
  return _sheet_lock(
    projectId,
    () => writeInternal(projectId, file, {
      delivery,
      sourceDoc,
      prdPath,
      requirement,
      strictStructure,
      preserveBindings,
      visitedRoutes,
      root,
    }),
    root,
  );
}

function normalizeOutOfScopeItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ target: item.trim(), reason: '未说明原因' });
    } else if (isRecord(item)) {
      const target = String(item.target ?? item.name ?? item.id ?? '').trim();
      if (target) {
        out.push({ target, reason: String(item.reason || '未说明原因').trim() || '未说明原因' });
      }
    }
  }
  return out;
}

function mergeFeaturesList(baseFeatures, deltaFeatures) {
  const merged = (Array.isArray(baseFeatures) ? baseFeatures : []).map((f) => structuredClone(f));
  const indexById = new Map();
  merged.forEach((feat, idx) => {
    const fid = String(feat?.id || '').trim();
    if (fid) indexById.set(fid, idx);
  });
  for (const rawFeat of Array.isArray(deltaFeatures) ? deltaFeatures : []) {
    if (!isRecord(rawFeat)) throw new Error('增量 features 中的功能点必须是 JSON 对象');
    const fid = String(rawFeat.id || '').trim();
    if (!fid) throw new Error('增量 features 中的功能点缺少 id');
    if (!indexById.has(fid)) {
      indexById.set(fid, merged.length);
      merged.push(structuredClone(rawFeat));
      continue;
    }
    const existing = merged[indexById.get(fid)];
    for (const field of ['name', 'module', 'kind', 'route', 'rules']) {
      if (rawFeat[field] !== undefined && rawFeat[field] !== null && String(rawFeat[field]).trim() !== '') {
        existing[field] = String(rawFeat[field]).trim();
      }
    }
    const incomingControls = Array.isArray(rawFeat.controls)
      ? rawFeat.controls.map((c) => String(c || '').trim()).filter(Boolean)
      : [];
    if (incomingControls.length) {
      const existingControls = Array.isArray(existing.controls)
        ? existing.controls.map((c) => String(c || '').trim()).filter(Boolean)
        : [];
      existing.controls = [...new Set([...existingControls, ...incomingControls])];
    }
    const incomingOptions = Array.isArray(rawFeat.options)
      ? rawFeat.options.map((o) => String(o || '').trim()).filter(Boolean)
      : [];
    if (incomingOptions.length) {
      const existingOptions = Array.isArray(existing.options)
        ? existing.options.map((o) => String(o || '').trim()).filter(Boolean)
        : [];
      existing.options = [...new Set([...existingOptions, ...incomingOptions])];
    }
    const existingScenarios = Array.isArray(existing.scenarios) ? [...existing.scenarios] : [];
    const scIdxById = new Map();
    existingScenarios.forEach((sc, idx) => {
      const sid = String(sc?.id || '').trim();
      if (sid) scIdxById.set(sid, idx);
    });
    for (const rawSc of Array.isArray(rawFeat.scenarios) ? rawFeat.scenarios : []) {
      if (!isRecord(rawSc)) throw new Error(`功能点 ${fid} 的增量场景必须是 JSON 对象`);
      const sid = String(rawSc.id || '').trim();
      if (!sid) throw new Error(`功能点 ${fid} 的增量场景缺少 id`);
      if (scIdxById.has(sid)) {
        const idx = scIdxById.get(sid);
        existingScenarios[idx] = { ...existingScenarios[idx], ...structuredClone(rawSc), id: sid };
      } else {
        scIdxById.set(sid, existingScenarios.length);
        existingScenarios.push(structuredClone(rawSc));
      }
    }
    existing.scenarios = existingScenarios;
  }
  return merged;
}

function nextAutoCaseId(usedIds, startNum) {
  let num = Math.max(1, startNum);
  while (usedIds.has(`TC-${String(num).padStart(3, '0')}`)) {
    num += 1;
  }
  return `TC-${String(num).padStart(3, '0')}`;
}

function mergeCasesList(baseCases, deltaCases) {
  const merged = (Array.isArray(baseCases) ? baseCases : []).map((c) => structuredClone(c));
  const indexById = new Map();
  const usedIds = new Set();
  merged.forEach((c, idx) => {
    const cid = String(c?.id || '').trim();
    if (cid) {
      indexById.set(cid, idx);
      usedIds.add(cid);
    }
  });
  for (const rawCase of Array.isArray(deltaCases) ? deltaCases : []) {
    if (!isRecord(rawCase)) throw new Error('增量 cases 中的用例必须是 JSON 对象');
    let cid = String(rawCase.id || '').trim();
    if (!cid) {
      cid = nextAutoCaseId(usedIds, merged.length + 1);
    }
    if (indexById.has(cid)) {
      const idx = indexById.get(cid);
      const prev = merged[idx];
      const next = { ...prev, ...structuredClone(rawCase), id: cid };
      const hasExplicitCovers = Object.hasOwn(rawCase, 'covers') || Object.hasOwn(rawCase, 'scenarios');
      const hasNewSingleScenario = Object.hasOwn(rawCase, 'scenario') || Object.hasOwn(rawCase, 'scenario_id');
      if (!hasExplicitCovers && hasNewSingleScenario) {
        Reflect.deleteProperty(next, 'covers');
      }
      merged[idx] = next;
    } else {
      usedIds.add(cid);
      indexById.set(cid, merged.length);
      merged.push({ ...structuredClone(rawCase), id: cid });
    }
  }
  return merged;
}

function mergeOutOfScopeList(baseList, deltaList) {
  const merged = [];
  const indexByTarget = new Map();
  for (const item of [...normalizeOutOfScopeItems(baseList), ...normalizeOutOfScopeItems(deltaList)]) {
    if (!indexByTarget.has(item.target)) {
      indexByTarget.set(item.target, merged.length);
      merged.push({ ...item });
    } else if (item.reason && item.reason !== '未说明原因') {
      merged[indexByTarget.get(item.target)].reason = item.reason;
    }
  }
  return merged;
}

function readExistingStructuredDesign(projectId, root = workspace()) {
  const folder = _folder(root);
  const covFile = join(folder, 'coverage.json');
  if (!isFile(_file(root)) || !isFile(covFile)) return null;
  const existingExec = planExecution._read({ root });
  if (existingExec && (existingExec.project_id !== projectId || !isSameTaskSession(existingExec, sessionId() || ''))) {
    return null;
  }
  let savedCov;
  try {
    savedCov = JSON.parse(readFileSync(covFile, 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(savedCov) || !Array.isArray(savedCov.features)) return null;
  if (savedCov.project_id && savedCov.project_id !== projectId) return null;
  if (savedCov.session && !isSameTaskSession({ session: savedCov.session }, sessionId() || '')) return null;
  const shown = readSheet(false, root);
  if (shown.project && shown.project !== projectId) return null;
  const rowById = new Map((shown.cases || []).map((r) => [r.id, r]));
  const excludedSheetKeys = new Set([
    'status', 'note', 'replay', 'execution_source', 'needs_reverify', 'reverify_reason',
  ]);
  const baseCases = [];
  const seenCaseIds = new Set();
  for (const covCase of Array.isArray(savedCov.cases) ? savedCov.cases : []) {
    if (!isRecord(covCase) || !covCase.id) continue;
    const cid = String(covCase.id).trim();
    const sheetRow = rowById.get(cid);
    const cleanedRow = sheetRow
      ? Object.fromEntries(Object.entries(sheetRow).filter(([k]) => !excludedSheetKeys.has(k)))
      : {};
    const covers = Array.isArray(covCase.covers) && covCase.covers.length
      ? [...covCase.covers]
      : (Array.isArray(sheetRow?.covers) && sheetRow.covers.length ? [...sheetRow.covers] : undefined);
    const scenario = covCase.scenario || sheetRow?.scenario_id || (covers ? covers[0] : undefined);
    baseCases.push({
      ...covCase,
      ...cleanedRow,
      id: cid,
      ...(scenario ? { scenario } : {}),
      ...(covers ? { covers } : {}),
    });
    seenCaseIds.add(cid);
  }
  for (const [cid, sheetRow] of rowById.entries()) {
    if (seenCaseIds.has(cid)) continue;
    const cleanedRow = Object.fromEntries(Object.entries(sheetRow).filter(([k]) => !excludedSheetKeys.has(k)));
    if (cleanedRow.scenario_id || (Array.isArray(cleanedRow.covers) && cleanedRow.covers.length)) {
      baseCases.push({
        ...cleanedRow,
        ...(cleanedRow.scenario_id && !cleanedRow.scenario ? { scenario: cleanedRow.scenario_id } : {}),
      });
    }
  }
  return {
    savedCov,
    features: savedCov.features,
    cases: baseCases,
    out_of_scope: Array.isArray(savedCov.out_of_scope) ? savedCov.out_of_scope : [],
    visited_routes: Array.isArray(savedCov.visited_routes) ? savedCov.visited_routes : [],
  };
}

export function readSourceDesign(projectId, { root = workspace() } = {}) {
  if (!projectId) return null;
  const curSess = sessionId() || '';
  const targetFolder = resolveSessionPlanFolder(projectId, curSess, root);
  if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
    return useFolder(targetFolder, () => readExistingStructuredDesign(projectId, root));
  }
  return readExistingStructuredDesign(projectId, root);
}

function resolveSessionPlanFolder(projectId, curSess = sessionId() || '', root = workspace()) {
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
      const exec = planExecution._read({ root });
      if (isSameTaskSession(exec, curSess)) return currentFolder;
    }
  }
  if (!projectId) return null;
  const cleanSess = String(curSess || '').trim();
  if (cleanSess) {
    const [chosen, matches] = planExecution.registered(projectId, cleanSess, { root });
    if (chosen?.folder && hasWorkbookInFolder(chosen.folder, root)) return chosen.folder;
    if (matches.length === 1 && hasWorkbookInFolder(matches[0]?.folder, root)) return matches[0].folder;
    return null;
  }
  return resolveProjectPlanFolder(projectId, { root });
}

export function append(projectId, deltaPayload, options = {}) {
  const explicitSess = String(options.session ?? options.taskId ?? options.task_id ?? '').trim();
  if (explicitSess && explicitSess !== String(sessionId() || '').trim()) {
    return withSession(explicitSess, () => append(projectId, deltaPayload, { ...options, session: '', taskId: '' }));
  }
  const delivery = options.delivery ?? true;
  const sourceDoc = options.sourceDoc ?? options.source_doc ?? null;
  const prdPath = options.prdPath ?? options.prd ?? options.prd_path ?? null;
  const requirement = options.requirement ?? null;
  const strictStructure = Boolean(options.strictStructure ?? options.strict_structure ?? false);
  const visitedRoutes = options.visitedRoutes ?? options.visited_routes ?? (options.route ? [options.route] : null);
  const root = options.root ?? workspace();
  const curSess = sessionId() || '';
  const targetFolder = resolveSessionPlanFolder(projectId, curSess, root);

  const runAppend = () => _sheet_lock(projectId, () => {
    const rawDelta = parseDesignInput(deltaPayload);
    if (!isRecord(rawDelta)) {
      throw new Error('plan append 输入需要是包含 features 或 cases 的三级结构 JSON 对象');
    }
    const existing = readExistingStructuredDesign(projectId, root);
    if (!existing) {
      return writeInternal(projectId, rawDelta, {
        delivery,
        sourceDoc,
        prdPath,
        requirement,
        strictStructure,
        visitedRoutes,
        root,
      });
    }
    const deltaRoutes = collectInputRoutes(rawDelta, { visitedRoutes });
    const mergedVisitedRoutes = [...new Set([
      ...existing.visited_routes.map((r) => normalizeRoutePath(r)).filter(Boolean),
      ...deltaRoutes,
    ])];
    const mergedPayload = {
      ...(isRecord(existing.savedCov.dag_plan) ? { dag_plan: existing.savedCov.dag_plan } : {}),
      ...(Array.isArray(existing.savedCov.capabilities) ? { capabilities: existing.savedCov.capabilities } : {}),
      ...(Array.isArray(existing.savedCov.dag_nodes) ? { dag_nodes: existing.savedCov.dag_nodes } : {}),
      ...(Array.isArray(existing.savedCov.degradation_notes) ? { degradation_notes: existing.savedCov.degradation_notes } : {}),
      ...rawDelta,
      features: mergeFeaturesList(existing.features, rawDelta.features),
      cases: mergeCasesList(existing.cases, rawDelta.cases),
      out_of_scope: mergeOutOfScopeList(existing.out_of_scope, rawDelta.out_of_scope),
      ...(mergedVisitedRoutes.length ? { visited_routes: mergedVisitedRoutes } : {}),
    };
    return writeInternal(projectId, mergedPayload, {
      delivery,
      sourceDoc: sourceDoc ?? existing.savedCov.prd_path ?? null,
      prdPath: prdPath ?? existing.savedCov.prd_path ?? null,
      requirement,
      strictStructure,
      preserveBindings: true,
      isAppend: true,
      visitedRoutes: mergedVisitedRoutes,
      root,
    });
  }, root);

  if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
    return useFolder(targetFolder, runAppend);
  }
  return runAppend();
}

export function show({ recording = false, projectId = null, taskId = null, folder = null, root = workspace() } = {}) {
  if (folder || projectId || taskId) {
    const targetFolder = resolveProjectPlanFolder(projectId, { folder, taskId, root });
    if (!targetFolder && taskId) throw new Error(`找不到指定的设计任务：${taskId}`);
    if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
      return useFolder(targetFolder, () => _sheet_lock(projectId || null, () => readSheet(recording, root), root));
    }
  }
  if (!isDirectory(_folder(root))) throw missingSheetError(root);
  return _sheet_lock(null, () => readSheet(recording, root), root);
}

function readSheet(recording, root = workspace()) {
  const folder = _folder(root);
  const [book, sheet, columns] = _open(root);
  try {
    const meta = book.has('信息') ? book.getSheet('信息') : null;
    const project = meta ? String(meta.cell(1, 2).value ?? '') : '';
    const sheetRequirement = meta && meta.max_row >= 4 && String(meta.cell(4, 1).value ?? '') === '需求'
      ? String(meta.cell(4, 2).value ?? '').trim() || null
      : null;
    const rows = _rows(sheet, columns).map(([, row]) => row);
    const metadataFile = join(folder, 'design.json');
    const metadata = isFile(metadataFile) ? JSON.parse(readFileSync(metadataFile, 'utf8')) : null;
    const extraRows = metadata?.rows ?? {};
    for (const row of rows) {
      const extra = extraRows[row.id] ?? {};
      for (const key of FUNCTIONAL_FIELDS) {
        if (key in extra) row[key] = extra[key];
      }
    }
    const sources = sourceRowsFor(rows, root);
    const online = Boolean(metadata && project && !isFile(join(folder, 'functional-design.json')));
    const projectName = online ? projects.meta(project, root).name : null;
    for (const row of rows) {
      if (row.id in sources) Object.assign(row, sources[row.id]);
      if (projectName && !row.business_path) {
        row.business_path = [projectName, row.module || '未分组'];
      }
    }
    const execSources = planExecution.executionSources(rows, { root });
    for (const row of rows) {
      if (row.id in execSources) row.execution_source = execSources[row.id];
    }
    const freezeMeta = readDesignFreeze(folder);
    const draft = recording && metadata && 'version' in metadata ? { design_version: metadata.version } : {};
    if (freezeMeta) {
      if (!('design_version' in draft) && freezeMeta.design_version != null) draft.design_version = freezeMeta.design_version;
      if (freezeMeta.design_hash) draft.design_hash = freezeMeta.design_hash;
    }
    if (recording && online && !isFile(planExecution._file(root))) {
      const revision = casePlans._revision(folder, metadata);
      const ref = planExecution._reference(_file(root), root);
      draft.draft_task_id = `plan-${executionInputs.contentHash({ file: ref, revision }).slice(0, 32)}`;
    }
    const summary = summarizeSheet(sheet, columns);
    const covReport = evaluateSavedCoverage(folder, project || null, rows, root);
    const gate = executionGate(project || null, rows, root, { coverage: covReport });
    const tracks = readSavedPlanTracks(folder, project || null, sheetRequirement, root);
    let visitedRoutes = [];
    const covFile = join(folder, 'coverage.json');
    if (isFile(covFile)) {
      try {
        const parsedCov = JSON.parse(readFileSync(covFile, 'utf8'));
        if (Array.isArray(parsedCov?.visited_routes)) {
          visitedRoutes = parsedCov.visited_routes.map((r) => normalizeRoutePath(r)).filter(Boolean);
        }
      } catch { /* ignore */ }
    }
    return {
      skill: folder,
      excel: _file(root),
      project: project || null,
      cases: rows,
      summary,
      ...gate,
      ...(covReport ? { coverage: covReport } : {}),
      ...(covReport?.warnings?.length ? { coverage_warnings: covReport.warnings } : {}),
      ...tracks,
      ...(visitedRoutes.length ? { visited_routes: visitedRoutes } : {}),
      ...draft,
      ...planExecution.describe({ root }),
    };
  } finally {
    book.close();
  }
}

export function _find(sheet, columns, caseId) {
  const found = _rows(sheet, columns).find(([, row]) => row.id === caseId);
  return found ? found[0] : null;
}

export function mark(caseId, status, note = '', { manual = false, projectId = null, root = workspace() } = {}) {
  if (projectId) {
    const targetFolder = resolveProjectPlanFolder(projectId, { root });
    if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
      return useFolder(targetFolder, () => markInternal(caseId, status, note, { manual, root }));
    }
  }
  return markInternal(caseId, status, note, { manual, root });
}

function markInternal(caseId, status, note = '', { manual = false, root = workspace() } = {}) {
  return _sheet_lock(null, () => {
    const [book, sheet, columns] = _open(root);
    try {
      const number = _find(sheet, columns, caseId);
      if (number === null) throw new Error(`用例表里没有 ${caseId}`);
      const normalized = status === '阻塞' || status === 'Blocked' ? '未执行' : status;
      if (!Object.values(STATUS).includes(normalized)) {
        throw new Error('执行结果须为未执行、通过或失败');
      }
      if (normalized === '通过' && !manual) {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const projectId = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        const replayRaw = String(sheet.cell(number, columns.replay).value ?? '').trim();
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
      const saved = {
        case: caseId,
        status: normalized,
        excel: _save(book, root),
        summary: summarizeSheet(sheet, columns),
      };
      const published = planExecution.recordMark(caseId, normalized, note, status, { root });
      if (published && Object.keys(published).length) Object.assign(saved, published);
      if (normalized === '通过' || normalized === '失败' || status === '阻塞' || status === 'Blocked') {
        const meta = book.has('信息') ? book.getSheet('信息') : null;
        const proj = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
        browserDraft.clearDraftWritesForScope({
          projectId: proj,
          taskSessionId: sessionId() || '',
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

export function link(caseId, projectId, replayCase, assertions, { root = workspace() } = {}) {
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
        const replayCell = sheet.cell(number, columns.replay, `${projectId}/${replayCase}`);
        replayCell.data_type = 's';
        replayCell.literalString = true;
        if (!assertions) {
          const noteCell = sheet.cell(number, columns.note, '录制时没有写断言：只能证明动作可以完成');
          noteCell.data_type = 's';
          noteCell.literalString = true;
        }
        _save(book, root);
        if (managed !== null && isFile(join(folder, 'design.json'))) {
          casePlans.recordedBinding(projectId, caseId, replayCase, assertions, { root });
        }
      } finally {
        book.close();
      }
    }, root);
  } catch (error) {
    return { error: error.message };
  }
  runtimeLog.info('task', 'plan.link', { project_id: projectId, case_id: caseId, meta: { replay_case: replayCase } });
  return {
    case: caseId,
    replay: `${projectId}/${replayCase}`,
    next: 'autoskill run 回放后，结果会写回用例表',
  };
}

export function bindExecution(planCase, projectId, candidateCase, runId, options = {}) {
  const { folder = null, candidateId = null, candidate_id = null, sync: doSync = true, root = workspace() } = options;
  const cid = candidateId ?? candidate_id ?? null;
  try {
    return useFolder(folder || _folder(root), () => _sheet_lock(projectId, () => {
      const binding = planExecution.bind(planCase, projectId, candidateCase, runId, { candidateId: cid, root });
      return doSync ? { ...binding, sync: syncInternal(false, { runId, root }) } : binding;
    }, root));
  } catch (error) {
    return { error: error.message, case: planCase, run_id: runId };
  }
}

/** Bind many design rows in one workbook cycle (keeps batch case submit linear). */
export function bindExecutionBatch(entries, projectId, options = {}) {
  const { folder = null, candidateId = null, candidate_id = null, root = workspace() } = options;
  const cid = candidateId ?? candidate_id ?? null;
  const list = Array.isArray(entries) ? entries : [];
  try {
    return useFolder(folder || _folder(root), () => _sheet_lock(
      projectId,
      () => planExecution.bindBatch(
        list.map((entry) => ({ planCase: entry.planCase, candidateCase: entry.candidateCase, runId: entry.runId ?? null })),
        projectId,
        { candidateId: cid, root },
      ),
      root,
    ));
  } catch (error) {
    return list.map((entry) => ({ error: error.message, case: entry?.planCase, run_id: entry?.runId ?? null }));
  }
}

export function captureLinkedExecution(prepared, manifest, { root = workspace() } = {}) {
  useFolder(prepared.plan_path, () => {
    if (!isFile(_file(root)) || !isFile(planExecution._file(root))) return;
    _sheet_lock(prepared.project_id, () => {
      planExecution.captureLinked(prepared, manifest, { root });
    }, root);
  });
}

function isSmokeCase(caseObj) {
  if (!caseObj) return false;
  if (caseObj.kind === 'ui') {
    const auto = caseObj.extensions?.automation;
    const actions = Array.isArray(auto?.actions) ? auto.actions : [];
    const assertions = Array.isArray(auto?.assertions) ? auto.assertions : [];
    const hasInlineAssertion = actions.some((step) => isRecord(step) && Object.hasOwn(step, 'assertion'));
    return actions.length === 0 || (!hasInlineAssertion && assertions.length === 0);
  }
  if (caseObj.kind === 'api') {
    return !isRecord(caseObj.assertions) || !Number.isInteger(caseObj.assertions.status);
  }
  return false;
}

export function executionGate(projectId, rows, root = workspace(), { coverage: covReport = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const total = list.length;
  const executed = list.filter((row) => row.status === '通过' || row.status === '失败').length;
  const savedCases = projectId ? _current_cases(projectId, root) : {};
  const publishedCount = Object.keys(savedCases).length;
  const unpublishedPassed = [];
  const smokeCases = [];
  for (const row of list) {
    if (row.status !== '通过') continue;
    const replay = String(row.replay || '').trim();
    const slash = replay.indexOf('/');
    const replayId = slash === -1 ? replay : replay.slice(slash + 1);
    if (!replayId || !Object.hasOwn(savedCases, replayId)) {
      unpublishedPassed.push(row.id);
    } else if (isSmokeCase(savedCases[replayId]) && !smokeCases.includes(replayId)) {
      smokeCases.push(replayId);
    }
  }
  let gate = 'COMPLETE';
  let nextAction = '所有计划用例均已执行且通过项已入用例库，可核对报告交付';
  if (total > 0 && executed === 0) {
    gate = 'NOT_STARTED';
    nextAction = '仅完成建表/探页，尚未执行任何用例；禁止宣称测试完成，请立即执行 qa start / qa batch / case submit --wait';
  } else if (smokeCases.length > 0) {
    gate = 'SMOKE_CASES';
    nextAction = `以下入库用例只有导航或无断言，属于冒烟壳：${smokeCases.join(', ')}；请补全 actions/assertions 后用 case submit --update <ID> --wait 重新回放`;
  } else if (unpublishedPassed.length > 0) {
    gate = 'UNPUBLISHED_PASSES';
    nextAction = `存在 ${unpublishedPassed.length} 条通过用例（${unpublishedPassed.join(', ')}）未写入用例库，面板无法回放；请通过 case submit --wait 或 record stop --wait 入库`;
  } else if (covReport && covReport.passed === false) {
    gate = 'COVERAGE_GAP';
    const gaps = Array.isArray(covReport.uncovered_scenarios) && covReport.uncovered_scenarios.length
      ? `（缺口：${covReport.uncovered_scenarios.slice(0, 6).join('、')}${covReport.uncovered_scenarios.length > 6 ? ` 等共 ${covReport.uncovered_scenarios.length} 项` : ''}）`
      : '';
    nextAction = `${covReport.next_required_action || '存在覆盖缺口'}${gaps}`;
  } else if (executed < total) {
    gate = 'INCOMPLETE';
    nextAction = `仍有 ${total - executed} 条未执行用例；继续执行剩余项或在交付时明确标注未完成范围`;
  }
  const failImpacted = Array.isArray(covReport?.fail_impacted_scenarios) && covReport.fail_impacted_scenarios.length > 0
    ? covReport.fail_impacted_scenarios
    : null;
  const done = gate === 'COMPLETE';
  return {
    task_complete: done,
    can_claim_done: done,
    execution_gate: gate,
    executed_cases: executed,
    published_cases_count: publishedCount,
    unpublished_passed_cases: unpublishedPassed,
    ...(smokeCases.length ? { smoke_cases: smokeCases } : {}),
    ...(failImpacted ? { fail_impacted_scenarios: failImpacted } : {}),
    next_required_action: nextAction,
  };
}

export function _current_cases(projectId, root = workspace()) {
  try {
    if (!isDirectory(projects.path(projectId, root))) return {};
  } catch {
    return {};
  }
  return Object.fromEntries(projects.cases(projectId, { root }).map((c) => [c.id, c]));
}

export function sync(quietOrOptions = false, extraOptions = {}) {
  let quiet = false;
  let opts = extraOptions;
  if (isRecord(quietOrOptions)) {
    opts = quietOrOptions;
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

function syncInternal(quiet, { runId = null, root = workspace() } = {}) {
  try {
    return _sheet_lock(null, () => {
      const folder = _folder(root);
      const [book, sheet, columns] = _open(root);
      try {
        const metadataFile = join(folder, 'design.json');
        const design = isFile(metadataFile) ? JSON.parse(readFileSync(metadataFile, 'utf8')) : null;
        const managedProject = _managed_project(folder, root);
        const latest = {};
        const cases = {};
        let updated = 0;
        const execution = planExecution._read({ root });
        const designedRows = execution ? Object.fromEntries(show({ root }).cases.map((r) => [r.id, r])) : {};
        if (
          runId
          && execution
          && !execution.bindings.some((b) => b.run_id === runId && b.task_id === execution.task_id)
        ) {
          return planExecution.syncOriginal(runId, { root });
        }
        for (const [number, row] of _rows(sheet, columns)) {
          const bound = execution
            ? planExecution.evidence(execution.project_id, designedRows[row.id] || row, { root })
            : null;
          if (bound) {
            _set_status(sheet, columns, number, STATUS[bound.status], bound.reason);
            updated += 1;
            continue;
          }
          const slash = (row.replay || '').indexOf('/');
          const projectId = slash === -1 ? (row.replay || '') : row.replay.slice(0, slash);
          const replayCase = slash === -1 ? '' : row.replay.slice(slash + 1);
          if (!replayCase) continue;
          if (managedProject !== null && projectId !== managedProject) {
            _set_status(sheet, columns, number, '未执行', '关联属于其他项目，不能借用其执行结果');
            updated += 1;
            continue;
          }
          if (!(projectId in latest)) {
            latest[projectId] = reporting.latestResults(projectId, root);
            cases[projectId] = _current_cases(projectId, root);
          }
          const res = latest[projectId][replayCase];
          if (design !== null) {
            const ev = casePlans._evidence(projectId, row, design.rows?.[row.id] ?? {}, latest[projectId], cases[projectId], { root });
            _set_status(sheet, columns, number, casePlans.STATUS[ev.status], ev.reason);
            updated += 1;
            continue;
          }
          if (res) {
            const caseObj = cases[projectId][replayCase];
            if (!caseObj) {
              _set_status(sheet, columns, number, '未执行', '关联的用例已删除');
            } else {
              const item = taskReportData.currentCaseItem(projectId, caseObj, res, { root });
              _set_status(sheet, columns, number, STATUS[taskReportData.caseVerdict(item)], item.note || res.reason || '');
            }
            updated += 1;
          }
        }
        if (!updated && !execution) {
          return quiet ? null : { updated: 0, note: '没有已关联并回放过的用例；录制时加 --plan <用例编号> 关联' };
        }
        const rowsAfter = _rows(sheet, columns).map(([, row]) => row);
        const projForGate = execution?.project_id || managedProject || null;
        const covReport = evaluateSavedCoverage(folder, projForGate, rowsAfter, root);
        const result = {
          excel: _save(book, root),
          updated,
          summary: summarizeSheet(sheet, columns),
          ...executionGate(projForGate, rowsAfter, root, { coverage: covReport }),
        };
        if (execution) Object.assign(result, planExecution.publish(execution, { root }));
        runtimeLog.info('task', 'plan.sync', { run_id: runId, meta: { updated } });
        return result;
      } finally {
        book.close();
      }
    }, root);
  } catch (error) {
    if (quiet) {
      return String(error.message || error).includes('还没有用例表') ? null : { error: error.message };
    }
    throw error;
  }
}

function rememberProjectPlanFolder(projectId, folder, root = workspace(), { visitedRoutes = null } = {}) {
  if (!projectId || !folder) return;
  try {
    withNamedLock('case-plans', 'by-project', () => {
      const file = join(localPath(root), 'case-plans', 'by-project.json');
      const current = isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      const next = isRecord(current) ? current : {};
      const curSess = String(sessionId() || '').trim();
      const cleanRoutes = Array.isArray(visitedRoutes)
        ? [...new Set(visitedRoutes.map((r) => normalizeRoutePath(r)).filter(Boolean))]
        : [];
      const entry = {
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

export function plannedRoutes(projectId, { session = null, root = workspace() } = {}) {
  if (!projectId) return [];
  const effectiveSess = session !== null ? String(session || '').trim() : String(sessionId() || '').trim();
  const folder = resolveSessionPlanFolder(projectId, effectiveSess, root);
  const routes = new Set();
  if (folder) {
    const covFile = join(folder, 'coverage.json');
    if (isFile(covFile)) {
      try {
        const cov = JSON.parse(readFileSync(covFile, 'utf8'));
        for (const r of Array.isArray(cov?.visited_routes) ? cov.visited_routes : []) {
          const norm = normalizeRoutePath(r);
          if (norm) routes.add(norm);
        }
        for (const feat of Array.isArray(cov?.features) ? cov.features : []) {
          const norm = normalizeRoutePath(feat?.route || '');
          if (norm) routes.add(norm);
        }
      } catch {
        // Ignore unreadable coverage metadata.
      }
    }
  }
  const remembered = readRememberedPlanEntry(projectId, root);
  if (
    remembered
    && (!folder || resolve(remembered.folder) === resolve(folder))
    && (!effectiveSess || !remembered.session || remembered.session === effectiveSess)
    && Array.isArray(remembered.visited_routes)
  ) {
    for (const r of remembered.visited_routes) {
      const norm = normalizeRoutePath(r);
      if (norm) routes.add(norm);
    }
  }
  return [...routes];
}

export function recordPlannedRoute(projectId, rawUrlOrPath, { session = null, root = workspace() } = {}) {
  const norm = normalizeRoutePath(rawUrlOrPath);
  if (!projectId || !norm) return [];
  const effectiveSess = session !== null ? String(session || '').trim() : String(sessionId() || '').trim();
  const folder = resolveSessionPlanFolder(projectId, effectiveSess, root);
  if (!folder) return [];
  const current = plannedRoutes(projectId, { session: effectiveSess, root });
  if (current.includes(norm)) return current;
  const updated = [...current, norm];
  const covFile = join(folder, 'coverage.json');
  if (isFile(covFile)) {
    try {
      const cov = JSON.parse(readFileSync(covFile, 'utf8'));
      if (isRecord(cov)) {
        cov.visited_routes = updated;
        executionInputs.writeJson(covFile, cov);
      }
    } catch {
      // Ignore transient write errors on coverage metadata.
    }
  }
  try {
    withNamedLock('case-plans', 'by-project', () => {
      const file = join(localPath(root), 'case-plans', 'by-project.json');
      const map = isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      const next = isRecord(map) ? map : {};
      const prev = isRecord(next[projectId]) ? next[projectId] : { folder: resolve(String(folder)) };
      next[projectId] = {
        ...prev,
        folder: resolve(String(folder)),
        session: effectiveSess || prev.session || '',
        visited_routes: updated,
        updated_at: new Date().toISOString(),
      };
      executionInputs.writeJson(file, next);
    }, root);
  } catch {
    // Ignore transient index update errors.
  }
  return updated;
}

function resetExploratoryDrafts(projectId, info, root = workspace()) {
  try {
    const cfg = projects.config(projectId, root);
    const sites = [info?.base_url, info?.start_url, ...(cfg?.allowed_origins ?? [])]
      .map((u) => projects.siteOf(u))
      .filter(Boolean);
    browserDraft.clearProjectDrafts(projectId, { sites, session: sessionId() || '', root });
  } catch {
    // Exploratory draft reset must never fail plan write.
  }
}

function hasWorkbookInFolder(folder, root = workspace()) {
  if (!folder || !isDirectory(folder)) return false;
  return isFile(useFolder(folder, () => _file(root)));
}

function readRememberedPlanEntry(projectId, root = workspace(), session = null) {
  const file = join(localPath(root), 'case-plans', 'by-project.json');
  if (!isFile(file)) return null;
  try {
    const map = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(map)) return null;
    const cleanSess = typeof session === 'string' ? session.trim() : '';
    if (cleanSess) {
      const scoped = map[`${projectId}::${cleanSess}`];
      if (scoped?.folder && hasWorkbookInFolder(scoped.folder, root)) return scoped;
      const fallback = map[projectId];
      if (fallback?.session === cleanSess && fallback?.folder && hasWorkbookInFolder(fallback.folder, root)) {
        return fallback;
      }
      return null;
    }
    const entry = map[projectId];
    if (entry?.folder && hasWorkbookInFolder(entry.folder, root)) return entry;
  } catch {
    // Ignore malformed index file.
  }
  return null;
}

export function resolveProjectPlanFolder(projectId, { folder = null, taskId = null, root = workspace() } = {}) {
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
      const exec = planExecution._read({ root });
      taskOk = exec?.task_id === taskId;
    }
    const curSessForCurrent = String(sessionId() || '').trim();
    const sessOk = !curSessForCurrent || isSameTaskSession(planExecution._read({ root }), curSessForCurrent);
    if (projectOk && taskOk && sessOk) return currentFolder;
  }
  if (projectId) {
    const sess = String(sessionId() || '').trim();
    const [chosen, matches] = planExecution.registered(projectId, sess, { root });
    if (taskId) {
      const byTask = matches.find((item) => item?.task_id === taskId && hasWorkbookInFolder(item.folder, root));
      if (byTask) return byTask.folder;
      return null;
    }
    if (sess) {
      if (chosen?.folder && hasWorkbookInFolder(chosen.folder, root)) return chosen.folder;
      const scopedRemembered = readRememberedPlanEntry(projectId, root, sess);
      if (scopedRemembered?.folder) return scopedRemembered.folder;
      if (matches.length === 1 && hasWorkbookInFolder(matches[0]?.folder, root)) return matches[0].folder;
      return null;
    }
    const remembered = readRememberedPlanEntry(projectId, root);
    const latestReg = matches.find((item) => hasWorkbookInFolder(item?.folder, root)) ?? null;
    if (latestReg && remembered) {
      return String(remembered.updated_at || '') > String(latestReg.updated_at || '')
        ? remembered.folder
        : latestReg.folder;
    }
    if (latestReg) return latestReg.folder;
    if (remembered) return remembered.folder;
    try {
      const designDir = join(projects.path(projectId, root), 'testcases', 'design-plans');
      if (isDirectory(designDir)) {
        const dirs = readdirSync(designDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && hasWorkbookInFolder(join(designDir, d.name), root))
          .map((d) => {
            const sub = join(designDir, d.name);
            const xlsx = useFolder(sub, () => _file(root));
            return { folder: sub, mtime: statSync(xlsx).mtimeMs };
          })
          .sort((a, b) => b.mtime - a.mtime);
        if (dirs.length) return dirs[0].folder;
      }
    } catch {
      // Ignore missing project design-plans directory.
    }
  } else if (taskId) {
    const regFile = join(localPath(root), 'case-plans', 'registered.json');
    if (isFile(regFile)) {
      try {
        const rows = JSON.parse(readFileSync(regFile, 'utf8'));
        if (Array.isArray(rows)) {
          for (const row of [...rows].reverse()) {
            if (row?.task_id !== taskId || !row.folder) continue;
            const resolved = planExecution._folder(row.folder, root);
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

export function projectProgress(projectId, { folder = null, root = workspace() } = {}) {
  const activeFolder = resolveProjectPlanFolder(projectId, { folder, root });
  if (!activeFolder || !isDirectory(activeFolder)) return null;
  return useFolder(activeFolder, () => {
    if (!isFile(_file(root))) return null;
    const [book, sheet, columns] = _open(root);
    try {
      const rows = _rows(sheet, columns).map(([, row]) => row);
      const passed = rows.filter((r) => r.status === STATUS.Pass).length;
      const failed = rows.filter((r) => r.status === STATUS.Fail).length;
      const remainingCaseIds = rows.filter((r) => r.status === STATUS.NotRun).map((r) => r.id);
      const covReport = evaluateSavedCoverage(activeFolder, projectId, rows, root);
      const gate = executionGate(projectId, rows, root, { coverage: covReport });
      return {
        folder: activeFolder,
        total: rows.length,
        executed: rows.length - remainingCaseIds.length,
        passed,
        failed,
        unexecuted: remainingCaseIds.length,
        remaining_case_ids: remainingCaseIds,
        execution_gate: gate.execution_gate,
        task_complete: gate.task_complete,
        can_claim_done: gate.can_claim_done,
        next_required_action: gate.next_required_action,
      };
    } finally {
      book.close();
    }
  });
}

export const bind_execution = bindExecution;
export const capture_linked_execution = captureLinkedExecution;

const SAFE_PLAN_KEY_RE = /[^A-Za-z0-9._-]/g;

function taskDesignSnapshotFile(projectId, taskId, root = workspace()) {
  const safeProj = String(projectId || 'default').trim().replace(SAFE_PLAN_KEY_RE, '_');
  const safeTask = String(taskId || 'default').trim().replace(SAFE_PLAN_KEY_RE, '_');
  return join(localPath(root), 'design-plans', safeProj, `${safeTask}.json`);
}

export function persistTaskDesignSnapshot(projectId, designPlan, { session = '', taskId = '', root = workspace() } = {}) {
  const effectiveTask = String(taskId || session || sessionId() || 'default').trim() || 'default';
  const file = taskDesignSnapshotFile(projectId, effectiveTask, root);
  const record = {
    schema: 1,
    project_id: projectId,
    task_id: effectiveTask,
    design_version: designPlan?.design_version ?? null,
    design_hash: designPlan?.design_hash ?? null,
    frozen_at: designPlan?.frozen_at ?? null,
    features: Array.isArray(designPlan?.features) ? designPlan.features : [],
    scenarios: Array.isArray(designPlan?.scenarios) ? designPlan.scenarios : [],
    cases: Array.isArray(designPlan?.cases) ? designPlan.cases : [],
    out_of_scope: Array.isArray(designPlan?.out_of_scope) ? designPlan.out_of_scope : [],
    updated_at: new Date().toISOString(),
  };
  executionInputs.writeJson(file, record);
  return record;
}

export function readTaskDesignSnapshot(projectId, { session = '', taskId = '', root = workspace() } = {}) {
  const effectiveTask = String(taskId || session || sessionId() || 'default').trim() || 'default';
  const file = taskDesignSnapshotFile(projectId, effectiveTask, root);
  if (!isFile(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
