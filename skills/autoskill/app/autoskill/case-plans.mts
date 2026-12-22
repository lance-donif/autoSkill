// Project/session design sheets with immutable revisions and evidence-derived read-only results.
import { textOrEmpty } from './core/text.mts';
import { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as caseDocument from './case-document.mts';
import { changeStamp, now } from './database.mts';
import * as domain from './domain.mts';
import * as executionInputs from './execution-inputs.mts';
import * as fileChanges from './file-changes.mts';
import { hexId, isDirectory, isFile, isRecord, readJsonStrict, sha256, sha256File } from './files.mts';
import { withNamedLock, withProjectLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import * as planExecution from './plan-execution.mts';
import * as plan from './plan.mts';
import { registerCasePlansHooks } from './plan-sync.mts';
import { readRequirementRecords } from './project-files.mts';
import * as projects from './projects.mts';
import * as reporting from './reporting.mts';
import { withSession, sessionId } from './task-context.mts';
import * as taskReportData from './task-report-data.mts';
import * as taskReports from './task-reports.mts';
import * as taskState from './task-state.mts';
import * as taskWorkbook from './task-workbook.mts';
import { caseSkill } from './workspace-settings.mts';
import { Alignment } from './xlsx.mts';

type Rec = Record<string, unknown>;
type PlanMeta = { version: number; rows: Record<string, Rec>; adopted_from?: Rec | null };
type PlanOptions = {
  session?: string;
  expectedRevision?: string | null;
  expected_revision?: string | null;
  caseId?: string | null;
  case_id?: string | null;
  sourceHash?: string | null;
  source_hash?: string | null;
  engine?: string;
  headed?: boolean | null;
  root?: string;
  deps?: {
    runner?: { create: (projectId: string, caseIds: string[], engine: string, options: Rec) => Promise<Rec> };
    jobs?: { ensureWorker?: () => unknown } | null;
  };
};
type CacheEntry = [string, unknown[], Rec];
type EvidenceRec = Rec & {
  status: string;
  actual: string;
  executor: string;
  environment: string;
  screenshots: string[];
  reason: string;
  result: Rec | null;
  run_id: unknown;
  materialized_case_id: string | null;
  binding_current: boolean;
  current: boolean;
  evidence_valid?: boolean;
  items?: Rec[];
  execution_history?: Rec[];
  latest_execution?: Rec | null;
};
type ViewRow = Rec & {
  id: string;
  status: string;
  conclusion: string;
  actual: string;
  executor: string;
  environment: string;
  screenshots: string[];
  evidence: EvidenceRec;
  business_path: string[];
  requirement_ids: unknown[];
  covers?: unknown[];
};
type PlanView = Rec & {
  project: { id: string; name: string };
  session: string;
  exists: boolean;
  version: number;
  revision: string;
  rows: ViewRow[];
  columns: Array<{ key: string; label: string | undefined }>;
  summary: { NotRun: number; Pass: number; Fail: number };
  history: Rec[];
  requirements: Rec[];
  available_cases: Rec[];
  legacy: Rec | null;
  folder: string;
  note: string;
  saved_at?: string;
  test_report?: { report_id?: string };
};

function asRec(value: unknown): Rec | null {
  return isRecord(value) ? (value as Rec) : null;
}

const VIEW_CACHE_LIMIT = 64;
const viewCache = new Map<string, CacheEntry>();

export const EDITABLE = new Set([
  'id', 'module', 'title', 'type', 'priority', 'preconditions', 'steps', 'expected',
  'description', 'author', 'remarks', 'requirement_ids', 'source', 'business_path', 'prefix', 'covers',
]);
export const BUSINESS = [
  'id', 'module', 'title', 'type', 'preconditions', 'steps', 'expected', 'description', 'requirement_ids', 'covers',
];
export const STATUS: Readonly<Record<string, string>> = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });

export function _folder(projectId: string, session: string, root = workspace()): string {
  if (typeof session !== 'string') throw new Error('会话标识需要是文字');
  const [reg] = planExecution.registered(projectId, session, { root });
  if (reg) return reg.folder;
  const normalized = session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session;
  const identity = normalized ? sha256(normalized) : 'default';
  return join(projects.path(projectId, root), 'testcases', 'design-plans', identity);
}

function withSelected<T>(projectId: string, session: string, callback: (folder: string) => T, root = workspace()): T {
  const folder = _folder(projectId, session, root);
  const effectiveSession = session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session;
  return withSession(effectiveSession || null, () => plan.useFolder(
    folder,
    () => withProjectLock(projectId, () => plan._sheet_lock(projectId, () => callback(folder), root), root),
  )) as T;
}

function readMetadata(folder: string, root = workspace()): PlanMeta {
  const file = join(folder, 'design.json');
  const meta: PlanMeta = isFile(file) ? (readJsonStrict(file) as PlanMeta) : { version: 0, rows: {} };
  for (const [identity, source] of Object.entries(plan.sourceMetadata(root) as Record<string, Rec>)) {
    if (!meta.rows[identity]) meta.rows[identity] = {};
    Object.assign(meta.rows[identity], source);
  }
  return meta;
}

export function _revision(folder: string, meta: PlanMeta, root = workspace()): string {
  const file = join(folder, plan._file(root).split(/[\\/]/).pop() ?? '');
  const wbHash = isFile(file) ? sha256File(file) : null;
  return executionInputs.contentHash({ workbook: wbHash, metadata: meta });
}

export function requirements(projectId: string, { root = workspace() } = {}): Rec[] {
  const rows: Rec[] = (readRequirementRecords(projects.path(projectId, root)) as Rec[]).map((item) => ({
    id: `legacy/${String(item.id)}`,
    requirement_id: item.id,
    title: item.title ?? item.id,
    workflow_id: null,
  }));
  const documents = (domain.read(projectId) as { documents: Record<string, unknown> }).documents;
  for (const [name, value] of Object.entries(documents)) {
    if (name.startsWith('workflows/') && name.endsWith('/requirements.json') && Array.isArray(value)) {
      const identity = name.split('/')[1] ?? '';
      for (const rawItem of value) {
        const item = asRec(rawItem) ?? {};
        rows.push({
          id: `${identity}/${String(item.id)}`,
          requirement_id: item.id,
          title: item.text ?? item.id,
          workflow_id: identity,
        });
      }
    }
  }
  return rows;
}

function designSnapshot(row: Rec, extra: Rec): Rec {
  const value: Rec = {};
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

function readHistory(folder: string): Rec[] {
  const histDir = join(folder, 'history');
  if (!isDirectory(histDir)) return [];
  const records: Rec[] = [];
  for (const entry of readdirSync(histDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(histDir, entry.name, 'snapshot.json');
    if (!isFile(file)) continue;
    const data = readJsonStrict(file) as Rec;
    const rows = Array.isArray(data.rows) ? data.rows : [];
    records.push({
      version: data.version,
      saved_at: data.saved_at,
      rows: rows.length,
      revision: data.revision,
    });
  }
  return records.sort((a, b) => Number(b.version) - Number(a.version));
}

function readLegacy(projectId: string, session: string, root = workspace()): Rec | null {
  return withSession(session || null, () => plan.useFolder(caseSkill(root), () => {
    const file = plan._file(root);
    if (!isFile(file)) return null;
    const shown = plan.show({ root }) as Rec;
    if (shown.project !== projectId) return null;
    const cases = Array.isArray(shown.cases) ? shown.cases : [];
    return {
      file,
      sha256: sha256File(file),
      cases: cases.length,
    };
  })) as Rec | null;
}

export function _evidence(
  projectId: string,
  row: Rec,
  extra: Rec,
  latest: Record<string, Rec>,
  current: Record<string, Rec>,
  { root = workspace() } = {},
): EvidenceRec {
  const candidate = planExecution.evidence(projectId, row, { root }) as EvidenceRec | null;
  if (candidate !== null) return candidate;
  const replay = String(row.replay || '');
  const slash = replay.indexOf('/');
  const linkedProject = slash === -1 ? replay : replay.slice(0, slash);
  const identity = slash === -1 ? '' : replay.slice(slash + 1);
  const binding = asRec(extra.binding) ?? {};
  const value: EvidenceRec = {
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
    if (row.note) return { ...value, reason: `${String(row.note)}；没有本行执行回执` };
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
  if (binding.execution_after && textOrEmpty(result.started_at) < String(binding.execution_after)) {
    return { ...value, reason: '已有结果早于本次设计关联；请重新回放' };
  }
  const item = taskReportData.currentCaseItem(projectId, caseObj as Parameters<typeof taskReportData.currentCaseItem>[1], result as Parameters<typeof taskReportData.currentCaseItem>[2], { root }) as Rec;
  const itemResult = asRec(item.result);
  if (!itemResult) return { ...value, reason: textOrEmpty(item.note) };
  const detail = asRec(itemResult.detail) ?? {};
  const status = String(taskReportData.caseVerdict(item as Parameters<typeof taskReportData.caseVerdict>[0]));
  let reason = String(result.reason || item.note || '');
  if (status === 'Pass' && !binding.design_mapped) {
    reason = '已完成关联用例的步骤和已配置检查；功能预期的覆盖关系待确认';
  }
  const screenshots = Array.isArray(detail.screenshots) ? detail.screenshots : [];
  return {
    ...value,
    status,
    actual: String(result.actual || result.reason || ''),
    executor: `autoSkill / ${textOrEmpty(result.engine)}`,
    environment: textOrEmpty(projects.config(projectId, root).base_url),
    screenshots: screenshots.map((name) => `/api/runs/${String(result.run_id)}/files/${String(name)}`),
    reason,
    run_id: result.run_id,
    result: itemResult,
    current: true,
    evidence_valid: Boolean(item.evidence_valid),
  };
}

function buildView(projectId: string, session: string, folder: string, root = workspace()): PlanView {
  const meta = readMetadata(folder, root);
  const exists = isFile(plan._file(root));
  const shown = (exists ? plan.show({ root }) : { cases: [] }) as Rec;
  if (shown.project && shown.project !== projectId) {
    throw new Error('该设计表属于其他项目，不能在当前项目修改');
  }
  const current = Object.fromEntries((projects.cases(projectId, { root }) as Rec[]).map((item) => [String(item.id), item]));
  const latest = reporting.latestResults(projectId, root) as Record<string, Rec>;
  const project = projects.get(projectId, { root }) as { id?: string; name: string };
  const rows: ViewRow[] = [];
  for (const item of (Array.isArray(shown.cases) ? shown.cases : []) as Rec[]) {
    const id = String(item.id);
    const extra = meta.rows[id] ?? {};
    const ev = _evidence(projectId, item, extra, latest, current, { root });
    const businessPath = Array.isArray(item.business_path)
      ? item.business_path.map((p) => String(p))
      : [project.name, String(item.module || '未分组')];
    const covers = Array.isArray(extra.covers)
      ? structuredClone(extra.covers)
      : (Array.isArray(item.covers) ? structuredClone(item.covers) : undefined);
    rows.push({
      ...item,
      id,
      ...(covers !== undefined ? { covers } : {}),
      description: extra.description ?? item.title,
      author: extra.author ?? '',
      requirement_ids: Array.isArray(extra.requirement_ids) ? extra.requirement_ids : [],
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
  const summary: { NotRun: number; Pass: number; Fail: number } = { NotRun: 0, Pass: 0, Fail: 0 };
  for (const r of rows) {
    if (r.status === 'NotRun' || r.status === 'Pass' || r.status === 'Fail') summary[r.status] += 1;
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

function planWatchFiles(projectId: string, folder: string, workbook: string, exists: boolean, root = workspace()): string[] {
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
  if (!exists) files.push(join(caseSkill(root), workbook.split(/[\\/]/).pop() ?? ''));
  return files;
}

export function get(projectId: string, session = '', { root = workspace() } = {}): PlanView {
  return taskState.projection(() => {
    const cacheKey = `${String(root)}\0${projectId}\0${session}`;
    const dbStamp = JSON.stringify(changeStamp(root));
    const cached = viewCache.get(cacheKey);
    if (cached && cached[0] === dbStamp && taskState.stampsUnchanged(cached[1] as Parameters<typeof taskState.stampsUnchanged>[0])) {
      return structuredClone(cached[2]) as PlanView;
    }
    const [selected, sessions] = planExecution.registered(projectId, session, { root });
    const actualSession = selected
      ? selected.session
      : (session === planExecution.DEFAULT_SESSION_SENTINEL ? '' : session);
    const lookupSession = actualSession === '' ? planExecution.DEFAULT_SESSION_SENTINEL : actualSession;
    const [result, watchFiles] = withSelected(projectId, lookupSession, (folder): [PlanView, string[]] => {
      const view = buildView(projectId, actualSession, folder, root);
      const res: PlanView = { ...view, ...planExecution.describe({ root }), sessions };
      const wf = planWatchFiles(projectId, folder, plan._file(root), Boolean(res.exists), root);
      return [res, wf];
    }, root);
    const stamps = watchFiles.map((file) => executionInputs.cachedFileStamp(file)) as unknown[];
    if (
      stamps.length <= 256
      && JSON.stringify(changeStamp(root)) === dbStamp
      && stamps.every((s) => (Array.isArray(s) && s.length === 2) || fileChanges.reusable(s as Parameters<typeof fileChanges.reusable>[0]))
      && taskState.stampsUnchanged(stamps as Parameters<typeof taskState.stampsUnchanged>[0], { fresh: true })
    ) {
      if (viewCache.size >= VIEW_CACHE_LIMIT && !viewCache.has(cacheKey)) {
        const firstKey = viewCache.keys().next().value;
        if (firstKey !== undefined) viewCache.delete(firstKey);
      }
      viewCache.set(cacheKey, [dbStamp, stamps, structuredClone(result)]);
    }
    return result;
  }) as PlanView;
}

function checkRevision(folder: string, revision: string | null | undefined, root = workspace()): PlanMeta {
  const meta = readMetadata(folder, root);
  if (revision !== _revision(folder, meta, root)) {
    throw new Error('设计表已变化，请重新读取后再保存；原内容未覆盖');
  }
  return meta;
}

function archiveVersion(projectId: string, session: string, folder: string, meta: PlanMeta, root = workspace()): void {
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

function validateRow(projectId: string, row: unknown, { update = false, root = workspace() } = {}): Rec {
  if (!isRecord(row)) {
    throw new Error('设计只可修改定义、需求关联和备注；执行结果及证据字段只读');
  }
  const rec = row as Rec;
  if (Object.keys(rec).some((k) => !EDITABLE.has(k))) {
    throw new Error('设计只可修改定义、需求关联和备注；执行结果及证据字段只读');
  }
  if (!update && (typeof rec.id !== 'string' || !rec.id.trim() || typeof rec.title !== 'string' || !rec.title.trim())) {
    throw new Error('设计需要非空用例编号和标题');
  }
  if ('title' in rec && (typeof rec.title !== 'string' || !rec.title.trim())) {
    throw new Error('用例标题不能为空');
  }
  for (const [key, value] of Object.entries(rec)) {
    if (!['requirement_ids', 'source', 'business_path', 'covers'].includes(key) && typeof value !== 'string') {
      throw new Error('设计字段需要为文字');
    }
  }
  if (
    'covers' in rec
    && (!Array.isArray(rec.covers) || !rec.covers.every((v) => typeof v === 'string' && v.trim()))
  ) {
    throw new Error('覆盖场景 covers 需要是文字数组');
  }
  if ('source' in rec && typeof rec.source !== 'string' && !Array.isArray(rec.source) && !isRecord(rec.source)) {
    throw new Error('设计来源需要为文字、JSON 对象或数组');
  }
  if (
    'business_path' in rec
    && (!Array.isArray(rec.business_path) || !rec.business_path.length || !rec.business_path.every((v) => typeof v === 'string' && v.trim()))
  ) {
    throw new Error('业务层级需要是非空文字数组；保留实际层级，不补造中间分组');
  }
  const known = new Set(requirements(projectId, { root }).map((item) => item.id));
  if (
    'requirement_ids' in rec
    && (!Array.isArray(rec.requirement_ids) || !rec.requirement_ids.every((v) => typeof v === 'string' && known.has(v)))
  ) {
    throw new Error('需求关联必须选择当前项目已存在的需求');
  }
  const cloned = structuredClone(rec);
  if ('covers' in cloned && Array.isArray(cloned.covers)) {
    cloned.covers = cloned.covers.map((v) => String(v).trim());
  }
  return cloned;
}

function openOrCreateBook(projectId: string, folder: string, first: Rec, root = workspace()) {
  if (!isFile(plan._file(root))) {
    const source = join(folder, `.input-${hexId()}.json`);
    writeFileSync(source, JSON.stringify([first]), 'utf8');
    try {
      plan.write(projectId, source, { delivery: false, root });
    } finally {
      try { unlinkSync(source); } catch { /* ignore */ }
    }
  }
  return plan._open(root);
}

type SheetLike = ReturnType<typeof plan._open>[1];
type ColumnsLike = Record<string, number>;

function writeDefinition(sheet: SheetLike, columns: ColumnsLike, number: number, row: Rec): void {
  const align = new Alignment({ wrap_text: true, vertical: 'top' });
  for (const [key, value] of Object.entries(row)) {
    const col = columns[key];
    if (col !== undefined && !['status', 'note', 'replay'].includes(key)) {
      const cell = sheet.cell(number, col, textOrEmpty(value));
      cell.data_type = 's';
      cell.literalString = true;
      cell.alignment = align;
    }
  }
}

export function save(projectId: string, rawRow: unknown, options: PlanOptions = {}): PlanView {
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
      const rowId = String(caseId || row.id);
      let number = plan._find(sheet, columns, rowId);
      if (caseId === null && first && number !== null) throw new Error('设计用例编号已存在');
      if (caseId !== null && number === null) throw new Error('设计用例不存在');
      number = number || sheet.max_row + 1;
      const identity = rowId;
      const beforeEntry = plan._rows(sheet, columns).find(([idx]) => idx === number);
      const before = beforeEntry ? { ...beforeEntry[1] } : {};
      const beforeHash = executionInputs.contentHash(designSnapshot(before, meta.rows[identity] ?? {}));
      if ('priority' in row) row.priority = plan.normalizePriority(textOrEmpty(row.priority));
      writeDefinition(sheet, columns, number, { id: identity, ...row });
      if (!meta.rows[identity]) meta.rows[identity] = {};
      const extra = meta.rows[identity] as Rec;
      for (const key of ['description', 'author', 'remarks', 'requirement_ids', 'source', 'business_path', 'prefix', 'covers']) {
        if (key in row) extra[key] = row[key];
      }
      if ('module' in row && row.module !== (before as Rec).module && !('business_path' in row)) {
        Reflect.deleteProperty(extra, 'business_path');
      }
      const afterEntry = plan._rows(sheet, columns).find(([idx]) => idx === number);
      const after = afterEntry ? (afterEntry[1] as Rec) : {};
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
      const targetId = String(caseId || row.id);
      const covData = asRec(readJsonStrict(coverageFile));
      const covCases = covData && Array.isArray(covData.cases) ? covData.cases : null;
      if (covData && covCases) {
        const entry = covCases.find((item) => isRecord(item) && (item as Rec).id === targetId);
        const entryRec = asRec(entry);
        const covers = Array.isArray(row.covers) ? row.covers : [];
        if (entryRec) {
          entryRec.covers = [...covers];
          if (covers.length > 0) entryRec.scenario = covers[0];
          executionInputs.writeJson(coverageFile, covData);
        }
      }
    }
    return buildView(projectId, session, folder, root);
  }, root);
}

export function link(projectId: string, caseId: string, replayCaseId: string, options: PlanOptions = {}): PlanView {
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
      const found = plan._rows(sheet, columns).find(([idx]) => idx === number);
      const row = { ...(found ? found[1] : {}) } as Rec;
      const cell = sheet.cell(number, columns.replay ?? 0, `${projectId}/${replayCaseId}`);
      cell.data_type = 's';
      cell.literalString = true;
      if (!meta.rows[caseId]) meta.rows[caseId] = {};
      const extra = meta.rows[caseId] as Rec;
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

function paragraphs(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => String(item)).join('\n');
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function completeDocument(document: Rec): boolean {
  return ['description', 'preconditions', 'steps', 'expected', 'source']
    .every((key) => document[key] && !paragraphs(document[key]).includes('【待确认'));
}

function importedRow(caseObj: Rec, projectName: string): Rec {
  const doc = caseDocument.document(caseObj as Parameters<typeof caseDocument.document>[0]) as Rec;
  const path = Array.isArray(doc.business_path) ? doc.business_path : [];
  const moduleName = path.length
    ? (path[0] === projectName ? path.slice(1) : path).join('/')
    : String(caseObj.module || '未分组');
  return {
    id: caseObj.id,
    title: caseDocument.functionalDescription(caseObj as Parameters<typeof caseDocument.functionalDescription>[0]),
    module: doc.module || moduleName,
    description: caseDocument.functionalDescription(caseObj as Parameters<typeof caseDocument.functionalDescription>[0]),
    source: structuredClone(doc.source ?? ''),
    type: caseObj.kind === 'ui' ? '页面' : '接口',
    priority: doc.priority || caseObj.priority || 'P1',
    preconditions: paragraphs(caseDocument.functionalPreconditions(caseObj as Parameters<typeof caseDocument.functionalPreconditions>[0])),
    steps: paragraphs(caseDocument.functionalSteps(caseObj as Parameters<typeof caseDocument.functionalSteps>[0])),
    expected: caseDocument.functionalExpected(caseObj as Parameters<typeof caseDocument.functionalExpected>[0]) || `1. ${caseDocument.MISSING_EXPECTED}`,
  };
}

export function importCases(projectId: string, caseIds: unknown, options: PlanOptions = {}): PlanView {
  const session = options.session ?? '';
  const expectedRevision = options.expectedRevision ?? options.expected_revision ?? null;
  const root = options.root ?? workspace();
  if (!Array.isArray(caseIds) || !caseIds.length || !caseIds.every((v): v is string => typeof v === 'string')) {
    throw new Error('请选择需要导入的可执行用例');
  }
  const cases = [...new Set(caseIds)].map((id) => projects.case(projectId, id, root) as Rec);
  return withSelected(projectId, session, (folder) => {
    const meta = checkRevision(folder, expectedRevision, root);
    archiveVersion(projectId, session, folder, meta, root);
    const defined = isFile(plan._file(root))
      ? new Set(((plan.show({ root }) as Rec).cases as Rec[]).map((r) => String(r.id)))
      : new Set<string>();
    if (caseIds.some((id) => defined.has(id))) {
      throw new Error('设计中已有同编号用例；请编辑它并保留原历史');
    }
    const projectName = (projects.get(projectId, { root }) as { name: string }).name;
    const rows = cases.map((c) => importedRow(c, projectName));
    const [book, sheet, columns] = openOrCreateBook(projectId, folder, rows[0] as Rec, root);
    try {
      const known = new Set(requirements(projectId, { root }).map((item) => String(item.id)));
      rows.forEach((row, number) => {
        const rowId = String(row.id);
        let index = number === 0 ? plan._find(sheet, columns, rowId) : null;
        index = index || sheet.max_row + 1;
        writeDefinition(sheet, columns, index, row);
        const replayCell = sheet.cell(index, columns.replay ?? 0, `${projectId}/${rowId}`);
        replayCell.data_type = 's';
        replayCell.literalString = true;
        const caseItem = cases[number] as Rec;
        const extensions = asRec(caseItem.extensions) ?? {};
        const doc = asRec(extensions.test_case_document) ?? {};
        const functionalDesign = asRec(extensions.functional_design);
        const reqIds = Array.isArray(caseItem.requirement_ids) ? caseItem.requirement_ids : [];
        const extra: Rec = {
          description: row.description,
          requirement_ids: reqIds
            .map((id) => `legacy/${String(id)}`)
            .filter((id) => known.has(id)),
          author: doc.author || '',
          remarks: doc.remarks || '',
          source: row.source,
        };
        for (const key of ['business_path', 'prefix']) {
          if (doc[key]) extra[key] = structuredClone(doc[key]);
        }
        extra.binding = {
          case_hash: executionInputs.contentHash(caseItem),
          design_hash: executionInputs.contentHash(designSnapshot(row, extra)),
          design_mapped: completeDocument(doc) && functionalDesign?.state !== 'unmapped',
        };
        meta.rows[rowId] = extra;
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

export function adopt(projectId: string, options: PlanOptions = {}): PlanView {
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
    const temporary = join(folder, `.adopt-${hexId()}.tmp`);
    try {
      copyFileSync(String(source.file), temporary);
      if (sha256File(temporary) !== sourceHash) {
        throw new Error('原会话设计表在复制期间变化，请重试');
      }
      renameSync(temporary, target);
    } finally {
      try { unlinkSync(temporary); } catch { /* ignore */ }
    }
    const meta: PlanMeta = { version: 1, rows: {}, adopted_from: source };
    executionInputs.writeJson(join(folder, 'design.json'), meta);
    return buildView(projectId, session, folder, root);
  }, root);
}

function rowDocument(row: Rec): Rec {
  return {
    description: row.description,
    preconditions: row.preconditions || '',
    steps: String(row.steps || '').split(/\r?\n/),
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

export function applyToCase(projectId: string, caseId: string, options: PlanOptions = {}): PlanView & { case_id: unknown; case_revision: unknown } {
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
    const current = projects.case(projectId, row.evidence.materialized_case_id, root) as Rec;
    const currentHash = executionInputs.contentHash(current);
    if (!meta.rows[caseId]) meta.rows[caseId] = {};
    const extra = meta.rows[caseId] as Rec;
    const binding = asRec(extra.binding);
    if (binding?.case_hash !== currentHash) {
      throw new Error('关联用例的版本已变化，请重新关联后再应用设计');
    }
    archiveVersion(projectId, session, folder, meta, root);
    const document = rowDocument(row);
    const candidate = caseDocument.apply(
      structuredClone(current) as Parameters<typeof caseDocument.apply>[0],
      { ...(caseDocument.document(current as Parameters<typeof caseDocument.document>[0]) as Rec), ...document } as Parameters<typeof caseDocument.apply>[1],
    ) as Rec;
    candidate.title = row.description;
    const extensions = (asRec(candidate.extensions) ?? {}) as Rec;
    extensions.functional_design = {
      state: 'unmapped',
      reason: '功能设计已保存，既有技术断言是否覆盖新预期尚未确认',
    };
    candidate.extensions = extensions;
    if (JSON.stringify(candidate) !== JSON.stringify(current)) {
      candidate.revision = Number(current.revision ?? 0) + 1;
    }
    projects.saveCases(projectId, [candidate as Parameters<typeof projects.saveCases>[1][number]], { expectedHashes: { [String(current.id)]: currentHash }, root });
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

export function recordedBinding(projectId: string, caseId: string, replayCase: string, assertions: unknown, { root = workspace() } = {}): void {
  const folder = plan._folder(root);
  if (!isFile(join(folder, 'design.json'))) return;
  const meta = readMetadata(folder, root);
  const view = buildView(projectId, String(sessionId() || ''), folder, root);
  const row = view.rows.find((item) => item.id === caseId);
  if (!row) return;
  const current = projects.case(projectId, replayCase, root) as Rec;
  const document = caseDocument.document(current as Parameters<typeof caseDocument.document>[0]) as Rec;
  const source = document.source || {};
  const withoutDigest = structuredClone(document);
  if (isRecord(withoutDigest.source)) Reflect.deleteProperty(withoutDigest.source as Rec, 'design_sha256');
  const srcRec = asRec(source);
  const sourceMatches = Boolean(
    srcRec
    && srcRec.kind === 'case_plan'
    && srcRec.case_id === caseId
    && typeof srcRec.file === 'string'
    && resolve(srcRec.file) === resolve(plan._file(root))
    && (srcRec.upstream || '') === row.source
    && srcRec.design_sha256 === executionInputs.contentHash(withoutDigest),
  );
  const extensions = asRec(current.extensions) ?? {};
  const automation = asRec(extensions.automation) ?? {};
  const actions = Array.isArray(automation.actions) ? automation.actions : [];
  const asserts = Array.isArray(automation.assertions) ? automation.assertions : [];
  const checks = [...actions, ...asserts].filter((step): step is Rec => isRecord(step) && 'assertion' in step);
  const explicit = checks.some((step) => asRec(step.oracle)?.source === 'explicit');
  const matchesFields = ['description', 'preconditions', 'expected', 'module', 'priority', 'author', 'remarks', 'prefix']
    .every((key) => (document[key] || '') === (row[key] || ''));
  const sameSteps = JSON.stringify(caseDocument.functionalSteps(current as Parameters<typeof caseDocument.functionalSteps>[0]))
    === JSON.stringify(caseDocument.functionalSteps({ extensions: { test_case_document: { steps: row.steps } } } as Parameters<typeof caseDocument.functionalSteps>[0]));
  const matched = Boolean(assertions)
    && explicit
    && sourceMatches
    && matchesFields
    && completeDocument(rowDocument(row))
    && JSON.stringify(document.business_path) === JSON.stringify(row.business_path)
    && sameSteps;
  if (!meta.rows[caseId]) meta.rows[caseId] = {};
  const extra = meta.rows[caseId] as Rec;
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

export function sync(projectId: string, options: PlanOptions = {}): PlanView {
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
        if (number !== null) {
          plan._set_status(sheet, columns, number, STATUS[row.status] ?? row.status, row.evidence.reason);
        }
      }
      plan._save(book, root);
    } finally {
      book.close();
    }
    return buildView(projectId, session, folder, root);
  }, root);
}

export async function run(projectId: string, caseIds: unknown, options: PlanOptions = {}): Promise<Rec> {
  const session = options.session ?? '';
  const engine = options.engine ?? 'playwright';
  const headed = options.headed ?? null;
  const root = options.root ?? workspace();
  const deps = options.deps ?? {};
  if (!Array.isArray(caseIds) || !caseIds.length || !caseIds.every((v): v is string => typeof v === 'string' && Boolean(v))) {
    throw new Error('请选择要回放的设计用例编号');
  }
  const [folder, materializedIds] = withSelected(projectId, session, (selectedFolder): [string, string[]] => {
    const view = buildView(projectId, session, selectedFolder, root);
    const selected = view.rows.filter((row) => caseIds.includes(row.id));
    if (!selected.length || selected.length !== new Set(caseIds).size || selected.some((r) => !r.evidence.binding_current)) {
      throw new Error('请选择已关联且设计未变化的设计行；草稿不能直接执行');
    }
    const ids = [...new Set(selected.map((r) => String(r.evidence.materialized_case_id ?? '')))];
    return [selectedFolder, ids];
  }, root);
  const runnerMod = deps.runner ?? (await import('./runner.mts') as { create: (projectId: string, caseIds: string[], engine: string, options: Rec) => Promise<Rec> });
  const jobsMod = deps.jobs ?? (await import('./server/jobs.mts').catch(() => null) as { ensureWorker?: () => unknown } | null);
  const made = await runnerMod.create(projectId, materializedIds, engine, {
    headed,
    session_id: session,
    plan_path: folder,
  });
  const dispatcher = jobsMod?.ensureWorker ? jobsMod.ensureWorker() : { status: 'unavailable' };
  return { ...made, queue_dispatcher: dispatcher };
}

export function history(projectId: string, version: string | number, { session = '', root = workspace() } = {}): PlanView {
  return withSelected(projectId, session, (folder) => {
    const file = join(folder, 'history', String(version), 'snapshot.json');
    if (!isFile(file)) throw new Error('设计历史版本不存在');
    const view = readJsonStrict(file) as PlanView;
    for (const row of view.rows) {
      const ev = row.evidence;
      if (!(row.status in STATUS)) {
        const res = ev.result;
        const status = res ? String(taskReportData.resultStatus(res as Parameters<typeof taskReportData.resultStatus>[0], { evidenceValid: Boolean(ev.current) })) : 'NotRun';
        row.status = status;
        row.conclusion = STATUS[status] ?? status;
        ev.status = status;
      }
      for (const entry of [...(ev.execution_history || []), ev.latest_execution]) {
        if (entry && !(textOrEmpty(entry.status) in STATUS)) {
          entry.status = taskReportData.resultStatus(entry as Parameters<typeof taskReportData.resultStatus>[0], { evidenceValid: Boolean(entry.evidence_valid) });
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

export function previousDeliveries(projectId: string, session = '', { root = workspace() } = {}): { deliveries: unknown } {
  const [selected] = planExecution.registered(projectId, session, { root });
  const actualSession = selected ? selected.session : session;
  return withSelected(projectId, actualSession, () => ({
    deliveries: planExecution.previousDeliveries(projectId, actualSession, { root }),
  }), root);
}

function buildSnapshot(view: PlanView): Rec {
  const cases: Rec[] = [];
  for (const row of view.rows) {
    const result = row.evidence.current ? row.evidence.result : null;
    const definition: Rec = {
      id: row.id,
      kind: 'scenario',
      title: row.description,
      module: row.module || '未分组',
      priority: row.priority || 'P1',
      preconditions: row.preconditions || '',
      steps: String(row.steps || '').split(/\r?\n/),
      expected: row.expected || '',
      requirement_ids: row.requirement_ids,
      ...(Array.isArray(row.covers) && row.covers.length > 0 ? { covers: [...row.covers] } : {}),
      extensions: { test_case_document: rowDocument(row) },
    };
    if (row.evidence.items?.length) {
      for (const item of row.evidence.items) {
        cases.push({ ...item, definition });
      }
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

export function exportPlan(projectId: string, { session = '', version = null, root = workspace() }: { session?: string; version?: string | number | null; root?: string } = {}): string {
  const view = version !== null ? history(projectId, version, { session, root }) : get(projectId, session, { root });
  if (version === null && !view.version && view.test_report?.report_id) {
    return taskReports.download(view.test_report.report_id, 'excel', { root }) as string;
  }
  const folder = join(_folder(projectId, session, root), 'exports');
  const prefix = `design-${view.version}-${view.revision.slice(0, 12)}`;
  const legacy = join(folder, `${prefix}.xlsx`);
  if (version !== null && isFile(legacy)) return legacy;
  const snapshot = buildSnapshot(view);
  const destination = join(folder, `${prefix}-${executionInputs.contentHash(snapshot).slice(0, 16)}.xlsx`);
  return withNamedLock('case-plan-export', destination, () => {
    if (!isFile(destination)) reporting.writeTask(snapshot as unknown as Parameters<typeof reporting.writeTask>[0], destination);
    return destination;
  }, root);
}

export { exportPlan as export, exportPlan as exportWorkbook };

registerCasePlansHooks({
  recordedBinding,
  _evidence: _evidence as unknown as Parameters<typeof registerCasePlansHooks>[0]['_evidence'],
  STATUS,
});
