// Durable, retryable Excel, summary and issue-list delivery for completed test tasks.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as dataRefs from './data-refs.mjs';
import { FINISHED, now, one } from './database.mjs';
import { executionGuard } from './deletion.mjs';
import * as deliverables from './deliverables.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { canonicalPath, isFile, isRecord } from './files.mjs';
import { withNamedLock, withProjectLock } from './locking.mjs';
import { workspace } from './paths.mjs';
import * as reportLocations from './report-locations.mjs';
import * as reporting from './reporting.mjs';
import * as runtimeIdentity from './runtime-identity.mjs';
import * as runtimeLog from './runtime-log.mjs';
import * as taskBugs from './task-bugs.mjs';
import * as taskMarkdown from './task-markdown.mjs';
import * as taskReportData from './task-report-data.mjs';
import * as taskState from './task-state.mjs';
import { loadWorkbook } from './xlsx.mjs';

export class DeliveryConflictError extends Error {
  constructor() {
    super('交付位置的 Excel 已被编辑或无法确认来源，已保留现有文件。可使用本次报告原件，或移开现有文件后按原报告标识重试。');
    this.name = 'DeliveryConflictError';
  }
}

export function _folder(reportId, root = workspace()) {
  return reportLocations.folder(reportId, root);
}

function defaultProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function baseReceipt(kind, taskId, reportId, projectId = null) {
  return {
    report_id: reportId,
    kind,
    task_id: taskId,
    retry_url: `/api/task-reports/${encodeURIComponent(reportId)}/retry`,
    ...(projectId ? { project_id: projectId } : {}),
  };
}

export function workflowReportId(workflowId, cycleId, { connection = null, generation = null, root = workspace() } = {}) {
  let gen = generation;
  if (gen === null && connection === null) {
    const row = one('SELECT generation FROM workflow_report_heads WHERE workflow_id=? AND cycle_id=?', [workflowId, cycleId], root);
    gen = row ? row.generation : 0;
  } else if (gen === null) {
    gen = 0;
    if (connection.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_report_heads'").get()) {
      const saved = connection.prepare('SELECT generation FROM workflow_report_heads WHERE workflow_id=? AND cycle_id=?').get(workflowId, cycleId);
      if (saved) gen = saved.generation;
    }
  }
  if (!Number.isInteger(gen) || gen < 0) throw new Error('工作流报告代次必须为非负整数');
  return `workflow_${executionInputs.contentHash(gen === 0 ? [workflowId, cycleId] : [workflowId, cycleId, gen])}`;
}

function fileSha256(file) {
  return createHash('sha256').update(readFileSync(String(file))).digest('hex');
}

export function _saved(reportId, root = workspace()) {
  const file = join(_folder(reportId, root), 'receipt.json');
  return isFile(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

export function _design_head(file) {
  const selected = JSON.parse(readFileSync(String(file), 'utf8'));
  if (!isRecord(selected) || !/^design_[a-f0-9]{64}$/.test(String(selected.report_id ?? ''))) {
    throw new Error('设计表交付记录无效，现有文件已保留');
  }
  return selected;
}

function interruptedDesign(reportId, root = workspace()) {
  if (!reportId.startsWith('design_')) return null;
  const file = join(_folder(reportId, root), 'snapshot.json');
  if (!isFile(file)) return null;
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  const digest = reportId.slice(7);
  if (snapshot.kind !== 'design' || executionInputs.contentHash(snapshot) !== digest) return null;
  const { task_id: taskId, project_id: projectId } = snapshot;
  if (!/^plan-[0-9a-f]{32}$/.test(String(taskId ?? ''))) return null;

  const folders = [];
  const regFile = join(root, '.local', 'case-plans', 'registered.json');
  if (isFile(regFile)) {
    try {
      for (const row of JSON.parse(readFileSync(regFile, 'utf8'))) {
        if (row.project_id === projectId && row.folder) folders.push(dataRefs.resolvePlanPath(row.folder, root));
      }
    } catch { /* ignore */ }
  }
  for (const folder of [...new Set(folders)]) {
    const binding = join(folder, 'execution-tasks', taskId, 'bindings.json');
    if (!isFile(binding)) continue;
    try {
      const value = JSON.parse(readFileSync(binding, 'utf8'));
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
          delivery_excel: value.delivery_excel,
          ...(!recorded && !value.initial_report_id ? { initial_excel: value.initial_excel } : {}),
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

function isAvailable(receipt, artifact, root = workspace()) {
  const prefix = artifact === 'excel' ? '' : `${artifact}_`;
  try {
    const folder = canonicalPath(_folder(receipt.report_id, root));
    const file = dataRefs.resolve(receipt[artifact], root);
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

function publicReceipt(receipt, root = workspace()) {
  const hidden = new Set(['_retained_excel', '_retained_artifacts', '_pending_design_head']);
  const value = {};
  for (const [k, item] of Object.entries(receipt)) {
    if (!hidden.has(k)) value[k] = item;
  }
  for (const artifact of ['excel', 'markdown', 'bugs']) {
    if (value[artifact]) value[artifact] = dataRefs.resolve(value[artifact], root);
  }
  for (const artifact of ['delivery_excel', 'initial_excel']) {
    if (value[artifact]) value[artifact] = dataRefs.resolvePlanPath(value[artifact], root);
  }
  if (value.code === 'delivery_conflict') {
    const retained = receipt._retained_artifacts || receipt;
    const originals = {};
    for (const artifact of ['excel', 'markdown', 'bugs']) {
      if (isAvailable(retained, artifact, root)) {
        const prefix = artifact === 'excel' ? '' : `${artifact}_`;
        originals[artifact] = {
          path: dataRefs.resolve(retained[artifact], root),
          sha256: retained[`${prefix}sha256`],
          size: retained[`${prefix}size`],
        };
      }
    }
    if (Object.keys(originals).length === 3) value.report_artifacts = originals;
  }
  return value;
}

const ARTIFACT_FIELDS = new Set([
  'excel', 'download_url', 'sha256', 'size',
  'markdown', 'markdown_download_url', 'markdown_sha256', 'markdown_size',
  'bugs', 'bugs_download_url', 'bugs_sha256', 'bugs_size',
]);

function unavailableReceipt(receipt, message, details = {}, root = workspace()) {
  const out = {};
  for (const [k, v] of Object.entries(publicReceipt({ ...receipt, ...details }, root))) {
    if (!ARTIFACT_FIELDS.has(k)) out[k] = v;
  }
  return { ...out, status: 'failed', error: message, retryable: true };
}

function failureDetails(error) {
  const details = { stage: error?.report_stage || 'report' };
  if (error?.errno !== undefined && error?.errno !== null) details.errno = error.errno;
  if (error?.winerror !== undefined && error?.winerror !== null) details.winerror = error.winerror;
  if (error instanceof DeliveryConflictError) {
    details.code = 'delivery_conflict';
  } else if (details.winerror === 32 || details.winerror === 33 || error?.code === 'EBUSY') {
    details.code = 'file_in_use';
  } else if (error?.code === 'EACCES' || error?.code === 'EPERM') {
    details.code = 'permission_denied';
  }
  return details;
}

function checkDesignCopy(receipt, root = workspace()) {
  reporting.reportStage('design_initial', () => {
    if (receipt.initial_excel && fileSha256(dataRefs.resolvePlanPath(receipt.initial_excel, root)) !== receipt.sha256) {
      throw new DeliveryConflictError();
    }
  });
  if (!receipt.delivery_excel) return;
  reporting.reportStage('design_delivery', () => {
    const head = _design_head(dataRefs.resolvePlanPath(receipt.delivery_head, root));
    if (head.report_id === receipt.report_id && fileSha256(dataRefs.resolvePlanPath(receipt.delivery_excel, root)) !== receipt.sha256) {
      throw new DeliveryConflictError();
    }
  });
}

export function _validate(receipt, { processAlive = defaultProcessAlive, root = workspace() } = {}) {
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
    } catch (error) {
      return unavailableReceipt(receipt, `正式用例 Excel 或初始副本无法核验：${error.message}`, failureDetails(error), root);
    }
  }
  if (receipt.kind === 'workflow') {
    for (const runId of receipt.run_ids || []) {
      const run = one('SELECT delete_requested FROM runs WHERE id = ?', [runId], root);
      if (!run || run.delete_requested) {
        return unavailableReceipt(receipt, '关联运行的执行证据已删除，请重新生成报告以反映当前证据状态。', {}, root);
      }
    }
  }
  return publicReceipt(receipt, root);
}

export function get(reportId, { root = workspace() } = {}) {
  _folder(reportId, root);
  if (reportId.startsWith('run_')) {
    const run = one('SELECT delete_requested FROM runs WHERE id = ?', [reportId.slice(4)], root);
    if (!run || run.delete_requested) {
      throw new Error('运行已删除或正在删除，测试报告不再提供下载');
    }
  }
  const saved = _saved(reportId, root) || interruptedDesign(reportId, root);
  if (!saved) throw new Error('测试报告不存在；任务尚未生成报告或记录已删除');
  return _validate(saved, { root });
}

export function peek(reportId) {
  return taskState.report(reportId);
}

function persistFailure(base, error, generation, { save = true, root = workspace() } = {}) {
  const details = failureDetails(error);
  const hint = details.code === 'file_in_use' ? '（请先关闭正在打开的 功能测试用例.xlsx 后重试）' : '';
  const receipt = {
    ...base,
    status: 'failed',
    error: `测试报告生成失败：${error.message || error}${hint}`,
    retryable: true,
    ...details,
    generation,
    updated_at: now(),
    ...(error?.pending_design_head !== undefined ? { _pending_design_head: error.pending_design_head } : {}),
  };
  if (!save) return { ...publicReceipt(receipt, root), receipt_saved: false };
  try {
    executionInputs.writeJson(join(_folder(base.report_id, root), 'receipt.json'), receipt);
  } catch {
    receipt.receipt_saved = false;
  }
  return publicReceipt(receipt, root);
}

function retainedArtifacts(receipt, digest, root = workspace()) {
  if (!receipt || !digest) return null;
  const candidate = receipt._retained_artifacts || receipt._retained_excel || receipt;
  if (candidate.source_hash !== digest || !isAvailable(candidate, 'excel', root)) return null;
  const retained = {};
  for (const key of ['report_id', 'source_hash', 'excel', 'sha256', 'size', 'renderer', 'template_id', 'validation', 'cases', 'execution_rows']) {
    if (key in candidate) retained[key] = candidate[key];
  }
  for (const artifact of ['markdown', 'bugs']) {
    if (isAvailable(candidate, artifact, root)) {
      for (const k of [artifact, `${artifact}_sha256`, `${artifact}_size`]) retained[k] = candidate[k];
    }
  }
  return retained;
}

function loadFrozenSnapshot(base, saved, root = workspace()) {
  const file = join(_folder(base.report_id, root), 'snapshot.json');
  if (!isFile(file)) {
    if (saved.source_hash || saved.status === 'ready' || saved.snapshot_required) {
      throw new Error('历史报告冻结快照缺失，不能读取当前数据替代当时测试');
    }
    return null;
  }
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  if (snapshot.kind !== base.kind || snapshot.task_id !== base.task_id) {
    throw new Error('报告冻结快照不属于当前任务，不能混用其他任务的数据');
  }
  if (saved.source_hash && executionInputs.contentHash(snapshot) !== saved.source_hash) {
    throw new Error('报告冻结快照内容校验失败，不能改用当前数据补写历史');
  }
  if (
    base.kind === 'workflow'
    && workflowReportId(snapshot.task_id, snapshot.cycle_id, { generation: snapshot.report_generation ?? 0, root }) !== base.report_id
  ) {
    throw new Error('报告冻结快照不属于当前工作流周期');
  }
  return snapshot;
}

function readWorkbookVerify(file) {
  const book = loadWorkbook(String(file));
  try {
    if (!book.worksheets.length) throw new Error('Excel 缺少工作表，未交付文件');
    for (const sheet of book.worksheets) {
      sheet.iter_rows({ values_only: true }).next();
    }
  } finally {
    book.close();
  }
}

function renderMarkdownArtifact(snapshot, folder, digest, excelLink, artifact, existing, root = workspace()) {
  const mod = artifact === 'markdown' ? taskMarkdown : taskBugs;
  let file = join(folder, `${artifact === 'markdown' ? '测试简报-' : 'Bug清单-'}${digest.slice(0, 16)}.md`);
  const [expected, summary] = mod.render(snapshot, { excelLink });
  if (existing && isAvailable(existing, artifact, root)) {
    file = dataRefs.resolve(existing[artifact], root);
    readFileSync(file, 'utf8');
  } else {
    mod.writeTask(snapshot, file, { excelLink });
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

function digestIfPresent(file) {
  return isFile(file) ? fileSha256(file) : null;
}

function copyWorkbook(source, destination, digest, previous = null) {
  const needsCopy = () => {
    const current = digestIfPresent(destination);
    if (current === digest) return false;
    if (current !== null && current !== previous) throw new DeliveryConflictError();
    return true;
  };
  mkdirSync(dirname(destination), { recursive: true });
  if (!needsCopy()) return;
  const temporary = join(dirname(destination), `.plan-delivery-${randomUUID().replaceAll('-', '')}.xlsx`);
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

function restoreDesignArtifact(receipt, root = workspace()) {
  if (!receipt.excel || !receipt.sha256 || isAvailable(receipt, 'excel', root)) return;
  for (const key of ['initial_excel', 'delivery_excel']) {
    if (!receipt[key]) continue;
    const file = dataRefs.resolvePlanPath(receipt[key], root);
    if (isFile(file) && fileSha256(file) === receipt.sha256) {
      const canonical = dataRefs.resolve(receipt.excel, root);
      copyWorkbook(file, canonical, receipt.sha256, digestIfPresent(canonical));
      return;
    }
  }
}

function publishDesignCopy(receipt, file, root = workspace()) {
  const digest = receipt.sha256;
  if (receipt.initial_excel) {
    reporting.reportStage('design_initial', () => {
      copyWorkbook(file, dataRefs.resolvePlanPath(receipt.initial_excel, root), digest);
    });
  }
  if (!receipt.delivery_excel) return {};
  return reporting.reportStage('design_delivery', () => {
    const head = dataRefs.resolvePlanPath(receipt.delivery_head, root);
    const selected = _design_head(head);
    if (selected.report_id !== receipt.report_id) return { delivery_updated: false };
    copyWorkbook(file, dataRefs.resolvePlanPath(receipt.delivery_excel, root), digest, selected.delivered_sha256 ?? null);
    if (selected.delivered_sha256 !== digest) {
      executionInputs.writeJson(head, { ...selected, delivered_sha256: digest });
    }
    return { delivery_updated: true };
  });
}

function selectDesign(base, saved, capture, retry, root = workspace()) {
  if (retry) {
    if (!saved || !('_pending_design_head' in saved)) return false;
    reporting.reportStage('snapshot', () => loadFrozenSnapshot(base, saved, root));
  } else if (!saved) {
    reporting.reportStage('snapshot', () => {
      executionInputs.writeJson(join(_folder(base.report_id, root), 'snapshot.json'), capture());
    });
  }
  return reporting.reportStage('design_delivery', () => {
    const head = dataRefs.resolvePlanPath(base.delivery_head, root);
    const selected = existsSync(head) ? _design_head(head) : {};
    const previousHeadHash = executionInputs.contentHash(selected);
    if (retry && previousHeadHash !== saved._pending_design_head) return false;
    const updated = { ...selected, report_id: base.report_id };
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
        && dataRefs.resolvePlanPath(previous.delivery_excel, root) === dataRefs.resolvePlanPath(base.delivery_excel, root)
      ) {
        updated.delivered_sha256 = previous.sha256;
      }
    }
    if (JSON.stringify(selected) !== JSON.stringify(updated)) {
      try {
        executionInputs.writeJson(head, updated);
      } catch (error) {
        error.pending_design_head = previousHeadHash;
        throw error;
      }
    }
    return selected.report_id !== base.report_id;
  });
}

function storedMeta(artifact, file, root) {
  const prefix = artifact === 'excel' ? '' : `${artifact}_`;
  return {
    [artifact]: dataRefs.store(file, root),
    [`${prefix}sha256`]: fileSha256(file),
    [`${prefix}size`]: statSync(file).size,
  };
}

function renderReport(baseInput, snapshot, generation, existing = null, root = workspace()) {
  const base = {
    ...baseInput,
    render_owner_identity: runtimeIdentity.current(process.pid, root),
    render_started_at: now(),
    ...(baseInput.kind === 'workflow' ? { cycle_id: snapshot.cycle_id, report_generation: snapshot.report_generation ?? 0 } : {}),
  };
  const folder = _folder(base.report_id, root);
  const digest = executionInputs.contentHash(snapshot);
  const snapshotFile = join(folder, 'snapshot.json');
  reporting.reportStage('snapshot', () => {
    if (!isFile(snapshotFile) || executionInputs.contentHash(JSON.parse(readFileSync(snapshotFile, 'utf8'))) !== digest) {
      executionInputs.writeJson(snapshotFile, snapshot);
    }
  });
  const partial = {
    ...(existing || {}),
    ...base,
    status: 'generating',
    generation,
    source_hash: digest,
    snapshot_required: true,
  };
  const receiptPath = join(folder, 'receipt.json');
  executionInputs.writeJson(receiptPath, partial);
  let file = join(folder, `测试用例-${digest.slice(0, 16)}.xlsx`);
  let built;
  if (existing && existing.source_hash === digest && isAvailable(existing, 'excel', root)) {
    file = dataRefs.resolve(existing.excel, root);
    built = {};
    for (const k of ['renderer', 'template_id', 'validation', 'cases', 'execution_rows']) {
      if (k in existing) built[k] = existing[k];
    }
  } else {
    built = reporting.reportStage('workbook_write', () => reporting.writeTask(snapshot, file));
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
  const receipt = {
    ...base,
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
    ...built,
    ...brief,
    ...issueStats,
    validation: { ...(built.validation || {}), workbook_readable: true, markdown_readable: true, bugs_readable: true },
  };
  if (base.kind === 'design') {
    Object.assign(partial, bugsMeta);
    executionInputs.writeJson(receiptPath, partial);
    Object.assign(receipt, publishDesignCopy(receipt, file, root));
  }
  executionInputs.writeJson(receiptPath, receipt);
  return receipt;
}

function reuseReport(saved, retryFlag, selectedDesign, root = workspace()) {
  if (saved.kind === 'design' && saved.status === 'ready' && (retryFlag || selectedDesign)) {
    if (retryFlag) {
      reporting.reportStage('snapshot', () => loadFrozenSnapshot(saved, saved, root));
      restoreDesignArtifact(saved, root);
    }
    if (['excel', 'markdown', 'bugs'].every((artifact) => isAvailable(saved, artifact, root))) {
      try {
        const updated = publishDesignCopy(saved, dataRefs.resolve(saved.excel, root), root);
        return { ..._validate(saved, { root }), ...updated };
      } catch (error) {
        return unavailableReceipt(saved, `测试报告生成失败：${error.message}`, failureDetails(error), root);
      }
    }
  }
  if (!retryFlag && (saved.status !== 'ready' || (saved.markdown && saved.bugs))) {
    return _validate(saved, { root });
  }
  return null;
}

function failedExport(base, error, generation, root = workspace()) {
  const saved = _saved(base.report_id, root);
  if (saved?.status === 'ready' && ['design_initial', 'design_delivery'].includes(error?.report_stage)) {
    return unavailableReceipt(saved, `测试报告生成失败：${error.message}`, failureDetails(error), root);
  }
  const retained = retainedArtifacts(saved, base.source_hash, root);
  return persistFailure(retained ? { ...base, _retained_artifacts: retained } : base, error, generation, { root });
}

function logReportResult(base, started, result, exc = null) {
  const status = result.status || 'failed';
  runtimeLog.emit(status === 'ready' ? 'info' : 'warn', 'report', status === 'ready' ? 'report.build' : 'report.failed', {
    exc,
    project_id: base.project_id,
    run_id: base.kind === 'run' ? base.task_id : null,
    ms: runtimeLog.elapsedMs(started),
    status,
    err: result.error || result.reason,
    meta: { report_id: base.report_id, kind: base.kind },
  });
  return result;
}

function ensureReport(base, generation, capture, retryFlag, root = workspace()) {
  const started = performance.now();
  try {
    const runWithProjectLock = (fn) => (
      base.project_id && base.kind !== 'workflow' ? withProjectLock(base.project_id, fn, root) : fn()
    );
    return runWithProjectLock(() => withNamedLock('test-report', base.report_id, () => {
      if (base.project_id && base.kind !== 'workflow') {
        reportLocations.bind(base.report_id, base.project_id, root);
      }
      let failureBase = base;
      try {
        const saved = _saved(base.report_id, root);
        let selectedDesign = false;
        if (base.kind === 'design') {
          failureBase = {
            ...base,
            source_hash: generation,
            ...(saved && '_pending_design_head' in saved ? { _pending_design_head: saved._pending_design_head } : {}),
          };
          selectedDesign = selectDesign(base, saved, capture, retryFlag, root);
        }
        if (saved?.status === 'failed' && !retryFlag) return _validate(saved, { root });
        const sameGeneration = saved && executionInputs.contentHash(saved.generation) === executionInputs.contentHash(generation);
        if (sameGeneration) {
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
        const snapshot = (sameGeneration ? loadFrozenSnapshot(base, saved, root) : null) ?? capture();
        failureBase = { ...base, source_hash: executionInputs.contentHash(snapshot) };
        const retained = sameGeneration ? retainedArtifacts(saved, failureBase.source_hash, root) : null;
        if (retained) failureBase._retained_artifacts = retained;
        return logReportResult(base, started, _validate(renderReport(base, snapshot, generation, retained, root), { root }));
      } catch (error) {
        return logReportResult(base, started, failedExport(failureBase, error, generation, root), error);
      }
    }, root));
  } catch (error) {
    return logReportResult(base, started, persistFailure(base, error, generation, { save: false, root }), error);
  }
}

export function forDesign(snapshot, destination, head, { initial = null, requirement = null, root = workspace() } = {}) {
  const digest = executionInputs.contentHash(snapshot);
  const reqName = requirement || snapshot.metadata?.requirement;
  const base = {
    ...baseReceipt('design', snapshot.task_id, `design_${digest}`, snapshot.project_id),
    delivery_excel: dataRefs.storePlanReference(destination, root),
    delivery_head: dataRefs.storePlanReference(head, root),
    ...(reqName ? { requirement: reqName } : {}),
    ...(initial !== null ? { initial_excel: dataRefs.storePlanReference(initial, root) } : {}),
  };
  return ensureReport(base, digest, () => snapshot, false, root);
}

function runReportPrecheck(base, row) {
  if (!row || row.delete_requested) {
    return { ...base, status: 'skipped', reason: '运行已删除或正在删除，不再生成报告', retryable: false };
  }
  if (!FINISHED.includes(row.status)) {
    return { ...base, status: 'pending', reason: '运行尚未结束，完成后生成 Excel、简报和 Bug 清单', retryable: false };
  }
  return null;
}

export function forRun(runId, { retry: retryFlag = false, root = workspace() } = {}) {
  let base = baseReceipt('run', runId, `run_${runId}`);
  _folder(base.report_id, root);
  const initial = one('SELECT status, delete_requested, project_id FROM runs WHERE id = ?', [runId], root);
  const early = runReportPrecheck(base, initial);
  if (early) return early;
  base = baseReceipt('run', runId, `run_${runId}`, initial.project_id);
  return executionGuard(runId, () => {
    const run = one('SELECT * FROM runs WHERE id = ?', [runId], root);
    const blocked = runReportPrecheck(base, run);
    if (blocked) return blocked;
    const generation = { input_hash: run.input_hash, finished_at: run.finished_at, status: run.status };
    const result = ensureReport(base, generation, () => taskReportData.runSnapshot(run, { root }), retryFlag, root);
    const current = one('SELECT delete_requested FROM runs WHERE id = ?', [runId], root);
    if (!current || current.delete_requested) {
      return { ...base, status: 'skipped', reason: '运行正在删除，不再交付报告', retryable: false };
    }
    return result;
  }, { root });
}

/** The delivered copies carry their own names: point the links of the delivered Markdown at the workbook beside them. */
function relinkDelivered(files, sourceExcel) {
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

export async function forProject(projectId, {
  checklist = null,
  requirement = null,
  deliveryDir = null,
  verificationRunIds = [],
  includeCandidates = true,
  coverageReason = '',
  blocker = null,
  root = workspace(),
} = {}) {
  const snapshot = taskReportData.projectDeliverySnapshot(projectId, {
    checklist,
    includeCandidates,
    verificationRunIds,
    coverageReason,
    blocker,
    root,
  });
  const digest = executionInputs.contentHash(snapshot);
  const base = {
    ...baseReceipt('project', projectId, `project_${digest}`, projectId),
    ...(requirement ? { requirement: String(requirement).trim() } : {}),
  };
  const receipt = ensureReport(base, digest, () => snapshot, false, root);
  if (receipt.status === 'ready') {
    const excelFile = receipt.excel ? dataRefs.resolve(receipt.excel, root) : null;
    const mdFile = receipt.markdown ? dataRefs.resolve(receipt.markdown, root) : null;
    const bugsFile = receipt.bugs ? dataRefs.resolve(receipt.bugs, root) : null;
    const delivery = await deliverables.reportReceipt(projectId, receipt.report_id, {
      workbookPath: excelFile,
      briefPath: mdFile,
      bugsPath: bugsFile,
      requirement: requirement || snapshot.project?.name || projectId,
      force: true,
      root,
      deliveryDir,
    });
    const deliveredArtifacts = delivery?.artifacts || {};
    const deliveredFiles = {
      folder: delivery?.directory || null,
      status: delivery?.status || 'unknown',
      excel: deliveredArtifacts.workbook?.destination || null,
      markdown: deliveredArtifacts.brief?.destination || null,
      bugs: deliveredArtifacts.bugs?.destination || null,
    };
    try { relinkDelivered(deliveredFiles, excelFile); } catch { /* the files are delivered; a stale link must not fail the report */ }
    const updated = { ...receipt, delivery: deliveredFiles };
    try {
      executionInputs.writeJson(join(_folder(receipt.report_id, root), 'receipt.json'), updated);
    } catch { /* Non-fatal if receipt refresh fails after delivery copy. */ }
    return updated;
  }
  return receipt;
}

export function forRecording(projectId, recording, cases, { root = workspace() } = {}) {
  const identity = taskReportData.recordingIdentity(projectId, recording, cases);
  const base = baseReceipt('recording', identity, `recording_${identity}`, projectId);
  const capture = () => {
    const recFields = {};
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

export function retry(reportId, { root = workspace() } = {}) {
  const saved = _saved(reportId, root) || interruptedDesign(reportId, root);
  if (!saved) {
    if (reportId.startsWith('run_')) return forRun(reportId.slice(4), { retry: true, root });
    throw new Error('找不到报告重试快照，无法用其他任务的数据补写');
  }
  if (saved.kind === 'run') return forRun(saved.task_id, { retry: true, root });
  if (saved.kind === 'design') {
    const base = baseReceipt('design', saved.task_id, reportId, saved.project_id);
    for (const key of ['delivery_excel', 'delivery_head', 'initial_excel', 'requirement']) {
      if (key in saved) base[key] = saved[key];
    }
    return ensureReport(base, saved.generation, () => loadFrozenSnapshot(base, saved, root), true, root);
  }
  if (saved.kind === 'workflow') {
    if (!isFile(join(_folder(reportId, root), 'snapshot.json'))) {
      throw new Error('缺少该工作流报告的原始快照');
    }
    const base = baseReceipt(saved.kind, saved.task_id, reportId, saved.project_id);
    return ensureReport(base, saved.generation, () => loadFrozenSnapshot(base, saved, root), true, root);
  }
  const snapshotFile = join(_folder(reportId, root), 'snapshot.json');
  const base = baseReceipt(saved.kind, saved.task_id, reportId, saved.project_id);
  const capture = () => {
    if (isFile(snapshotFile)) return JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const requestFile = join(_folder(reportId, root), 'request.json');
    if (!isFile(requestFile)) {
      throw new Error('录制报告快照缺失，不能读取当前用例冒充当时定义');
    }
    const request = JSON.parse(readFileSync(requestFile, 'utf8'));
    return taskReportData.recordingSnapshot(request.project_id, request.recording, request.cases, { root });
  };
  return ensureReport(base, saved.generation, capture, true, root);
}

export function download(reportId, format = 'excel', { root = workspace() } = {}) {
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
