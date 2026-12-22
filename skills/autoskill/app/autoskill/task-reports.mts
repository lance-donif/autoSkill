// Durable, retryable Excel, summary and issue-list delivery for completed test tasks.
import { textOrEmpty } from './core/text.mts';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as dataRefs from './data-refs.mts';
import { FINISHED, now, one } from './database.mts';
import { executionGuard } from './deletion.mts';
import * as deliverables from './deliverables.mts';
import * as executionInputs from './execution-inputs.mts';
import { canonicalPath, hexId, isFile, isRecord, readJsonStrict, sha256File } from './files.mts';
import * as knowledgeSync from './knowledge-sync.mts';
import { withNamedLock, withProjectLock } from './locking.mts';
import { workspace } from './paths.mts';
import * as reportLocations from './report-locations.mts';
import * as reporting from './reporting.mts';
import * as runtimeIdentity from './runtime-identity.mts';
import * as runtimeLog from './runtime-log.mts';
import * as taskBugs from './task-bugs.mts';
import * as taskMarkdown from './task-markdown.mts';
import * as taskReportData from './task-report-data.mts';
import * as taskWorkbook from './task-workbook.mts';
import { loadWorkbook } from './xlsx.mts';

export class DeliveryConflictError extends Error {
  constructor() {
    super('交付位置的 Excel 已被编辑或无法确认来源，已保留现有文件。可使用本次报告原件，或移开现有文件后按原报告标识重试。');
    this.name = 'DeliveryConflictError';
  }
}

export interface RenderOwnerIdentity {
  pid: number;
  [key: string]: unknown;
}

export interface ReportReceipt {
  report_id: string;
  kind: string;
  task_id: string;
  canonical_task_id?: string;
  task_session_id?: string;
  project_id?: string;
  outcome?: reporting.SnapshotOutcomeSummary;
  retry_url?: string;
  status?: string;
  error?: string;
  reason?: string;
  retryable?: boolean;
  code?: string;
  stage?: string;
  errno?: number;
  winerror?: number;
  generation?: unknown;
  source_hash?: string;
  snapshot_required?: boolean;
  updated_at?: string;
  generated_at?: string;
  render_owner_identity?: RenderOwnerIdentity;
  render_started_at?: string;
  receipt_saved?: boolean;
  excel?: string;
  sha256?: string;
  size?: number;
  download_url?: string;
  markdown?: string;
  markdown_sha256?: string;
  markdown_size?: number;
  markdown_download_url?: string;
  bugs?: string;
  bugs_sha256?: string;
  bugs_size?: number;
  bugs_download_url?: string;
  delivery_excel?: string;
  delivery_head?: string;
  initial_excel?: string;
  delivery_updated?: boolean;
  requirement?: string;
  run_ids?: string[];
  cycle_id?: string;
  report_generation?: number;
  cases?: number;
  execution_rows?: number;
  renderer?: string;
  template_id?: string;
  validation?: Record<string, unknown>;
  report_artifacts?: Record<string, { path: string; sha256: unknown; size: unknown }>;
  delivery?: Record<string, unknown>;
  _retained_excel?: ReportReceipt;
  _retained_artifacts?: Partial<ReportReceipt>;
  _pending_design_head?: string;
  [key: string]: unknown;
}

export interface DesignHead extends Record<string, unknown> {
  report_id?: string;
  previous_report_id?: string;
  delivered_sha256?: string;
}

interface ReportErrorLike extends Error {
  code?: string;
  errno?: number;
  winerror?: number;
  report_stage?: string;
  pending_design_head?: string;
}

interface ReportSnapshotWithCycle extends taskReportData.ReportSnapshot {
  cycle_id?: string;
  report_generation?: number;
}

interface SqlitePreparedStatement {
  get: (...params: unknown[]) => Record<string, unknown> | undefined;
}

interface SqliteConnectionLike {
  prepare: (sql: string) => SqlitePreparedStatement;
}

export function _folder(reportId: string, root: string = workspace()): string {
  return reportLocations.folder(reportId, root);
}

function defaultProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string } | null)?.code === 'EPERM';
  }
}

function baseReceipt(kind: string, taskId: string, reportId: string, projectId: string | null = null): ReportReceipt {
  return {
    report_id: reportId,
    kind,
    task_id: taskId,
    retry_url: `/api/task-reports/${encodeURIComponent(reportId)}/retry`,
    ...(projectId ? { project_id: projectId } : {}),
  };
}

export function workflowReportId(
  workflowId: string,
  cycleId: string,
  {
    connection = null,
    generation = null,
    root = workspace(),
  }: { connection?: SqliteConnectionLike | null; generation?: number | null; root?: string } = {},
): string {
  let gen = generation;
  if (gen === null && connection === null) {
    const row = one('SELECT generation FROM workflow_report_heads WHERE workflow_id=? AND cycle_id=?', [workflowId, cycleId] as never[], root) as { generation?: number } | null;
    gen = row ? (row.generation ?? 0) : 0;
  } else if (gen === null && connection !== null) {
    gen = 0;
    if (connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_report_heads'").get()) {
      const saved = connection.prepare('SELECT generation FROM workflow_report_heads WHERE workflow_id=? AND cycle_id=?').get(workflowId, cycleId);
      if (saved && typeof saved.generation === 'number') gen = saved.generation;
    }
  }
  if (gen === null || !Number.isInteger(gen) || gen < 0) throw new Error('工作流报告代次必须为非负整数');
  return `workflow_${executionInputs.contentHash(gen === 0 ? [workflowId, cycleId] : [workflowId, cycleId, gen])}`;
}

function fileSha256(file: string | URL): string {
  return sha256File(String(file));
}

export function _saved(reportId: string, root: string = workspace()): ReportReceipt | null {
  const file = join(_folder(reportId, root), 'receipt.json');
  return isFile(file) ? readJsonStrict(file) as ReportReceipt : null;
}

export function _design_head(file: string | URL): DesignHead {
  const selected = readJsonStrict(String(file));
  if (!isRecord(selected) || !/^design_[a-f0-9]{64}$/.test(textOrEmpty(selected.report_id))) {
    throw new Error('设计表交付记录无效，现有文件已保留');
  }
  return selected as DesignHead;
}

function interruptedDesign(reportId: string, root: string = workspace()): ReportReceipt | null {
  if (!reportId.startsWith('design_')) return null;
  const file = join(_folder(reportId, root), 'snapshot.json');
  if (!isFile(file)) return null;
  const snapshot = readJsonStrict(file) as Record<string, unknown>;
  const digest = reportId.slice(7);
  if (snapshot.kind !== 'design' || executionInputs.contentHash(snapshot) !== digest) return null;
  const taskId = textOrEmpty(snapshot.task_id);
  const projectId = textOrEmpty(snapshot.project_id);
  if (!/^plan-[0-9a-f]{32}$/.test(taskId)) return null;

  const folders: string[] = [];
  const regFile = join(root, '.local', 'case-plans', 'registered.json');
  if (isFile(regFile)) {
    try {
      const regRows = readJsonStrict(regFile);
      if (Array.isArray(regRows)) {
        for (const rawRow of regRows) {
          if (isRecord(rawRow) && rawRow.project_id === projectId && rawRow.folder) {
            folders.push(dataRefs.resolvePlanPath(String(rawRow.folder), root));
          }
        }
      }
    } catch { /* ignore */ }
  }
  for (const folder of new Set(folders)) {
    const binding = join(folder, 'execution-tasks', taskId, 'bindings.json');
    if (!isFile(binding)) continue;
    try {
      const value = readJsonStrict(binding) as Record<string, unknown>;
      const head = join(dirname(binding), 'delivery-head.json');
      const selected = _design_head(head);
      const recorded = value.report_id;
      if (
        value.task_id === taskId
        && value.project_id === projectId
        && selected.report_id === reportId
        && recorded !== reportId
        && (!recorded || selected.previous_report_id === recorded)
      ) {
        return {
          ...baseReceipt('design', taskId, reportId, projectId),
          delivery_excel: typeof value.delivery_excel === 'string' ? value.delivery_excel : undefined,
          ...(!recorded && !value.initial_report_id && typeof value.initial_excel === 'string' ? { initial_excel: value.initial_excel } : {}),
          delivery_head: dataRefs.storePlanReference(head, root),
          generation: digest,
          source_hash: digest,
          snapshot_required: true,
          status: 'failed',
          retryable: true,
          error: '用例报告导出已中断，请从此任务的冻结快照手动重试。',
        };
      }
    } catch { /* ignore unreadable legacy report entry */ }
  }
  return null;
}

function isAvailable(receipt: Partial<ReportReceipt>, artifact: string, root: string = workspace()): boolean {
  const prefix = artifact === 'excel' ? '' : `${artifact}_`;
  const reportId = receipt.report_id;
  const ref = receipt[artifact];
  if (!reportId || typeof ref !== 'string') return false;
  try {
    const folder = canonicalPath(_folder(reportId, root));
    const file = dataRefs.resolve(ref, root);
    return (
      canonicalPath(dirname(file)) === folder
      && isFile(file)
      && fileSha256(file) === receipt[`${prefix}sha256`]
      && statSync(file).size === receipt[`${prefix}size`]
    );
  } catch {
    return false;
  }
}

function publicReceipt(receipt: ReportReceipt, root: string = workspace()): ReportReceipt {
  const hidden = new Set(['_retained_excel', '_retained_artifacts', '_pending_design_head']);
  const value: Record<string, unknown> = {};
  for (const [k, item] of Object.entries(receipt)) {
    if (!hidden.has(k)) value[k] = item;
  }
  for (const artifact of ['excel', 'markdown', 'bugs']) {
    if (typeof value[artifact] === 'string' && value[artifact]) {
      value[artifact] = dataRefs.resolve(value[artifact] as string, root);
    }
  }
  for (const artifact of ['delivery_excel', 'initial_excel']) {
    if (typeof value[artifact] === 'string' && value[artifact]) {
      value[artifact] = dataRefs.resolvePlanPath(value[artifact] as string, root);
    }
  }
  if (value.code === 'delivery_conflict') {
    const retained: Partial<ReportReceipt> = receipt._retained_artifacts || receipt;
    const originals: Record<string, { path: string; sha256: unknown; size: unknown }> = {};
    for (const artifact of ['excel', 'markdown', 'bugs']) {
      if (isAvailable(retained, artifact, root)) {
        const prefix = artifact === 'excel' ? '' : `${artifact}_`;
        originals[artifact] = {
          path: dataRefs.resolve(textOrEmpty(retained[artifact]), root),
          sha256: retained[`${prefix}sha256`],
          size: retained[`${prefix}size`],
        };
      }
    }
    if (Object.keys(originals).length === 3) value.report_artifacts = originals;
  }
  return value as ReportReceipt;
}

const ARTIFACT_FIELDS = new Set([
  'excel', 'download_url', 'sha256', 'size',
  'markdown', 'markdown_download_url', 'markdown_sha256', 'markdown_size',
  'bugs', 'bugs_download_url', 'bugs_sha256', 'bugs_size',
]);

function unavailableReceipt(
  receipt: ReportReceipt,
  message: string,
  details: Record<string, unknown> = {},
  root: string = workspace(),
): ReportReceipt {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(publicReceipt({ ...receipt, ...details }, root))) {
    if (!ARTIFACT_FIELDS.has(k)) out[k] = v;
  }
  return { ...out, status: 'failed', error: message, retryable: true } as ReportReceipt;
}

function failureDetails(error: unknown): Record<string, unknown> {
  const err = (error && typeof error === 'object' ? error : {}) as ReportErrorLike;
  const details: Record<string, unknown> = { stage: err.report_stage || 'report' };
  if (err.errno !== undefined && err.errno !== null) details.errno = err.errno;
  if (err.winerror !== undefined && err.winerror !== null) details.winerror = err.winerror;
  if (error instanceof DeliveryConflictError) {
    details.code = 'delivery_conflict';
  } else if (details.winerror === 32 || details.winerror === 33 || err.code === 'EBUSY') {
    details.code = 'file_in_use';
  } else if (err.code === 'EACCES' || err.code === 'EPERM') {
    details.code = 'permission_denied';
  }
  return details;
}

function checkDesignCopy(receipt: ReportReceipt, root: string = workspace()): void {
  reporting.reportStage('design_initial', () => {
    if (receipt.initial_excel && fileSha256(dataRefs.resolvePlanPath(receipt.initial_excel, root)) !== receipt.sha256) {
      throw new DeliveryConflictError();
    }
  });
  if (!receipt.delivery_excel) return;
  reporting.reportStage('design_delivery', () => {
    const head = _design_head(dataRefs.resolvePlanPath(String(receipt.delivery_head ?? ''), root));
    if (head.report_id === receipt.report_id && fileSha256(dataRefs.resolvePlanPath(String(receipt.delivery_excel), root)) !== receipt.sha256) {
      throw new DeliveryConflictError();
    }
  });
}

export function _validate(
  receipt: ReportReceipt,
  { processAlive = defaultProcessAlive, root = workspace() }: { processAlive?: (pid: number) => boolean; root?: string } = {},
): ReportReceipt {
  if (receipt.status === 'generating' && receipt.render_owner_identity) {
    const owner = receipt.render_owner_identity;
    if (!(runtimeIdentity.owns(owner.pid, owner, root) && processAlive(owner.pid))) {
      return unavailableReceipt(receipt, '报告导出进程已中断，请手动重试；原执行不会重跑。', {}, root);
    }
  }
  if (receipt.status !== 'ready') return publicReceipt(receipt, root);
  if (!['excel', 'markdown', 'bugs'].every((artifact) => isAvailable(receipt, artifact, root))) {
    return unavailableReceipt(receipt, 'Excel、Markdown 或 Bug 清单文件缺失或内容已变化，请从冻结快照重试生成。', {}, root);
  }
  if (receipt.kind === 'design') {
    try {
      checkDesignCopy(receipt, root);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return unavailableReceipt(receipt, `正式用例 Excel 或初始副本无法核验：${msg}`, failureDetails(error), root);
    }
  }
  if (receipt.kind === 'workflow') {
    for (const runId of receipt.run_ids || []) {
      const run = one('SELECT delete_requested FROM runs WHERE id = ?', [runId] as never[], root) as { delete_requested?: number | boolean } | null;
      if (!run || run.delete_requested) {
        return unavailableReceipt(receipt, '关联运行的执行证据已删除，请重新生成报告以反映当前证据状态。', {}, root);
      }
    }
  }
  return publicReceipt(receipt, root);
}

function receiptMatchesTaskId(receipt: ReportReceipt, taskId: string): boolean {
  const candidates = new Set<string>([
    receipt.task_id,
    ...(receipt.canonical_task_id ? [receipt.canonical_task_id] : []),
    ...(receipt.task_session_id ? [receipt.task_session_id] : []),
    ...(receipt.project_id ? [receipt.project_id, `project-${receipt.project_id}`] : []),
  ]);
  return candidates.has(taskId);
}

export function get(
  reportId: string,
  { root = workspace(), taskId = null }: { root?: string; taskId?: string | null } = {},
): ReportReceipt {
  _folder(reportId, root);
  if (reportId.startsWith('run_')) {
    const run = one('SELECT delete_requested FROM runs WHERE id = ?', [reportId.slice(4)] as never[], root) as { delete_requested?: number | boolean } | null;
    if (!run || run.delete_requested) {
      throw new Error('运行已删除或正在删除，测试报告不再提供下载');
    }
  }
  const saved = _saved(reportId, root) || interruptedDesign(reportId, root);
  if (!saved) throw new Error('测试报告不存在；任务尚未生成报告或记录已删除');
  const validated = _validate(saved, { root });
  if (taskId !== null && taskId !== undefined && !receiptMatchesTaskId(validated, String(taskId))) {
    throw new Error('报告与指定任务编号不匹配');
  }
  return validated;
}

type ReportPeeker = (reportId: string) => unknown;
let reportPeeker: ReportPeeker | null = null;

export function registerReportPeeker(fn: ReportPeeker): void {
  reportPeeker = fn;
}

export function peek(reportId: string): unknown {
  if (!reportPeeker) throw new Error('task-state report peeker has not been registered');
  return reportPeeker(reportId);
}

function persistFailure(
  base: ReportReceipt,
  error: unknown,
  generation: unknown,
  { save = true, root = workspace() }: { save?: boolean; root?: string } = {},
): ReportReceipt {
  const err = (error && typeof error === 'object' ? error : {}) as ReportErrorLike;
  const details = failureDetails(error);
  const hint = details.code === 'file_in_use' ? '（请先关闭正在打开的 功能测试用例.xlsx 后重试）' : '';
  const message = error instanceof Error ? error.message : String(error);
  const receipt: ReportReceipt = {
    ...base,
    status: 'failed',
    error: `测试报告生成失败：${message}${hint}`,
    retryable: true,
    ...details,
    generation,
    updated_at: now(),
    ...(err.pending_design_head !== undefined ? { _pending_design_head: err.pending_design_head } : {}),
  };
  if (!save) return { ...publicReceipt(receipt, root), receipt_saved: false };
  try {
    executionInputs.writeJson(join(_folder(base.report_id, root), 'receipt.json'), receipt);
  } catch {
    receipt.receipt_saved = false;
  }
  return publicReceipt(receipt, root);
}

function retainedArtifacts(
  receipt: ReportReceipt | null | undefined,
  digest: string | undefined,
  root: string = workspace(),
): Partial<ReportReceipt> | null {
  if (!receipt || !digest) return null;
  const candidate: Partial<ReportReceipt> = receipt._retained_artifacts || receipt._retained_excel || receipt;
  if (candidate.source_hash !== digest || !isCurrentWorkbookLayout(candidate) || !isAvailable(candidate, 'excel', root)) return null;
  const retained: Partial<ReportReceipt> = {};
  for (const key of ['report_id', 'source_hash', 'excel', 'sha256', 'size', 'renderer', 'template_id', 'validation', 'cases', 'execution_rows']) {
    if (key in candidate) retained[key] = candidate[key];
  }
  for (const artifact of ['markdown', 'bugs']) {
    if (isAvailable(candidate, artifact, root)) {
      for (const k of [artifact, `${artifact}_sha256`, `${artifact}_size`]) {
        retained[k] = candidate[k];
      }
    }
  }
  return retained;
}

function loadFrozenSnapshot(base: ReportReceipt, saved: ReportReceipt, root: string = workspace()): ReportSnapshotWithCycle | null {
  const file = join(_folder(base.report_id, root), 'snapshot.json');
  if (!isFile(file)) {
    if (saved.source_hash || saved.status === 'ready' || saved.snapshot_required) {
      throw new Error('历史报告冻结快照缺失，不能读取当前数据替代当时测试');
    }
    return null;
  }
  const snapshot = readJsonStrict(file) as ReportSnapshotWithCycle;
  if (snapshot.kind !== base.kind || snapshot.task_id !== base.task_id) {
    throw new Error('报告冻结快照不属于当前任务，不能混用其他任务的数据');
  }
  if (saved.source_hash && executionInputs.contentHash(snapshot) !== saved.source_hash) {
    throw new Error('报告冻结快照内容校验失败，不能改用当前数据补写历史');
  }
  if (
    base.kind === 'workflow'
    && workflowReportId(snapshot.task_id, String(snapshot.cycle_id ?? ''), { generation: snapshot.report_generation ?? 0, root }) !== base.report_id
  ) {
    throw new Error('报告冻结快照不属于当前工作流周期');
  }
  return snapshot;
}

const FORMULA_ERROR_TOKENS = new Set(['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!']);
const EXPECTED_SHEET_NAMES = ['概览', '功能测试用例'] as const;
const WORKBOOK_LAYOUT_VERSION = 'dual-sheet-v1';

function isCurrentWorkbookLayout(receipt: Partial<ReportReceipt> | null | undefined): boolean {
  return receipt?.workbook_layout === WORKBOOK_LAYOUT_VERSION;
}

function verifySheetHeaderRow(
  sheet: ReturnType<ReturnType<typeof loadWorkbook>['getSheet']>,
  expected: readonly string[],
  sheetName: string,
): void {
  const actual = sheet.row(1).slice(0, expected.length).map((cell) => cell.value);
  if (actual.length !== expected.length || actual.some((value, idx) => value !== expected[idx])) {
    throw new Error(`工作表「${sheetName}」表头与契约不匹配，未交付文件`);
  }
}

function countMainSheetCaseRows(sheet: ReturnType<ReturnType<typeof loadWorkbook>['getSheet']>): number {
  const grouped = new Set<number>();
  for (const merged of sheet.merged_cells.ranges) {
    for (let r = merged.min_row; r <= merged.max_row; r += 1) {
      grouped.add(r);
    }
  }
  let count = 0;
  let rowNum = 2;
  for (const row of sheet.iter_rows({ min_row: 2, max_col: 1, values_only: true })) {
    if (!grouped.has(rowNum) && row[0] !== null && row[0] !== undefined && String(row[0]).trim() !== '') {
      count += 1;
    }
    rowNum += 1;
  }
  return count;
}

function readWorkbookVerify(file: string | URL): void {
  const book = loadWorkbook(String(file));
  try {
    const names = book.sheetnames;
    if (
      names.length !== EXPECTED_SHEET_NAMES.length
      || names[0] !== EXPECTED_SHEET_NAMES[0]
      || names[1] !== EXPECTED_SHEET_NAMES[1]
    ) {
      throw new Error(`Excel 必须仅包含工作表「${EXPECTED_SHEET_NAMES.join('」、「')}」，实际为：${names.join('、')}`);
    }
    const mainSheet = book.getSheet('功能测试用例');
    if (mainSheet.max_column !== taskWorkbook.HEADERS.length) {
      throw new Error('工作表「功能测试用例」列数不是 14 列，未交付文件');
    }
    verifySheetHeaderRow(mainSheet, taskWorkbook.HEADERS, '功能测试用例');

    const caseCount = countMainSheetCaseRows(mainSheet);
    const overviewTotal = book.getSheet('概览').getCell('A8').value;
    if (overviewTotal !== caseCount) {
      throw new Error(`工作表「概览」总数（${String(overviewTotal)}）与「功能测试用例」用例数（${caseCount}）不一致，未交付文件`);
    }
    for (const sheet of book.worksheets) {
      for (const row of sheet.iter_rows({ values_only: true })) {
        for (const value of row) {
          if (typeof value === 'string' && FORMULA_ERROR_TOKENS.has(value.trim())) {
            throw new Error(`工作表「${sheet.title}」存在公式错误 ${value.trim()}，未交付文件`);
          }
        }
      }
    }
  } finally {
    book.close();
  }
}

function renderMarkdownArtifact(
  snapshot: ReportSnapshotWithCycle,
  folder: string,
  digest: string,
  excelLink: string,
  artifact: 'markdown' | 'bugs',
  existing: Partial<ReportReceipt> | null,
  root: string = workspace(),
): [string, Record<string, unknown>] {
  let file = join(folder, `${artifact === 'markdown' ? '测试简报-' : 'Bug清单-'}${digest.slice(0, 16)}.md`);
  const [expected, summary] = (artifact === 'markdown'
    ? taskMarkdown.render(snapshot as unknown as Parameters<typeof taskMarkdown.render>[0], { excelLink: excelLink as unknown as undefined })
    : taskBugs.render(snapshot as unknown as Parameters<typeof taskBugs.render>[0], { excelLink: excelLink as unknown as undefined })) as unknown as [string, Record<string, unknown>];
  if (existing && isAvailable(existing, artifact, root)) {
    file = dataRefs.resolve(String(existing[artifact] ?? ''), root);
    readFileSync(file, 'utf8');
  } else {
    if (artifact === 'markdown') {
      taskMarkdown.writeTask(snapshot as unknown as Parameters<typeof taskMarkdown.writeTask>[0], file, { excelLink: excelLink as unknown as undefined });
    } else {
      taskBugs.writeTask(snapshot as unknown as Parameters<typeof taskBugs.writeTask>[0], file, { excelLink: excelLink as unknown as undefined });
    }
    if (readFileSync(file, 'utf8') !== expected) {
      throw new Error('Markdown 内容不匹配当前冻结快照，未交付文件');
    }
  }
  return artifact === 'markdown'
    ? [file, {
      summary_counts: summary.counts,
      summary_istqb: summary.istqb,
      summary_cases: summary.cases,
      summary_execution_rows: summary.execution_rows,
    }]
    : [file, { bugs_count: summary.issues, bugs_counts: summary.counts }];
}

function digestIfPresent(file: string): string | null {
  return isFile(file) ? fileSha256(file) : null;
}

function copyWorkbook(source: string, destination: string, digest: string, previous: string | null = null): void {
  const needsCopy = (): boolean => {
    const current = digestIfPresent(destination);
    if (current === digest) return false;
    if (current !== null && current !== previous) throw new DeliveryConflictError();
    return true;
  };
  mkdirSync(dirname(destination), { recursive: true });
  if (!needsCopy()) return;
  const temporary = join(dirname(destination), `.plan-delivery-${hexId()}.xlsx`);
  try {
    copyFileSync(source, temporary);
    readWorkbookVerify(temporary);
    if (fileSha256(temporary) !== digest) {
      throw new Error('报告 Excel 复制校验失败，请从冻结快照重试');
    }
    if (needsCopy()) renameSync(temporary, destination);
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
}

function restoreDesignArtifact(receipt: ReportReceipt, root: string = workspace()): void {
  if (!receipt.excel || !receipt.sha256 || isAvailable(receipt, 'excel', root)) return;
  for (const key of ['initial_excel', 'delivery_excel'] as const) {
    const ref = receipt[key];
    if (!ref) continue;
    const file = dataRefs.resolvePlanPath(ref, root);
    if (isFile(file) && fileSha256(file) === receipt.sha256) {
      const canonical = dataRefs.resolve(receipt.excel, root);
      copyWorkbook(file, canonical, receipt.sha256, digestIfPresent(canonical));
      return;
    }
  }
}

function publishDesignCopy(
  receipt: ReportReceipt,
  file: string,
  root: string = workspace(),
  previousInitialSha256: string | null = null,
): Record<string, unknown> {
  const digest = String(receipt.sha256 ?? '');
  if (receipt.initial_excel) {
    reporting.reportStage('design_initial', () => {
      copyWorkbook(file, dataRefs.resolvePlanPath(String(receipt.initial_excel), root), digest, previousInitialSha256);
    });
  }
  if (!receipt.delivery_excel) return {};
  return reporting.reportStage('design_delivery', () => {
    const head = dataRefs.resolvePlanPath(String(receipt.delivery_head ?? ''), root);
    const selected = _design_head(head);
    if (selected.report_id !== receipt.report_id) return { delivery_updated: false };
    const previousDeliverySha = selected.delivered_sha256 ?? previousInitialSha256 ?? null;
    copyWorkbook(file, dataRefs.resolvePlanPath(String(receipt.delivery_excel), root), digest, previousDeliverySha);
    if (selected.delivered_sha256 !== digest) {
      executionInputs.writeJson(head, { ...selected, delivered_sha256: digest });
    }
    return { delivery_updated: true };
  });
}

function selectDesign(
  base: ReportReceipt,
  saved: ReportReceipt | null,
  capture: () => ReportSnapshotWithCycle | null,
  retryFlag: boolean,
  root: string = workspace(),
): boolean {
  if (retryFlag) {
    if (!saved || !('_pending_design_head' in saved)) return false;
    reporting.reportStage('snapshot', () => loadFrozenSnapshot(base, saved, root));
  } else if (!saved) {
    reporting.reportStage('snapshot', () => {
      executionInputs.writeJson(join(_folder(base.report_id, root), 'snapshot.json'), capture());
    });
  }
  return reporting.reportStage('design_delivery', () => {
    const head = dataRefs.resolvePlanPath(String(base.delivery_head ?? ''), root);
    const selected: DesignHead = existsSync(head) ? _design_head(head) : {};
    const previousHeadHash = executionInputs.contentHash(selected);
    if (retryFlag && previousHeadHash !== saved?._pending_design_head) return false;
    const updated: DesignHead = { ...selected, report_id: base.report_id };
    if (selected.report_id && selected.report_id !== base.report_id) {
      updated.previous_report_id = selected.report_id;
    }
    if (selected.report_id && !('delivered_sha256' in selected)) {
      const previous = _saved(selected.report_id, root);
      if (
        previous?.status === 'ready'
        && previous.delivery_updated !== false
        && previous.sha256
        && previous.task_id === base.task_id
        && previous.delivery_excel
        && dataRefs.resolvePlanPath(previous.delivery_excel, root) === dataRefs.resolvePlanPath(String(base.delivery_excel ?? ''), root)
      ) {
        updated.delivered_sha256 = previous.sha256;
      }
    }
    if (JSON.stringify(selected) !== JSON.stringify(updated)) {
      try {
        executionInputs.writeJson(head, updated);
      } catch (error: unknown) {
        if (error && typeof error === 'object') {
          (error as ReportErrorLike).pending_design_head = previousHeadHash;
        }
        throw error;
      }
    }
    return selected.report_id !== base.report_id;
  });
}

function storedMeta(artifact: string, file: string, root: string): Record<string, unknown> {
  const prefix = artifact === 'excel' ? '' : `${artifact}_`;
  return {
    [artifact]: dataRefs.store(file, root),
    [`${prefix}sha256`]: fileSha256(file),
    [`${prefix}size`]: statSync(file).size,
  };
}

function renderReport(
  baseInput: ReportReceipt,
  snapshot: ReportSnapshotWithCycle,
  generation: unknown,
  existing: Partial<ReportReceipt> | null = null,
  root: string = workspace(),
  previousInitialSha256: string | null = null,
): ReportReceipt {
  const base: ReportReceipt = {
    ...baseInput,
    render_owner_identity: runtimeIdentity.current(process.pid, root) as RenderOwnerIdentity,
    render_started_at: now(),
    ...(baseInput.kind === 'workflow' ? { cycle_id: snapshot.cycle_id, report_generation: snapshot.report_generation ?? 0 } : {}),
  };
  const folder = _folder(base.report_id, root);
  const digest = executionInputs.contentHash(snapshot);
  const snapshotFile = join(folder, 'snapshot.json');
  reporting.reportStage('snapshot', () => {
    if (!isFile(snapshotFile) || executionInputs.contentHash(readJsonStrict(snapshotFile)) !== digest) {
      executionInputs.writeJson(snapshotFile, snapshot);
    }
  });
  const partial: ReportReceipt = {
    ...existing,
    ...base,
    status: 'generating',
    generation,
    source_hash: digest,
    snapshot_required: true,
    workbook_layout: WORKBOOK_LAYOUT_VERSION,
  };
  const receiptPath = join(folder, 'receipt.json');
  executionInputs.writeJson(receiptPath, partial);
  let file = join(folder, `测试用例-${digest.slice(0, 16)}.xlsx`);
  let built: Record<string, unknown>;
  if (existing && existing.source_hash === digest && isCurrentWorkbookLayout(existing) && isAvailable(existing, 'excel', root)) {
    file = dataRefs.resolve(String(existing.excel ?? ''), root);
    built = {};
    for (const k of ['renderer', 'template_id', 'validation', 'cases', 'execution_rows']) {
      if (k in existing) built[k] = existing[k];
    }
  } else {
    built = reporting.reportStage('workbook_write', () => reporting.writeTask(snapshot, file)) as unknown as Record<string, unknown>;
  }
  reporting.reportStage('workbook_validate', () => readWorkbookVerify(file));
  const excelMeta = storedMeta('excel', file, root);
  Object.assign(partial, excelMeta, built);
  executionInputs.writeJson(receiptPath, partial);

  const excelLink = encodeURIComponent(basename(file));
  const [markdown, brief] = reporting.reportStage('markdown', () => (
    renderMarkdownArtifact(snapshot, folder, digest, excelLink, 'markdown', existing, root)
  ));
  const mdMeta = storedMeta('markdown', markdown, root);
  Object.assign(partial, mdMeta);
  executionInputs.writeJson(receiptPath, partial);

  const [bugs, issueStats] = reporting.reportStage('bugs', () => (
    renderMarkdownArtifact(snapshot, folder, digest, excelLink, 'bugs', existing, root)
  ));
  const bugsMeta = storedMeta('bugs', bugs, root);
  const quotedId = encodeURIComponent(base.report_id);
  const builtValidation = (isRecord(built.validation) ? built.validation : {}) as Record<string, unknown>;
  const outcome = reporting.summarizeSnapshotOutcome(snapshot);
  const receipt: ReportReceipt = {
    ...base,
    canonical_task_id: snapshot.task_id,
    ...(snapshot.session_id ? { task_session_id: snapshot.session_id } : {}),
    status: 'ready',
    ...excelMeta,
    download_url: `/api/task-reports/${quotedId}/excel`,
    ...mdMeta,
    markdown_download_url: `/api/task-reports/${quotedId}/markdown`,
    ...bugsMeta,
    bugs_download_url: `/api/task-reports/${quotedId}/bugs`,
    source_hash: digest,
    generation,
    generated_at: now(),
    retryable: false,
    run_ids: snapshot.run_ids || [],
    cases: snapshot.cases.length,
    outcome,
    ...built,
    ...brief,
    ...issueStats,
    workbook_layout: WORKBOOK_LAYOUT_VERSION,
    validation: { ...builtValidation, workbook_readable: true, markdown_readable: true, bugs_readable: true },
  };
  if (base.kind === 'design') {
    Object.assign(partial, bugsMeta);
    executionInputs.writeJson(receiptPath, partial);
    Object.assign(receipt, publishDesignCopy(receipt, file, root, previousInitialSha256));
  }
  executionInputs.writeJson(receiptPath, receipt);
  return receipt;
}

function reuseReport(
  saved: ReportReceipt,
  retryFlag: boolean,
  selectedDesign: boolean,
  root: string = workspace(),
): ReportReceipt | null {
  if (saved.status === 'ready' && !isCurrentWorkbookLayout(saved)) {
    return null;
  }
  if (saved.kind === 'design' && saved.status === 'ready' && (retryFlag || selectedDesign)) {
    if (retryFlag) {
      reporting.reportStage('snapshot', () => loadFrozenSnapshot(saved, saved, root));
      restoreDesignArtifact(saved, root);
    }
    if (['excel', 'markdown', 'bugs'].every((artifact) => isAvailable(saved, artifact, root))) {
      try {
        const updated = publishDesignCopy(saved, dataRefs.resolve(String(saved.excel ?? ''), root), root);
        return { ..._validate(saved, { root }), ...updated };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return unavailableReceipt(saved, `测试报告生成失败：${msg}`, failureDetails(error), root);
      }
    }
  }
  if (!retryFlag && (saved.status !== 'ready' || (saved.markdown && saved.bugs))) {
    return _validate(saved, { root });
  }
  return null;
}

function failedExport(base: ReportReceipt, error: unknown, generation: unknown, root: string = workspace()): ReportReceipt {
  const saved = _saved(base.report_id, root);
  const stage = error && typeof error === 'object' ? String((error as ReportErrorLike).report_stage ?? '') : '';
  if (saved?.status === 'ready' && ['design_initial', 'design_delivery'].includes(stage)) {
    const msg = error instanceof Error ? error.message : String(error);
    return unavailableReceipt(saved, `测试报告生成失败：${msg}`, failureDetails(error), root);
  }
  const retained = retainedArtifacts(saved, base.source_hash, root);
  return persistFailure(retained ? { ...base, _retained_artifacts: retained } : base, error, generation, { root });
}

function logReportResult(
  base: ReportReceipt,
  started: number,
  result: ReportReceipt,
  exc: unknown = null,
): ReportReceipt {
  const status = result.status || 'failed';
  runtimeLog.emit(status === 'ready' ? 'info' : 'warn', 'report', status === 'ready' ? 'report.build' : 'report.failed', {
    exc: exc as NonNullable<Parameters<typeof runtimeLog.emit>[3]>['exc'],
    project_id: base.project_id,
    run_id: base.kind === 'run' ? base.task_id : null,
    ms: runtimeLog.elapsedMs(started),
    status,
    err: result.error || result.reason,
    meta: { report_id: base.report_id, kind: base.kind },
  });
  return result;
}

function ensureReport(
  base: ReportReceipt,
  generation: unknown,
  capture: () => ReportSnapshotWithCycle | null,
  retryFlag: boolean,
  root: string = workspace(),
): ReportReceipt {
  const started = performance.now();
  try {
    const runWithProjectLock = <T,>(fn: () => T): T => (
      base.project_id && base.kind !== 'workflow' ? withProjectLock(base.project_id, fn, root) : fn()
    );
    return runWithProjectLock(() => withNamedLock('test-report', base.report_id, () => {
      if (base.project_id && base.kind !== 'workflow') {
        reportLocations.bind(base.report_id, base.project_id, root);
      }
      let failureBase: ReportReceipt = base;
      try {
        const saved = _saved(base.report_id, root);
        let selectedDesign = false;
        if (base.kind === 'design') {
          failureBase = {
            ...base,
            source_hash: String(generation),
            ...(saved && '_pending_design_head' in saved ? { _pending_design_head: saved._pending_design_head } : {}),
          };
          selectedDesign = selectDesign(base, saved, capture, retryFlag, root);
        }
        if (saved?.status === 'failed' && !retryFlag) return _validate(saved, { root });
        const sameGeneration = Boolean(saved && executionInputs.contentHash(saved.generation) === executionInputs.contentHash(generation));
        if (sameGeneration && saved) {
          failureBase = {
            ...base,
            ...(saved.source_hash ? { source_hash: saved.source_hash } : {}),
            snapshot_required: Boolean(
              saved.snapshot_required
              || saved.status === 'ready'
              || isFile(join(_folder(base.report_id, root), 'snapshot.json')),
            ),
          };
          const retained = retainedArtifacts(saved, saved.source_hash, root);
          if (retained) failureBase._retained_artifacts = retained;
          const available = reuseReport(saved, retryFlag, selectedDesign, root);
          if (available !== null) return available;
        }
        const snapshot = (sameGeneration && saved ? loadFrozenSnapshot(base, saved, root) : null) ?? capture();
        if (!snapshot) throw new Error('报告冻结快照缺失，无法生成报告');
        failureBase = { ...base, source_hash: executionInputs.contentHash(snapshot) };
        const retained = sameGeneration && saved ? retainedArtifacts(saved, failureBase.source_hash, root) : null;
        if (retained) failureBase._retained_artifacts = retained;
        const previousInitialSha = saved && !isCurrentWorkbookLayout(saved) && typeof saved.sha256 === 'string'
          ? saved.sha256
          : null;
        return logReportResult(base, started, _validate(renderReport(base, snapshot, generation, retained, root, previousInitialSha), { root }));
      } catch (error: unknown) {
        return logReportResult(base, started, failedExport(failureBase, error, generation, root), error);
      }
    }, root));
  } catch (error: unknown) {
    return logReportResult(base, started, persistFailure(base, error, generation, { save: false, root }), error);
  }
}

export function forDesign(
  snapshot: ReportSnapshotWithCycle,
  destination: string,
  head: string,
  { initial = null, requirement = null, root = workspace() }: { initial?: string | null; requirement?: string | null; root?: string } = {},
): ReportReceipt {
  const digest = executionInputs.contentHash(snapshot);
  const reqName = requirement || snapshot.metadata?.requirement;
  const base: ReportReceipt = {
    ...baseReceipt('design', snapshot.task_id, `design_${digest}`, snapshot.project_id),
    delivery_excel: dataRefs.storePlanReference(destination, root),
    delivery_head: dataRefs.storePlanReference(head, root),
    ...(reqName ? { requirement: String(reqName) } : {}),
    ...(initial !== null ? { initial_excel: dataRefs.storePlanReference(initial, root) } : {}),
  };
  return ensureReport(base, digest, () => snapshot, false, root);
}

interface RunPrecheckRow {
  status?: string;
  delete_requested?: number | boolean;
  project_id?: string;
}

function runReportPrecheck(base: ReportReceipt, row: RunPrecheckRow | null): ReportReceipt | null {
  if (!row || row.delete_requested) {
    return { ...base, status: 'skipped', reason: '运行已删除或正在删除，不再生成报告', retryable: false };
  }
  if (!row.status || !FINISHED.includes(row.status)) {
    return { ...base, status: 'pending', reason: '运行尚未结束，完成后生成 Excel、简报和 Bug 清单', retryable: false };
  }
  return null;
}

export function forRun(runId: string, { retry: retryFlag = false, root = workspace() }: { retry?: boolean; root?: string } = {}): ReportReceipt {
  let base = baseReceipt('run', runId, `run_${runId}`);
  _folder(base.report_id, root);
  const initial = one('SELECT status, delete_requested, project_id FROM runs WHERE id = ?', [runId] as never[], root) as RunPrecheckRow | null;
  const early = runReportPrecheck(base, initial);
  if (early) return early;
  base = baseReceipt('run', runId, `run_${runId}`, initial?.project_id ?? null);
  return executionGuard(runId, () => {
    const run = one('SELECT * FROM runs WHERE id = ?', [runId] as never[], root) as (taskReportData.RunRow & RunPrecheckRow) | null;
    const blocked = runReportPrecheck(base, run);
    if (blocked) return blocked;
    if (!run) return { ...base, status: 'skipped', reason: '运行不存在', retryable: false };
    const generation = { input_hash: run.input_hash, finished_at: run.finished_at, status: run.status };
    const result = ensureReport(base, generation, () => taskReportData.runSnapshot(run, { root }), retryFlag, root);
    const current = one('SELECT delete_requested FROM runs WHERE id = ?', [runId] as never[], root) as { delete_requested?: number | boolean } | null;
    if (!current || current.delete_requested) {
      return { ...base, status: 'skipped', reason: '运行正在删除，不再交付报告', retryable: false };
    }
    return result;
  }, { root });
}

interface DeliveredFiles {
  folder: string | null;
  status: string;
  excel: string | null;
  markdown: string | null;
  bugs: string | null;
}

/** The delivered copies carry their own names: point the links of the delivered Markdown at the workbook beside them. */
function relinkDelivered(files: DeliveredFiles, sourceExcel: string | null): void {
  if (!files.excel || !sourceExcel) return;
  const from = `](${encodeURIComponent(basename(sourceExcel))})`;
  const to = `](${encodeURIComponent(basename(files.excel))})`;
  if (from === to) return;
  for (const file of [files.markdown, files.bugs]) {
    if (!file || !existsSync(file)) continue;
    const text = readFileSync(file, 'utf8');
    if (text.includes(from)) taskMarkdown.writeText(file, text.split(from).join(to));
  }
}

export async function forProject(
  projectId: string,
  {
    checklist = null,
    requirement = null,
    deliveryDir = null,
    verificationRunIds = [],
    includeCandidates = true,
    coverageReason = '',
    blocker = null,
    taskSessionId = null,
    root = workspace(),
  }: {
    checklist?: taskReportData.ProjectChecklist | null;
    requirement?: string | null;
    deliveryDir?: string | null;
    verificationRunIds?: string[];
    includeCandidates?: boolean;
    coverageReason?: string;
    blocker?: Record<string, unknown> | null;
    taskSessionId?: string | null;
    root?: string;
  } = {},
): Promise<ReportReceipt> {
  const snapshot = taskReportData.projectDeliverySnapshot(projectId, {
    checklist,
    includeCandidates,
    verificationRunIds,
    coverageReason,
    blocker,
    root,
  });
  const digest = executionInputs.contentHash(snapshot);
  const base: ReportReceipt = {
    ...baseReceipt('project', projectId, `project_${digest}`, projectId),
    canonical_task_id: snapshot.task_id,
    ...(taskSessionId ? { task_session_id: String(taskSessionId).trim() } : (snapshot.session_id ? { task_session_id: snapshot.session_id } : {})),
    ...(requirement ? { requirement: String(requirement).trim() } : {}),
  };
  const receipt = ensureReport(base, digest, () => snapshot, false, root);
  if (receipt.status === 'ready') {
    try {
      knowledgeSync.syncReportDeviationsKnowledge(projectId, snapshot, { root });
    } catch {
      // Passive KB sync must never fail report delivery.
    }
    const excelFile = receipt.excel ? dataRefs.resolve(receipt.excel, root) : null;
    const mdFile = receipt.markdown ? dataRefs.resolve(receipt.markdown, root) : null;
    const bugsFile = receipt.bugs ? dataRefs.resolve(receipt.bugs, root) : null;
    const delivery = await deliverables.reportReceipt(projectId, receipt.report_id, {
      workbookPath: (excelFile ?? undefined) as unknown as undefined,
      briefPath: (mdFile ?? undefined) as unknown as undefined,
      bugsPath: (bugsFile ?? undefined) as unknown as undefined,
      requirement: requirement || snapshot.project?.name || projectId,
      force: true,
      root,
      deliveryDir: (deliveryDir ?? undefined) as unknown as undefined,
    }) as {
      directory?: string;
      status?: string;
      artifacts?: {
        workbook?: { destination?: string };
        brief?: { destination?: string };
        bugs?: { destination?: string };
      };
    } | null;
    const deliveredArtifacts = delivery?.artifacts || {};
    const deliveredFiles: DeliveredFiles = {
      folder: delivery?.directory || null,
      status: delivery?.status || 'unknown',
      excel: deliveredArtifacts.workbook?.destination || null,
      markdown: deliveredArtifacts.brief?.destination || null,
      bugs: deliveredArtifacts.bugs?.destination || null,
    };
    try { relinkDelivered(deliveredFiles, excelFile); } catch { /* the files are delivered; a stale link must not fail the report */ }
    const updated: ReportReceipt = { ...receipt, delivery: deliveredFiles as unknown as Record<string, unknown> };
    try {
      executionInputs.writeJson(join(_folder(receipt.report_id, root), 'receipt.json'), updated);
    } catch { /* Non-fatal if receipt refresh fails after delivery copy. */ }
    return updated;
  }
  return receipt;
}

export function forRecording(
  projectId: string,
  recording: taskReportData.RecordingInfo,
  cases: taskReportData.CaseDefinition[],
  { root = workspace() }: { root?: string } = {},
): ReportReceipt {
  const identity = taskReportData.recordingIdentity(projectId, recording, cases);
  const base = baseReceipt('recording', identity, `recording_${identity}`, projectId);
  const capture = (): ReportSnapshotWithCycle => {
    const recFields: Record<string, unknown> = {};
    for (const k of ['started_at', 'session_id', 'rand', 'start_url', 'workflow_binding', 'operations']) {
      recFields[k] = recording[k] ?? null;
    }
    executionInputs.writeJson(join(_folder(base.report_id, root), 'request.json'), {
      project_id: projectId,
      recording: recFields,
      cases,
    });
    return taskReportData.recordingSnapshot(projectId, recording, cases, { root });
  };
  return ensureReport(base, identity, capture, false, root);
}

export function retry(reportId: string, { root = workspace() }: { root?: string } = {}): ReportReceipt {
  const saved = _saved(reportId, root) || interruptedDesign(reportId, root);
  if (!saved) {
    if (reportId.startsWith('run_')) return forRun(reportId.slice(4), { retry: true, root });
    throw new Error('找不到报告重试快照，无法用其他任务的数据补写');
  }
  if (saved.kind === 'run') return forRun(saved.task_id, { retry: true, root });
  if (saved.kind === 'design') {
    const base = baseReceipt('design', saved.task_id, reportId, saved.project_id ?? null);
    for (const key of ['delivery_excel', 'delivery_head', 'initial_excel', 'requirement']) {
      if (key in saved) base[key] = saved[key];
    }
    return ensureReport(base, saved.generation, () => loadFrozenSnapshot(base, saved, root), true, root);
  }
  if (saved.kind === 'workflow') {
    if (!isFile(join(_folder(reportId, root), 'snapshot.json'))) {
      throw new Error('缺少该工作流报告的原始快照');
    }
    const base = baseReceipt(saved.kind, saved.task_id, reportId, saved.project_id ?? null);
    return ensureReport(base, saved.generation, () => loadFrozenSnapshot(base, saved, root), true, root);
  }
  const snapshotFile = join(_folder(reportId, root), 'snapshot.json');
  const base = baseReceipt(saved.kind, saved.task_id, reportId, saved.project_id ?? null);
  const capture = (): ReportSnapshotWithCycle => {
    if (isFile(snapshotFile)) return readJsonStrict(snapshotFile) as ReportSnapshotWithCycle;
    const requestFile = join(_folder(reportId, root), 'request.json');
    if (!isFile(requestFile)) {
      throw new Error('录制报告快照缺失，不能读取当前用例冒充当时定义');
    }
    const request = readJsonStrict(requestFile) as {
      project_id: string;
      recording: taskReportData.RecordingInfo;
      cases: taskReportData.CaseDefinition[];
    };
    return taskReportData.recordingSnapshot(request.project_id, request.recording, request.cases, { root });
  };
  return ensureReport(base, saved.generation, capture, true, root);
}

export function download(
  reportId: string,
  format: 'excel' | 'markdown' | 'bugs' = 'excel',
  { root = workspace() }: { root?: string } = {},
): string | undefined {
  if (!['excel', 'markdown', 'bugs'].includes(format)) {
    throw new Error('报告格式需要是 excel、markdown 或 bugs');
  }
  const receipt = get(reportId, { root });
  if (receipt.status !== 'ready') {
    throw new Error(receipt.error || '测试报告尚未生成，请先重试');
  }
  return receipt[format];
}

export const for_run = forRun;
export const for_recording = forRecording;
