// Project/session design sheets with immutable revisions and evidence-derived read-only results.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as caseDocument from './case-document.mjs';
import { changeStamp, now } from './database.mjs';
import * as domain from './domain.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as fileChanges from './file-changes.mjs';
import { isDirectory, isFile, isRecord } from './files.mjs';
import { withNamedLock, withProjectLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';
import * as planExecution from './plan-execution.mjs';
import * as plan from './plan.mjs';
import { readRequirementRecords } from './project-files.mjs';
import * as projects from './projects.mjs';
import * as reporting from './reporting.mjs';
import { withSession, sessionId } from './task-context.mjs';
import * as taskReportData from './task-report-data.mjs';
import * as taskReports from './task-reports.mjs';
import * as taskState from './task-state.mjs';
import * as taskWorkbook from './task-workbook.mjs';
import { caseSkill } from './workspace-settings.mjs';
import { Alignment } from './xlsx.mjs';

const VIEW_CACHE_LIMIT = 64;
const viewCache = new Map();

export const EDITABLE = new Set([
  'id', 'module', 'title', 'type', 'priority', 'preconditions', 'steps', 'expected',
  'description', 'author', 'remarks', 'requirement_ids', 'source', 'business_path', 'prefix', 'covers',
]);
export const BUSINESS = [
  'id', 'module', 'title', 'type', 'preconditions', 'steps', 'expected', 'description', 'requirement_ids', 'covers',
];
export const STATUS = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });

export function _folder(projectId, session, root = workspace()) {
  if (typeof session !== 'string') throw new Error('会话标识需要是文字');
  const [reg] = planExecution.registered(projectId, session, { root });
  if (reg) return reg.folder;
  const normalized = session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session;
  const identity = normalized ? createHash('sha256').update(normalized, 'utf8').digest('hex') : 'default';
  return join(projects.path(projectId, root), 'testcases', 'design-plans', identity);
}

function withSelected(projectId, session, callback, root = workspace()) {
  const folder = _folder(projectId, session, root);
  const effectiveSession = session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session;
  return withSession(effectiveSession || null, () => plan.useFolder(
    folder,
    () => withProjectLock(projectId, () => plan._sheet_lock(projectId, () => callback(folder), root), root),
  ));
}

function readMetadata(folder, root = workspace()) {
  const file = join(folder, 'design.json');
  const meta = isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 0, rows: {} };
  for (const [identity, source] of Object.entries(plan.sourceMetadata(root))) {
    if (!meta.rows[identity]) meta.rows[identity] = {};
    Object.assign(meta.rows[identity], source);
  }
  return meta;
}

export function _revision(folder, meta, root = workspace()) {
  const file = join(folder, plan._file(root).split(/[\\/]/).pop());
  const wbHash = isFile(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
  return executionInputs.contentHash({ workbook: wbHash, metadata: meta });
}

export function requirements(projectId, { root = workspace() } = {}) {
  const rows = readRequirementRecords(projects.path(projectId, root)).map((item) => ({
    id: `legacy/${item.id}`,
    requirement_id: item.id,
    title: item.title ?? item.id,
    workflow_id: null,
  }));
  const documents = domain.read(projectId).documents;
  for (const [name, value] of Object.entries(documents)) {
    if (name.startsWith('workflows/') && name.endsWith('/requirements.json')) {
      const identity = name.split('/')[1];
      for (const item of value) {
        rows.push({
          id: `${identity}/${item.id}`,
          requirement_id: item.id,
          title: item.text ?? item.id,
          workflow_id: identity,
        });
      }
    }
  }
  return rows;
}

function designSnapshot(row, extra) {
  const value = {};
  for (const key of BUSINESS) {
    if (key === 'covers') {
      const rawCovers = extra.covers ?? row.covers;
      if (Array.isArray(rawCovers) && rawCovers.length > 0) {
        value.covers = structuredClone(rawCovers);
      }
      continue;
    }
    value[key] = structuredClone(key in extra ? extra[key] : (row[key] ?? ''));
  }
  value.requirement_ids = extra.requirement_ids ?? row.requirement_ids ?? [];
  if (extra.source) value.source = structuredClone(extra.source);
  if (extra.business_path) value.business_path = structuredClone(extra.business_path);
  return value;
}

function readHistory(folder) {
  const histDir = join(folder, 'history');
  if (!isDirectory(histDir)) return [];
  const records = [];
  for (const entry of readdirSync(histDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(histDir, entry.name, 'snapshot.json');
    if (!isFile(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    records.push({
      version: data.version,
      saved_at: data.saved_at,
      rows: data.rows.length,
      revision: data.revision,
    });
  }
  return records.sort((a, b) => b.version - a.version);
}

function readLegacy(projectId, session, root = workspace()) {
  return withSession(session || null, () => plan.useFolder(caseSkill(root), () => {
    const file = plan._file(root);
    if (!isFile(file)) return null;
    const shown = plan.show({ root });
    if (shown.project !== projectId) return null;
    return {
      file,
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
      cases: shown.cases.length,
    };
  }));
}

export function _evidence(projectId, row, extra, latest, current, { root = workspace() } = {}) {
  const candidate = planExecution.evidence(projectId, row, { root });
  if (candidate !== null) return candidate;
  const replay = row.replay || '';
  const slash = replay.indexOf('/');
  const linkedProject = slash === -1 ? replay : replay.slice(0, slash);
  const identity = slash === -1 ? '' : replay.slice(slash + 1);
  const binding = extra.binding || {};
  const value = {
    status: 'NotRun',
    actual: '',
    executor: '',
    environment: '',
    screenshots: [],
    reason: '尚未关联可执行用例',
    result: null,
    run_id: null,
    materialized_case_id: identity || null,
    binding_current: false,
    current: false,
  };
  if (!identity) {
    if (row.note) return { ...value, reason: `${row.note}；没有本行执行回执` };
    return value;
  }
  if (linkedProject !== projectId) {
    return { ...value, reason: '关联属于其他项目，不能借用其执行结果' };
  }
  const caseObj = current[identity];
  if (!caseObj) return { ...value, reason: '关联的可执行用例已不存在，需重新关联' };
  const designHash = executionInputs.contentHash(designSnapshot(row, extra));
  if (binding.design_hash !== designHash || binding.case_hash !== executionInputs.contentHash(caseObj)) {
    return { ...value, reason: '设计或关联用例已修改；需重新关联，并重新回放验证' };
  }
  value.binding_current = true;
  const result = latest[identity];
  if (!result) return { ...value, reason: '关联用例尚无真实执行结果' };
  if (binding.execution_after && result.started_at < binding.execution_after) {
    return { ...value, reason: '已有结果早于本次设计关联；请重新回放' };
  }
  const item = taskReportData.currentCaseItem(projectId, caseObj, result, { root });
  if (!item.result) return { ...value, reason: item.note };
  const detail = item.result.detail;
  const status = taskReportData.caseVerdict(item);
  let reason = result.reason || item.note;
  if (status === 'Pass' && !binding.design_mapped) {
    reason = '已完成关联用例的步骤和已配置检查；功能预期的覆盖关系待确认';
  }
  return {
    ...value,
    status,
    actual: result.actual || result.reason || '',
    executor: `autoSkill / ${result.engine}`,
    environment: projects.config(projectId, root).base_url,
    screenshots: (detail.screenshots || []).map((name) => `/api/runs/${result.run_id}/files/${name}`),
    reason,
    run_id: result.run_id,
    result: item.result,
    current: true,
    evidence_valid: item.evidence_valid,
  };
}

function buildView(projectId, session, folder, root = workspace()) {
  const meta = readMetadata(folder, root);
  const exists = isFile(plan._file(root));
  const shown = exists ? plan.show({ root }) : { cases: [] };
  if (shown.project && shown.project !== projectId) {
    throw new Error('该设计表属于其他项目，不能在当前项目修改');
  }
  const current = Object.fromEntries(projects.cases(projectId, { root }).map((item) => [item.id, item]));
  const latest = reporting.latestResults(projectId, root);
  const project = projects.get(projectId, { root });
  const rows = [];
  for (const item of shown.cases) {
    const extra = meta.rows[item.id] ?? {};
    const ev = _evidence(projectId, item, extra, latest, current, { root });
    const businessPath = item.business_path || [project.name, item.module || '未分组'];
    const covers = Array.isArray(extra.covers)
      ? structuredClone(extra.covers)
      : (Array.isArray(item.covers) ? structuredClone(item.covers) : undefined);
    rows.push({
      ...item,
      ...(covers !== undefined ? { covers } : {}),
      description: extra.description ?? item.title,
      author: extra.author ?? '',
      requirement_ids: extra.requirement_ids ?? [],
      remarks: extra.remarks ?? '',
      source: extra.source ?? '',
      prefix: extra.prefix ?? '',
      name: businessPath.join('-'),
      trace: businessPath[businessPath.length - 1],
      business_path: businessPath,
      status: ev.status,
      conclusion: STATUS[ev.status] ?? ev.status,
      actual: ev.actual,
      executor: ev.executor,
      environment: ev.environment,
      screenshots: ev.screenshots,
      evidence: ev,
    });
  }
  const summary = { NotRun: 0, Pass: 0, Fail: 0 };
  for (const r of rows) {
    if (r.status in summary) summary[r.status] += 1;
  }
  return {
    project: { id: projectId, name: project.name },
    session,
    exists,
    version: meta.version,
    revision: _revision(folder, meta, root),
    rows,
    columns: taskWorkbook.FIELDS.map((key, idx) => ({ key, label: taskWorkbook.HEADERS[idx] })),
    summary,
    history: readHistory(folder),
    requirements: requirements(projectId, { root }),
    available_cases: Object.values(current).map((item) => ({ id: item.id, title: item.title, kind: item.kind })),
    legacy: exists ? null : readLegacy(projectId, session, root),
    folder,
    note: '设计表不是可执行用例；执行字段只显示所关联用例的真实证据。设计改变后旧通过不会迁入新设计。',
  };
}

function planWatchFiles(projectId, folder, workbook, exists, root = workspace()) {
  const projectDir = projects.path(projectId, root);
  const files = [
    join(root, 'data-root.json'),
    join(localPath(root), 'case-plans', 'registered.json'),
    workbook,
    join(folder, 'design.json'),
    join(folder, 'coverage.json'),
    join(folder, 'execution-bindings.json'),
    join(folder, 'delivery-head.json'),
    join(projectDir, 'analysis', 'requirements.json'),
    join(projectDir, 'domain', 'HEAD.json'),
  ];
  const historyDir = join(folder, 'history');
  if (isDirectory(historyDir)) {
    for (const entry of readdirSync(historyDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const snap = join(historyDir, entry.name, 'snapshot.json');
        if (isFile(snap)) files.push(snap);
      }
    }
  }
  if (!exists) files.push(join(caseSkill(root), workbook.split(/[\\/]/).pop()));
  return files;
}

export function get(projectId, session = '', { root = workspace() } = {}) {
  return taskState.projection(() => {
    const cacheKey = `${String(root)}\0${projectId}\0${session}`;
    const dbStamp = JSON.stringify(changeStamp(root));
    const cached = viewCache.get(cacheKey);
    if (cached && cached[0] === dbStamp && taskState.stampsUnchanged(cached[1])) {
      return structuredClone(cached[2]);
    }
    const [selected, sessions] = planExecution.registered(projectId, session, { root });
    const actualSession = selected
      ? selected.session
      : (session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session);
    const lookupSession = actualSession === '' ? planExecution.DEFAULT_SESSION_SENTINEL : actualSession;
    const [result, watchFiles] = withSelected(projectId, lookupSession, (folder) => {
      const view = buildView(projectId, actualSession, folder, root);
      const res = { ...view, ...planExecution.describe({ root }), sessions };
      const wf = planWatchFiles(projectId, folder, plan._file(root), Boolean(res.exists), root);
      return [res, wf];
    }, root);
    const stamps = watchFiles.map((file) => executionInputs.cachedFileStamp(file));
    if (
      stamps.length <= 256
      && JSON.stringify(changeStamp(root)) === dbStamp
      && stamps.every((s) => s.length === 2 || fileChanges.reusable(s))
      && taskState.stampsUnchanged(stamps, { fresh: true })
    ) {
      if (viewCache.size >= VIEW_CACHE_LIMIT && !viewCache.has(cacheKey)) {
        viewCache.delete(viewCache.keys().next().value);
      }
      viewCache.set(cacheKey, [dbStamp, stamps, structuredClone(result)]);
    }
    return result;
  });
}

function checkRevision(folder, revision, root = workspace()) {
  const meta = readMetadata(folder, root);
  if (revision !== _revision(folder, meta, root)) {
    throw new Error('设计表已变化，请重新读取后再保存；原内容未覆盖');
  }
  return meta;
}

function archiveVersion(projectId, session, folder, meta, root = workspace()) {
  const file = plan._file(root);
  if (!isFile(file)) return;
  const target = join(folder, 'history', String(meta.version));
  if (isFile(join(target, 'snapshot.json'))) return;
  mkdirSync(target, { recursive: true });
  copyFileSync(file, join(target, 'cases.xlsx'));
  const snapshot = buildView(projectId, session, folder, root);
  snapshot.saved_at = now();
  executionInputs.writeJson(join(target, 'snapshot.json'), snapshot);
}

function validateRow(projectId, row, { update = false, root = workspace() } = {}) {
  if (!isRecord(row) || Object.keys(row).some((k) => !EDITABLE.has(k))) {
    throw new Error('设计只可修改定义、需求关联和备注；执行结果及证据字段只读');
  }
  if (!update && (typeof row.id !== 'string' || !row.id.trim() || typeof row.title !== 'string' || !row.title.trim())) {
    throw new Error('设计需要非空用例编号和标题');
  }
  if ('title' in row && (typeof row.title !== 'string' || !row.title.trim())) {
    throw new Error('用例标题不能为空');
  }
  for (const [key, value] of Object.entries(row)) {
    if (!['requirement_ids', 'source', 'business_path', 'covers'].includes(key) && typeof value !== 'string') {
      throw new Error('设计字段需要为文字');
    }
  }
  if (
    'covers' in row
    && (!Array.isArray(row.covers) || !row.covers.every((v) => typeof v === 'string' && v.trim()))
  ) {
    throw new Error('覆盖场景 covers 需要是文字数组');
  }
  if ('source' in row && typeof row.source !== 'string' && !Array.isArray(row.source) && !isRecord(row.source)) {
    throw new Error('设计来源需要为文字、JSON 对象或数组');
  }
  if (
    'business_path' in row
    && (!Array.isArray(row.business_path) || !row.business_path.length || !row.business_path.every((v) => typeof v === 'string' && v.trim()))
  ) {
    throw new Error('业务层级需要是非空文字数组；保留实际层级，不补造中间分组');
  }
  const known = new Set(requirements(projectId, { root }).map((item) => item.id));
  if (
    'requirement_ids' in row
    && (!Array.isArray(row.requirement_ids) || !row.requirement_ids.every((v) => typeof v === 'string' && known.has(v)))
  ) {
    throw new Error('需求关联必须选择当前项目已存在的需求');
  }
  const cloned = structuredClone(row);
  if ('covers' in cloned) cloned.covers = cloned.covers.map((v) => v.trim());
  return cloned;
}

function openOrCreateBook(projectId, folder, first, root = workspace()) {
  if (!isFile(plan._file(root))) {
    const source = join(folder, `.input-${randomUUID().replaceAll('-', '')}.json`);
    writeFileSync(source, JSON.stringify([first]), 'utf8');
    try {
      plan.write(projectId, source, { delivery: false, root });
    } finally {
      try { unlinkSync(source); } catch { /* ignore */ }
    }
  }
  return plan._open(root);
}

function writeDefinition(sheet, columns, number, row) {
  const align = new Alignment({ wrap_text: true, vertical: 'top' });
  for (const [key, value] of Object.entries(row)) {
    if (key in columns && !['status', 'note', 'replay'].includes(key)) {
      const cell = sheet.cell(number, columns[key], value);
      cell.data_type = 's';
      cell.literalString = true;
      cell.alignment = align;
    }
  }
}

export function save(projectId, rawRow, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const caseId = options.caseId ?? options.case_id ?? null;
  const root = options.root ?? workspace();
  const row = validateRow(projectId, rawRow, { update: caseId !== null, root });
  if (caseId !== null && 'id' in row && row.id !== caseId) {
    throw new Error('编辑设计时保留用例编号，避免历史证据错配');
  }
  return withSelected(projectId, session, (folder) => {
    const meta = checkRevision(folder, expectedRevision, root);
    if (caseId !== null && !isFile(plan._file(root))) throw new Error('设计用例不存在');
    archiveVersion(projectId, session, folder, meta, root);
    const first = isFile(plan._file(root));
    const [book, sheet, columns] = openOrCreateBook(projectId, folder, row, root);
    try {
      let number = plan._find(sheet, columns, caseId || row.id);
      if (caseId === null && first && number !== null) throw new Error('设计用例编号已存在');
      if (caseId !== null && number === null) throw new Error('设计用例不存在');
      number = number || sheet.max_row + 1;
      const identity = caseId || row.id;
      const beforeEntry = plan._rows(sheet, columns).find(([idx]) => idx === number);
      const before = beforeEntry ? { ...beforeEntry[1] } : {};
      const beforeHash = executionInputs.contentHash(designSnapshot(before, meta.rows[identity] ?? {}));
      if ('priority' in row) row.priority = plan.normalizePriority(row.priority);
      writeDefinition(sheet, columns, number, { id: identity, ...row });
      if (!meta.rows[identity]) meta.rows[identity] = {};
      const extra = meta.rows[identity];
      for (const key of ['description', 'author', 'remarks', 'requirement_ids', 'source', 'business_path', 'prefix', 'covers']) {
        if (key in row) extra[key] = row[key];
      }
      if ('module' in row && row.module !== before.module && !('business_path' in row)) {
        Reflect.deleteProperty(extra, 'business_path');
      }
      const after = plan._rows(sheet, columns).find(([idx]) => idx === number)[1];
      if (beforeHash !== executionInputs.contentHash(designSnapshot(after, extra))) {
        plan._set_status(sheet, columns, number, '未执行', '设计已变化，需重验；原执行结果保留在历史版本，需重新关联并回放');
      }
      meta.version += 1;
      plan._save(book, root);
    } finally {
      book.close();
    }
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    const coverageFile = join(folder, 'coverage.json');
    if ('covers' in row && isFile(coverageFile)) {
      const targetId = caseId || row.id;
      const covData = JSON.parse(readFileSync(coverageFile, 'utf8'));
      if (Array.isArray(covData?.cases)) {
        const entry = covData.cases.find((item) => item && item.id === targetId);
        if (entry) {
          entry.covers = [...row.covers];
          if (row.covers.length > 0) entry.scenario = row.covers[0];
          executionInputs.writeJson(coverageFile, covData);
        }
      }
    }
    return buildView(projectId, session, folder, root);
  }, root);
}

export function link(projectId, caseId, replayCaseId, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const root = options.root ?? workspace();
  const current = projects.case(projectId, replayCaseId, root);
  return withSelected(projectId, session, (folder) => {
    const meta = checkRevision(folder, expectedRevision, root);
    archiveVersion(projectId, session, folder, meta, root);
    const [book, sheet, columns] = plan._open(root);
    try {
      const number = plan._find(sheet, columns, caseId);
      if (number === null) throw new Error('设计用例不存在');
      const row = { ...plan._rows(sheet, columns).find(([idx]) => idx === number)[1] };
      const cell = sheet.cell(number, columns.replay, `${projectId}/${replayCaseId}`);
      cell.data_type = 's';
      cell.literalString = true;
      if (!meta.rows[caseId]) meta.rows[caseId] = {};
      const extra = meta.rows[caseId];
      extra.binding = {
        case_hash: executionInputs.contentHash(current),
        design_hash: executionInputs.contentHash(designSnapshot(row, extra)),
        execution_after: now(),
        design_mapped: false,
      };
      meta.version += 1;
      plan._save(book, root);
    } finally {
      book.close();
    }
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    return buildView(projectId, session, folder, root);
  }, root);
}

function paragraphs(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).join('\n');
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function completeDocument(document) {
  return ['description', 'preconditions', 'steps', 'expected', 'source']
    .every((key) => document[key] && !paragraphs(document[key]).includes('【待确认'));
}

function importedRow(caseObj, projectName) {
  const document = caseDocument.document(caseObj);
  const path = document.business_path || [];
  const moduleName = path.length
    ? (path[0] === projectName ? path.slice(1) : path).join('/')
    : (caseObj.module || '未分组');
  return {
    id: caseObj.id,
    title: caseDocument.functionalDescription(caseObj),
    module: document.module || moduleName,
    description: caseDocument.functionalDescription(caseObj),
    source: structuredClone(document.source ?? ''),
    type: caseObj.kind === 'ui' ? '页面' : '接口',
    priority: document.priority || caseObj.priority || 'P1',
    preconditions: paragraphs(caseDocument.functionalPreconditions(caseObj)),
    steps: paragraphs(caseDocument.functionalSteps(caseObj)),
    expected: caseDocument.functionalExpected(caseObj) || `1. ${caseDocument.MISSING_EXPECTED}`,
  };
}

export function importCases(projectId, caseIds, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const root = options.root ?? workspace();
  if (!Array.isArray(caseIds) || !caseIds.length || !caseIds.every((v) => typeof v === 'string')) {
    throw new Error('请选择需要导入的可执行用例');
  }
  const cases = [...new Set(caseIds)].map((id) => projects.case(projectId, id, root));
  return withSelected(projectId, session, (folder) => {
    const meta = checkRevision(folder, expectedRevision, root);
    archiveVersion(projectId, session, folder, meta, root);
    const defined = isFile(plan._file(root)) ? new Set(plan.show({ root }).cases.map((r) => r.id)) : new Set();
    if (caseIds.some((id) => defined.has(id))) {
      throw new Error('设计中已有同编号用例；请编辑它并保留原历史');
    }
    const projectName = projects.get(projectId, { root }).name;
    const rows = cases.map((c) => importedRow(c, projectName));
    const [book, sheet, columns] = openOrCreateBook(projectId, folder, rows[0], root);
    try {
      const known = new Set(requirements(projectId, { root }).map((item) => item.id));
      rows.forEach((row, number) => {
        let index = number === 0 ? plan._find(sheet, columns, row.id) : null;
        index = index || sheet.max_row + 1;
        writeDefinition(sheet, columns, index, row);
        const replayCell = sheet.cell(index, columns.replay, `${projectId}/${row.id}`);
        replayCell.data_type = 's';
        replayCell.literalString = true;
        const document = cases[number].extensions?.test_case_document || {};
        const extra = {
          description: row.description,
          requirement_ids: (cases[number].requirement_ids || [])
            .map((id) => `legacy/${id}`)
            .filter((id) => known.has(id)),
          author: document.author || '',
          remarks: document.remarks || '',
          source: row.source,
        };
        for (const key of ['business_path', 'prefix']) {
          if (document[key]) extra[key] = structuredClone(document[key]);
        }
        extra.binding = {
          case_hash: executionInputs.contentHash(cases[number]),
          design_hash: executionInputs.contentHash(designSnapshot(row, extra)),
          design_mapped: completeDocument(document) && cases[number].extensions?.functional_design?.state !== 'unmapped',
        };
        meta.rows[row.id] = extra;
      });
      meta.version += 1;
      plan._save(book, root);
    } finally {
      book.close();
    }
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    return buildView(projectId, session, folder, root);
  }, root);
}

export function adopt(projectId, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const sourceHash = options.sourceHash ?? options.source_hash;
  const root = options.root ?? workspace();
  return withSelected(projectId, session, (folder) => {
    checkRevision(folder, expectedRevision, root);
    if (isFile(plan._file(root))) {
      throw new Error('当前项目和会话已有设计表，不能覆盖；请保留或使用另一个会话');
    }
    const source = readLegacy(projectId, session, root);
    if (!source || source.sha256 !== sourceHash) {
      throw new Error('原会话设计表已变化或属于其他项目，请重新读取');
    }
    const target = join(folder, 'cases.xlsx');
    const temporary = join(folder, `.adopt-${randomUUID().replaceAll('-', '')}.tmp`);
    try {
      copyFileSync(source.file, temporary);
      if (createHash('sha256').update(readFileSync(temporary)).digest('hex') !== sourceHash) {
        throw new Error('原会话设计表在复制期间变化，请重试');
      }
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch { /* ignore */ }
    }
    const meta = { version: 1, rows: {}, adopted_from: source };
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    return buildView(projectId, session, folder, root);
  }, root);
}

function rowDocument(row) {
  return {
    description: row.description,
    preconditions: row.preconditions || '',
    steps: (row.steps || '').split(/\r?\n/),
    expected: row.expected || '',
    source: row.source,
    module: row.module || '未分组',
    priority: row.priority || 'P1',
    author: row.author,
    remarks: row.remarks,
    business_path: row.business_path,
    prefix: row.prefix,
  };
}

export function applyToCase(projectId, caseId, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const root = options.root ?? workspace();
  return withSelected(projectId, session, (folder) => {
    const meta = checkRevision(folder, expectedRevision, root);
    const view = buildView(projectId, session, folder, root);
    const row = view.rows.find((item) => item.id === caseId);
    if (!row?.evidence?.materialized_case_id) {
      throw new Error('请先选择这条设计所关联的可执行用例');
    }
    for (const field of ['description', 'preconditions', 'steps', 'expected', 'source']) {
      if (!row[field] || paragraphs(row[field]).includes('【待确认：')) {
        throw new Error(`功能设计仍有待补充的 ${field}；先依据来源完善，原用例未修改`);
      }
    }
    const current = projects.case(projectId, row.evidence.materialized_case_id, root);
    const currentHash = executionInputs.contentHash(current);
    if (!meta.rows[caseId]) meta.rows[caseId] = {};
    const extra = meta.rows[caseId];
    if (extra.binding?.case_hash !== currentHash) {
      throw new Error('关联用例的版本已变化，请重新关联后再应用设计');
    }
    archiveVersion(projectId, session, folder, meta, root);
    const document = rowDocument(row);
    const candidate = caseDocument.apply(structuredClone(current), { ...caseDocument.document(current), ...document });
    candidate.title = row.description;
    candidate.extensions.functional_design = {
      state: 'unmapped',
      reason: '功能设计已保存，既有技术断言是否覆盖新预期尚未确认',
    };
    if (JSON.stringify(candidate) !== JSON.stringify(current)) {
      candidate.revision = current.revision + 1;
    }
    projects.saveCases(projectId, [candidate], { expectedHashes: { [current.id]: currentHash }, root });
    extra.binding = {
      case_hash: executionInputs.contentHash(candidate),
      design_hash: executionInputs.contentHash(designSnapshot(row, extra)),
      execution_after: now(),
      design_mapped: false,
    };
    meta.version += 1;
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    return { ...buildView(projectId, session, folder, root), case_id: current.id, case_revision: candidate.revision };
  }, root);
}

export function recordedBinding(projectId, caseId, replayCase, assertions, { root = workspace() } = {}) {
  const folder = plan._folder(root);
  if (!isFile(join(folder, 'design.json'))) return;
  const meta = readMetadata(folder, root);
  const view = buildView(projectId, sessionId() || '', folder, root);
  const row = view.rows.find((item) => item.id === caseId);
  if (!row) return;
  const current = projects.case(projectId, replayCase, root);
  const document = caseDocument.document(current);
  const source = document.source || {};
  const withoutDigest = structuredClone(document);
  if (isRecord(withoutDigest.source)) Reflect.deleteProperty(withoutDigest.source, 'design_sha256');
  const sourceMatches = (
    isRecord(source)
    && source.kind === 'case_plan'
    && source.case_id === caseId
    && typeof source.file === 'string'
    && resolve(source.file) === resolve(plan._file(root))
    && (source.upstream || '') === row.source
    && source.design_sha256 === executionInputs.contentHash(withoutDigest)
  );
  const automation = current.extensions?.automation || {};
  const checks = [...(automation.actions || []), ...(automation.assertions || [])].filter((step) => 'assertion' in step);
  const explicit = checks.some((step) => step.oracle?.source === 'explicit');
  const matchesFields = ['description', 'preconditions', 'expected', 'module', 'priority', 'author', 'remarks', 'prefix']
    .every((key) => (document[key] || '') === (row[key] || ''));
  const sameSteps = JSON.stringify(caseDocument.functionalSteps(current))
    === JSON.stringify(caseDocument.functionalSteps({ extensions: { test_case_document: { steps: row.steps } } }));
  const matched = Boolean(assertions)
    && explicit
    && sourceMatches
    && matchesFields
    && completeDocument(rowDocument(row))
    && JSON.stringify(document.business_path) === JSON.stringify(row.business_path)
    && sameSteps;
  if (!meta.rows[caseId]) meta.rows[caseId] = {};
  const extra = meta.rows[caseId];
  extra.binding = {
    case_hash: executionInputs.contentHash(current),
    design_hash: executionInputs.contentHash(designSnapshot(row, extra)),
    execution_after: now(),
    design_mapped: matched,
    materialization: 'recorded_with_plan',
  };
  meta.version += 1;
  executionInputs.writeJson(join(folder, 'design.json'), meta);
}

export function sync(projectId, options = {}) {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const root = options.root ?? workspace();
  return withSelected(projectId, session, (folder) => {
    checkRevision(folder, expectedRevision, root);
    plan.sync({ folder, root });
    const view = buildView(projectId, session, folder, root);
    const [book, sheet, columns] = plan._open(root);
    try {
      for (const row of view.rows) {
        const number = plan._find(sheet, columns, row.id);
        plan._set_status(sheet, columns, number, STATUS[row.status], row.evidence.reason);
      }
      plan._save(book, root);
    } finally {
      book.close();
    }
    return buildView(projectId, session, folder, root);
  }, root);
}

export async function run(projectId, caseIds, options = {}) {
  const session = options.session ?? '';
  const engine = options.engine ?? 'playwright';
  const headed = options.headed ?? null;
  const root = options.root ?? workspace();
  const deps = options.deps ?? {};
  if (!Array.isArray(caseIds) || !caseIds.length || !caseIds.every((v) => typeof v === 'string' && v)) {
    throw new Error('请选择要回放的设计用例编号');
  }
  const [folder, materializedIds] = withSelected(projectId, session, (selectedFolder) => {
    const view = buildView(projectId, session, selectedFolder, root);
    const selected = view.rows.filter((row) => caseIds.includes(row.id));
    if (!selected.length || selected.length !== new Set(caseIds).size || selected.some((r) => !r.evidence.binding_current)) {
      throw new Error('请选择已关联且设计未变化的设计行；草稿不能直接执行');
    }
    const ids = [...new Set(selected.map((r) => r.evidence.materialized_case_id))];
    return [selectedFolder, ids];
  }, root);
  const runnerMod = deps.runner ?? await import('./runner.mjs');
  const jobsMod = deps.jobs ?? await import('./server/jobs.mjs').catch(() => null);
  const made = await runnerMod.create(projectId, materializedIds, engine, {
    headed,
    session_id: session,
    plan_path: folder,
  });
  const dispatcher = jobsMod?.ensureWorker ? jobsMod.ensureWorker() : { status: 'unavailable' };
  return { ...made, queue_dispatcher: dispatcher };
}

export function history(projectId, version, { session = '', root = workspace() } = {}) {
  return withSelected(projectId, session, (folder) => {
    const file = join(folder, 'history', String(version), 'snapshot.json');
    if (!isFile(file)) throw new Error('设计历史版本不存在');
    const view = JSON.parse(readFileSync(file, 'utf8'));
    for (const row of view.rows) {
      const ev = row.evidence;
      if (!(row.status in STATUS)) {
        const res = ev.result;
        const status = res ? taskReportData.resultStatus(res, { evidenceValid: Boolean(ev.current) }) : 'NotRun';
        row.status = status;
        row.conclusion = STATUS[status];
        ev.status = status;
      }
      for (const entry of [...(ev.execution_history || []), ev.latest_execution]) {
        if (entry && !(entry.status in STATUS)) {
          entry.status = taskReportData.resultStatus(entry, { evidenceValid: Boolean(entry.evidence_valid) });
        }
      }
    }
    view.summary = {
      NotRun: view.rows.filter((r) => r.status === 'NotRun').length,
      Pass: view.rows.filter((r) => r.status === 'Pass').length,
      Fail: view.rows.filter((r) => r.status === 'Fail').length,
    };
    return view;
  }, root);
}

export function previousDeliveries(projectId, session = '', { root = workspace() } = {}) {
  const [selected] = planExecution.registered(projectId, session, { root });
  const actualSession = selected ? selected.session : session;
  return withSelected(projectId, actualSession, () => ({
    deliveries: planExecution.previousDeliveries(projectId, actualSession, { root }),
  }), root);
}

function buildSnapshot(view) {
  const cases = [];
  for (const row of view.rows) {
    const result = row.evidence.current ? row.evidence.result : null;
    const definition = {
      id: row.id,
      kind: 'scenario',
      title: row.description,
      module: row.module || '未分组',
      priority: row.priority || 'P1',
      preconditions: row.preconditions || '',
      steps: (row.steps || '').split(/\r?\n/),
      expected: row.expected || '',
      requirement_ids: row.requirement_ids,
      ...(Array.isArray(row.covers) && row.covers.length > 0 ? { covers: [...row.covers] } : {}),
      extensions: { test_case_document: rowDocument(row) },
    };
    if (row.evidence.items?.length) {
      for (const item of row.evidence.items) cases.push({ ...item, definition });
      continue;
    }
    if (!row.evidence.result && !row.evidence.run_id) {
      cases.push({ ...planExecution.unexecutedItem(row, definition), note: row.evidence.reason });
      continue;
    }
    cases.push({
      definition,
      result,
      run_id: row.evidence.run_id,
      evidence_valid: row.evidence.evidence_valid ?? row.evidence.current ?? false,
      environment: row.environment ? [row.environment] : [],
      note: row.evidence.reason,
    });
  }
  const sources = {
    version: view.version,
    session: view.session,
    requirements: view.requirements,
    materialization: view.rows.map((row) => ({
      design_id: row.id,
      case_id: row.evidence.materialized_case_id ?? null,
      current_evidence: row.evidence.current,
      run_id: row.evidence.run_id ?? null,
    })),
  };
  return {
    schema: 1,
    kind: 'design',
    task_id: `design-${view.revision}`,
    project_id: view.project.id,
    project: view.project,
    title: '设计用例表',
    status: 'Design',
    cases,
    results: view.rows.filter((r) => r.evidence.current).map((r) => r.evidence.result),
    run_ids: [...new Set(cases.filter((item) => item.run_id).map((item) => item.run_id))],
    sources,
    notes: [view.note],
    metadata: { version: view.version, revision: view.revision },
  };
}

export function exportPlan(projectId, { session = '', version = null, root = workspace() } = {}) {
  const view = version !== null ? history(projectId, version, { session, root }) : get(projectId, session, { root });
  if (version === null && !view.version && view.test_report?.report_id) {
    return taskReports.download(view.test_report.report_id, 'excel', { root });
  }
  const folder = join(_folder(projectId, session, root), 'exports');
  const prefix = `design-${view.version}-${view.revision.slice(0, 12)}`;
  const legacy = join(folder, `${prefix}.xlsx`);
  if (version !== null && isFile(legacy)) return legacy;
  const snapshot = buildSnapshot(view);
  const destination = join(folder, `${prefix}-${executionInputs.contentHash(snapshot).slice(0, 16)}.xlsx`);
  return withNamedLock('case-plan-export', destination, () => {
    if (!isFile(destination)) reporting.writeTask(snapshot, destination);
    return destination;
  }, root);
}

export { exportPlan as export, exportPlan as exportWorkbook };
export const import_cases = importCases;
export const apply_to_case = applyToCase;
export const recorded_binding = recordedBinding;
export const previous_deliveries = previousDeliveries;
