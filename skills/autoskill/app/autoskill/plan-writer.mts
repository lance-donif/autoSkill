// Plan reading, writing, incremental append, and initial/updated delivery orchestration.
import { textOrEmpty } from './core/text.mts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import * as commandInput from './command-input.mts';
import * as coverage from './coverage.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId, isDirectory, isFile, readJsonStrict, sha256File } from './files.mts';
import * as observedTestIds from './observed-testids.mts';
import { workspace } from './paths.mts';
import {
  buildDagAndReportTrack,
  evaluateSavedCoverage,
  executionGate,
  readSavedPlanTracks,
  saveCoverageMetadata,
  type NormalizedDesignLike,
} from './plan-coverage.mts';
import * as planExecution from './plan-execution.mts';
import {
  COLUMNS,
  FILL,
  FUNCTIONAL_FIELDS,
  SKILL_TEMPLATE,
  STATUS_VALUES,
  _source_hash,
  asRecord,
  buildDesignRows,
  collectInputRoutes,
  compactCoverageForResponse,
  deliveryNextMessage,
  documentHash,
  errorMessage,
  filterObservedForRoutes,
  isPlainRecord,
  isSameTaskSession,
  mergeCasesList,
  mergeFeaturesList,
  mergeOutOfScopeList,
  normalizePriority,
  normalizeRoutePath,
  resolveRowModule,
  type CoverageReportLike,
  type DesignFreezeRecord,
  type JsonRecord,
  type ObservedControlsLike,
  type PlanRow,
  type PlanShowOptions,
  type PlanWriteInternalOptions,
  type PlanWriteOptions,
  type WorkbookLike,
} from './plan-schema.mts';
import {
  _current_cases,
  _file,
  _folder,
  _managed_project,
  _open,
  _rows,
  _save,
  _sheet_lock,
  createPatternFill,
  diffUpdates,
  missingSheetError,
  persistDesignFreeze,
  readDesignFreeze,
  readPreviousRows,
  rememberProjectPlanFolder,
  resetExploratoryDrafts,
  resolveProjectPlanFolder,
  resolveSessionPlanFolder,
  sourceRowsFor,
  summarizeSheet,
  useFolder,
} from './plan-sheet.mts';
import * as projects from './projects.mts';
import * as runtimeLog from './runtime-log.mts';
import { sessionId, withSession } from './task-context.mts';
import { Alignment, Font, Workbook } from './xlsx.mts';

interface ProjectInfoLike {
  name?: string;
  base_url?: string;
  start_url?: string;
}

interface ExistingStructuredDesign {
  savedCov: JsonRecord;
  features: unknown[];
  cases: JsonRecord[];
  out_of_scope: unknown[];
  visited_routes: unknown[];
}

function createFont(opts: JsonRecord): unknown {
  const FontCtor = Font as unknown as new (options: JsonRecord) => unknown;
  return new FontCtor(opts);
}

function createAlignment(opts: JsonRecord): unknown {
  const AlignmentCtor = Alignment as unknown as new (options: JsonRecord) => unknown;
  return new AlignmentCtor(opts);
}

function createWorkbook(): WorkbookLike {
  const WorkbookCtor = Workbook as unknown as new () => WorkbookLike;
  return new WorkbookCtor();
}

function parseDesignInput(file: unknown): unknown {
  if (isPlainRecord(file) || Array.isArray(file)) return file;
  try {
    return JSON.parse(String(commandInput.readTextAuto(String(file))));
  } catch (error) {
    throw new Error(`读不了用例文件 ${String(file)}：${errorMessage(error)}`);
  }
}

function checkDuplicate(
  projectId: string,
  items: PlanRow[],
  sourceDocHash: string | null,
  requirement: string | null = null,
  root: string = workspace(),
): JsonRecord | null {
  const existingDeliveryFn = planExecution.existingDelivery as unknown as (
    projectId: string,
    items: PlanRow[],
    sourceDocHash: string | null,
    opts: { requirement: string | null; root: string },
  ) => unknown;
  if (existingDeliveryFn(projectId, items, sourceDocHash, { requirement, root }) === null) {
    return null;
  }
  const view = asRecord(planExecution.describe({ root }));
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

function createInitialDelivery(
  projectId: string,
  info: ProjectInfoLike,
  items: PlanRow[],
  folder: string,
  sourceDocHash: string | null,
  requirement: string | null,
  root: string = workspace(),
  freeze: DesignFreezeRecord | null = null,
): JsonRecord {
  const identity = String(executionInputs.contentHash(items));
  const destination = join(folder, 'exports', `functional-design-${identity.slice(0, 16)}-${String(hexId('', 8))}.xlsx`);
  const initializeFn = planExecution.initialize as unknown as (
    projectId: string,
    info: ProjectInfoLike,
    items: PlanRow[],
    destination: string,
    opts: JsonRecord,
  ) => unknown;
  return asRecord(initializeFn(projectId, info, items, destination, {
    sourceDocHash,
    requirement,
    ...(freeze ? { designVersion: freeze.design_version, designHash: freeze.design_hash } : {}),
    root,
  }));
}

function buildExecutionDefinition(item: PlanRow, number: number): JsonRecord {
  const identity = item.id || `TC-${String(number).padStart(3, '0')}`;
  const docFields = [
    'description', 'preconditions', 'steps', 'expected', 'source',
    'business_path', 'prefix', 'author', 'remarks', 'needs_reverify', 'reverify_reason',
  ] as const;
  const document: JsonRecord = {};
  for (const key of docFields) {
    if (item[key]) document[key] = structuredClone(item[key]);
  }
  if (!document.description) document.description = item.title;
  const priority = normalizePriority(item.priority);
  document.priority = priority;
  const out: JsonRecord = {};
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

function updateExistingDelivery(
  existingExec: JsonRecord,
  projectId: string,
  info: ProjectInfoLike,
  items: PlanRow[],
  sourceDocHash: string | null,
  requirement: string | null,
  root: string = workspace(),
  freeze: DesignFreezeRecord | null = null,
): JsonRecord {
  const sheetData = readSheet(false, root);
  const currentCases = Array.isArray(sheetData.cases) ? (sheetData.cases as PlanRow[]) : [];
  const current: Record<string, PlanRow> = Object.fromEntries(currentCases.map((r) => [r.id, r]));
  const existingRows = Array.isArray(existingExec.rows) ? existingExec.rows : [];
  const oldRowById = new Map<string, JsonRecord>();
  for (const saved of existingRows) {
    if (!isPlainRecord(saved)) continue;
    const def = isPlainRecord(saved.definition) ? saved.definition : {};
    const src = isPlainRecord(saved.source_row) ? saved.source_row : {};
    const id = String(def.id || src.id || '');
    if (id) oldRowById.set(id, saved);
  }
  const cleanReq = typeof requirement === 'string' && requirement.trim()
    ? requirement.trim()
    : (typeof existingExec.requirement === 'string' ? existingExec.requirement : '');
  const designHashFn = planExecution._design_hash as unknown as (row: PlanRow | undefined) => string;
  const nextRows = items.map((item, idx) => {
    const id = item.id || `TC-${String(idx + 1).padStart(3, '0')}`;
    const row = current[id];
    const rowHash = _source_hash(row);
    const designHash = designHashFn(row);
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
  const nextValue: JsonRecord = {
    ...existingExec,
    project_id: projectId,
    session: String(sessionId() || existingExec.session || ''),
    requirement: cleanReq,
    content_hash: executionInputs.contentHash(items),
    ...(freeze ? { design_version: freeze.design_version, design_hash: freeze.design_hash } : {}),
    source_doc_hash: sourceDocHash ?? existingExec.source_doc_hash ?? null,
    project: { id: projectId, name: info.name, base_url: info.base_url },
    bindings: Array.isArray(existingExec.bindings) ? [...existingExec.bindings] : [],
    manual_marks: isPlainRecord(existingExec.manual_marks) ? { ...existingExec.manual_marks } : {},
    rows: nextRows,
  };
  planExecution.compactBindings(nextValue);
  executionInputs.writeJson(planExecution._file(root), nextValue);
  const saveFn = planExecution._save as unknown as (value: JsonRecord, opts: { root: string }) => unknown;
  const registerFn = planExecution.register as unknown as (value: JsonRecord, opts: { root: string }) => unknown;
  saveFn(nextValue, { root });
  registerFn(nextValue, { root });
  const publishFn = planExecution.publish as unknown as (value: JsonRecord, opts: { root: string }) => unknown;
  return asRecord(publishFn(nextValue, { root }));
}

export function readSheet(recording: boolean, root: string = workspace()): JsonRecord {
  const folder = _folder(root);
  const [book, sheet, columns] = _open(root);
  try {
    const meta = book.has('信息') ? book.getSheet('信息') : null;
    const project = meta ? textOrEmpty(meta.cell(1, 2).value) : '';
    const sheetRequirement = meta && meta.max_row >= 4 && textOrEmpty(meta.cell(4, 1).value) === '需求'
      ? textOrEmpty(meta.cell(4, 2).value).trim() || null
      : null;
    const rows = _rows(sheet, columns).map(([, row]) => row);
    const metadataFile = join(folder, 'design.json');
    const metadataRaw: unknown = isFile(metadataFile) ? readJsonStrict(metadataFile) : null;
    const metadata = isPlainRecord(metadataRaw) ? metadataRaw : null;
    const extraRows = metadata && isPlainRecord(metadata.rows) ? metadata.rows : {};
    for (const row of rows) {
      const extra = isPlainRecord(extraRows[row.id]) ? extraRows[row.id] : {};
      for (const key of FUNCTIONAL_FIELDS) {
        if (isPlainRecord(extra) && key in extra) row[key] = extra[key];
      }
    }
    const sources = sourceRowsFor(rows, root);
    const online = Boolean(metadata && project && !isFile(join(folder, 'functional-design.json')));
    const projectName = online ? asRecord(projects.meta(project, root)).name : null;
    for (const row of rows) {
      const srcRow = sources[row.id];
      if (srcRow !== undefined) Object.assign(row, srcRow);
      if (projectName && !row.business_path) {
        row.business_path = [projectName, row.module || '未分组'];
      }
    }
    const execSources = asRecord(planExecution.executionSources(rows, { root }));
    for (const row of rows) {
      if (row.id in execSources) row.execution_source = execSources[row.id];
    }
    const freezeMeta = readDesignFreeze(folder);
    const draft: JsonRecord = recording && metadata && 'version' in metadata ? { design_version: metadata.version } : {};
    if (freezeMeta) {
      if (!('design_version' in draft) && freezeMeta.design_version != null) draft.design_version = freezeMeta.design_version;
      if (freezeMeta.design_hash) draft.design_hash = freezeMeta.design_hash;
    }
    if (recording && online && !isFile(planExecution._file(root))) {
      const revFile = join(folder, _file(root).split(/[\\/]/).pop() ?? '');
      const revision = executionInputs.contentHash({ workbook: isFile(revFile) ? sha256File(revFile) : null, metadata });
      const ref = planExecution._reference(_file(root), root);
      draft.draft_task_id = `plan-${String(executionInputs.contentHash({ file: ref, revision })).slice(0, 32)}`;
    }
    const summary = summarizeSheet(sheet, columns);
    const covReport = evaluateSavedCoverage(folder, project || null, rows, root);
    const gate = executionGate(project || null, rows, root, { coverage: covReport });
    const tracks = readSavedPlanTracks(folder, project || null, sheetRequirement, root);
    let visitedRoutes: string[] = [];
    const covFile = join(folder, 'coverage.json');
    if (isFile(covFile)) {
      try {
        const parsedCov: unknown = readJsonStrict(covFile);
        if (isPlainRecord(parsedCov) && Array.isArray(parsedCov.visited_routes)) {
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
      ...(covReport ? { coverage: compactCoverageForResponse(covReport) } : {}),
      ...(covReport?.warnings?.length ? { coverage_warnings: covReport.warnings } : {}),
      ...tracks,
      ...(visitedRoutes.length ? { visited_routes: visitedRoutes } : {}),
      ...draft,
      ...asRecord(planExecution.describe({ root })),
    };
  } finally {
    book.close();
  }
}

export function show({ recording = false, projectId = null, taskId = null, folder = null, root = workspace() }: PlanShowOptions = {}): JsonRecord {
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

function writeInternal(projectId: string, file: unknown, {
  delivery = true,
  sourceDoc = null,
  prdPath = null,
  requirement = null,
  strictStructure = false,
  preserveBindings = false,
  isAppend = false,
  visitedRoutes = null,
  root = workspace(),
}: PlanWriteInternalOptions = {}): JsonRecord {
  const effectiveSourceDoc = sourceDoc || prdPath || null;
  const started = performance.now();
  const folder = _folder(root);
  const managed = _managed_project(folder, root);
  if (managed !== null && managed !== projectId) {
    throw new Error('项目内设计表不能写入其他项目的用例');
  }
  const infoRaw: unknown = projects.get(projectId, { root });
  const info: ProjectInfoLike = isPlainRecord(infoRaw) ? (infoRaw as ProjectInfoLike) : {};
  const rawInput = parseDesignInput(file);
  const rawRec = isPlainRecord(rawInput) ? rawInput : {};
  const effectiveVisitedRoutes = collectInputRoutes(rawInput, { visitedRoutes });
  const normalizedDesignRaw: unknown = coverage.normalizeDesign(rawInput, { strictStructure });
  const normalizedDesign = asRecord(normalizedDesignRaw) as unknown as NormalizedDesignLike;
  let items: PlanRow[] = buildDesignRows(normalizedDesign.cases).map((row) => ({ ...row, priority: normalizePriority(row.priority) }));
  const rawObserved: unknown = observedTestIds.loadObservedControls(projectId, { root });
  const normalizedOutOfScope = Array.isArray(normalizedDesign.out_of_scope) ? normalizedDesign.out_of_scope : [];
  const evaluateCoverageFn = coverage.evaluate as unknown as (
    designInput: JsonRecord,
    opts: { observed: ObservedControlsLike; outOfScope: unknown[] },
  ) => unknown;
  const coverageReport = asRecord(evaluateCoverageFn(
    { ...normalizedDesign, out_of_scope: [] },
    {
      observed: filterObservedForRoutes(rawObserved as ObservedControlsLike, effectiveVisitedRoutes),
      outOfScope: normalizedOutOfScope,
    },
  )) as CoverageReportLike;
  const designGate: unknown = coverageReport.gates?.design;
  const designGatePassed = isPlainRecord(designGate) && typeof designGate.passed === 'boolean'
    ? designGate.passed
    : Boolean(coverageReport.passed);
  if (strictStructure && !normalizedDesign.legacy && !designGatePassed) {
    const rawBlockers = coverageReport.gates?.design?.blockers;
    const designBlockers = Array.isArray(rawBlockers)
      ? rawBlockers
        .map((b) => {
          if (typeof b === 'string') return b;
          const rec = isPlainRecord(b) ? b : {};
          return String(rec.message || rec.code || '');
        })
        .filter(Boolean)
      : [];
    const lines = ['设计覆盖不完整，已拒绝写入：', ...(Array.isArray(coverageReport.warnings) ? coverageReport.warnings : [])];
    for (const blocker of designBlockers) {
      if (!lines.includes(blocker)) lines.push(blocker);
    }
    if (Array.isArray(coverageReport.uncovered_scenarios) && coverageReport.uncovered_scenarios.length) {
      lines.push(`缺口：${coverageReport.uncovered_scenarios.join('、')}`);
    }
    lines.push(
      '请补齐场景与用例（输入拆正常/无效/边界，开关拆开/关，操作拆成功/失败），'
      + '确实不测的写入 out_of_scope:[{target,reason}] 后重新 plan write。登录前置不可写入 out_of_scope 豁免。',
    );
    throw new Error(lines.join('\n'));
  }
  const existingExecRaw: unknown = delivery ? planExecution._read({ root }) : null;
  const existingExec = isPlainRecord(existingExecRaw) ? existingExecRaw : null;
  const cleanRequirement = typeof requirement === 'string' && requirement.trim() ? requirement.trim() : null;
  const sameSessionAndProject = Boolean(
    existingExec
    && existingExec.project_id === projectId
    && isSameTaskSession(existingExec, String(sessionId() || ''))
    && (!cleanRequirement || !existingExec.requirement || existingExec.requirement === cleanRequirement),
  );
  const shouldPreserveExecution = Boolean(
    delivery
    && sameSessionAndProject
    && existingExec
    && (
      preserveBindings
      || (Array.isArray(existingExec.bindings) && existingExec.bindings.length > 0)
      || (isPlainRecord(existingExec.manual_marks) && Object.keys(existingExec.manual_marks).length > 0)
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
      capabilities: rawRec.capabilities,
      dag_nodes: rawRec.dag_nodes,
      degradation_notes: rawRec.degradation_notes,
      prd_path: effectiveSourceDoc,
      dag_plan: dagPlan,
      report_track: reportTrack,
      visited_routes: effectiveVisitedRoutes,
      ...(typeof rawRec.coverage_mode === 'string' ? { coverage_mode: rawRec.coverage_mode } : {}),
    });
    rememberProjectPlanFolder(projectId, folder, root, { visitedRoutes: effectiveVisitedRoutes });
    if (!isAppend) resetExploratoryDrafts(projectId, info, root);
    duplicate.coverage = compactCoverageForResponse(coverageReport);
    duplicate.dag_plan = dagPlan;
    duplicate.report_track = reportTrack;
    if (effectiveVisitedRoutes.length) duplicate.visited_routes = effectiveVisitedRoutes;
    if (Array.isArray(coverageReport.warnings) && coverageReport.warnings.length) {
      duplicate.coverage_warnings = coverageReport.warnings;
    }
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
  const book = createWorkbook();
  const sheet = book.active;
  sheet.title = '用例';
  sheet.append(COLUMNS.map(([, label]) => label));
  const statusColIndex = COLUMNS.findIndex(([key]) => key === 'status') + 1;
  const sourceRows: JsonRecord = {};
  const writtenSheetRows: PlanRow[] = [];
  const preservedStatusRows: Array<[number, string]> = [];
  for (const item of items) {
    const prevRow = shouldPreserveExecution && !item.needs_reverify ? previous[item.id] : undefined;
    const prevStatus = typeof prevRow?.status === 'string' ? prevRow.status : '';
    const status = prevStatus && STATUS_VALUES.has(prevStatus) ? prevStatus : '未执行';
    const note = prevRow ? (prevRow.note || '') : (item.needs_reverify ? (item.reverify_reason || '') : '');
    const replay = prevRow ? (prevRow.replay || '') : '';
    const row: PlanRow = {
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
    const doc: JsonRecord = {};
    for (const key of FUNCTIONAL_FIELDS) {
      if (key in item) doc[key] = item[key];
    }
    sourceRows[String(row.id)] = { row_hash: _source_hash(row), document: doc };
  }
  COLUMNS.forEach(([, , width], idx) => {
    const colIdx = idx + 1;
    const colLetter = sheet.cell(1, colIdx).column_letter;
    const dim = sheet.column_dimensions[colLetter];
    if (dim) dim.width = width;
    sheet.cell(1, colIdx).font = createFont({ bold: true });
  });
  const align = createAlignment({ wrap_text: true, vertical: 'top' });
  for (const line of sheet.iter_rows({ min_row: 2 })) {
    for (const cell of line) {
      cell.data_type = 's';
      cell.literalString = true;
      cell.alignment = align;
    }
  }
  for (const [rowNum, rowStatus] of preservedStatusRows) {
    const fillHex = FILL[rowStatus];
    if (fillHex !== undefined) {
      sheet.cell(rowNum, statusColIndex).fill = createPatternFill('solid', fillHex);
    }
  }
  sheet.freeze_panes = 'A2';
  const effectiveReq = cleanRequirement
    || (shouldPreserveExecution && typeof existingExec?.requirement === 'string' ? existingExec.requirement : null);
  const meta = book.create_sheet('信息');
  const pairs: Array<[string, unknown]> = [['项目', projectId], ['名称', info.name], ['被测地址', info.base_url]];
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
    capabilities: rawRec.capabilities,
    dag_nodes: rawRec.dag_nodes,
    degradation_notes: rawRec.degradation_notes,
    prd_path: effectiveSourceDoc,
    dag_plan: dagPlan,
    report_track: reportTrack,
    visited_routes: effectiveVisitedRoutes,
    ...(typeof rawRec.coverage_mode === 'string' ? { coverage_mode: rawRec.coverage_mode } : {}),
  });
  rememberProjectPlanFolder(projectId, folder, root, { visitedRoutes: effectiveVisitedRoutes });
  if (!isAppend) resetExploratoryDrafts(projectId, info, root);
  if (delivery) {
    const metadataFile = join(folder, 'design.json');
    const revision = isFile(metadataFile)
      ? executionInputs.contentHash(readJsonStrict(metadataFile))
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
      { taskId: typeof existingExec?.task_id === 'string' ? existingExec.task_id : null, root },
    )
    : null;
  const published = delivery
    ? (shouldPreserveExecution && existingExec
      ? updateExistingDelivery(existingExec, projectId, info, items, sourceDocHash, effectiveReq, root, freeze)
      : createInitialDelivery(projectId, info, items, folder, sourceDocHash, effectiveReq, root, freeze))
    : asRecord(planExecution.describe({ root }));
  const publicFile = delivery && typeof published.delivery_excel === 'string' ? published.delivery_excel : null;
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
      next_required_action: `${!coverageReport.passed ? `${String(coverageReport.next_required_action || '')}；` : ''}仅完成建表，尚未执行任何用例；禁止此时宣称测试完成，请立即执行 qa start / qa batch / case submit --wait`,
    };
  const result: JsonRecord = {
    skill: folder,
    excel: saved,
    cases: items.length,
    project: projectId,
    excel_role: '内部编辑表（11 列），非用户交付 Excel',
    delivery_excel: publicFile,
    ...published,
    ...(freeze ? { design_version: freeze.design_version, design_hash: freeze.design_hash } : {}),
    ...gate,
    coverage: compactCoverageForResponse(coverageReport),
    dag_plan: dagPlan,
    report_track: reportTrack,
    ...(effectiveVisitedRoutes.length ? { visited_routes: effectiveVisitedRoutes } : {}),
    ...(isAppend ? { appended: true } : {}),
    ...(Array.isArray(coverageReport.warnings) && coverageReport.warnings.length ? { coverage_warnings: coverageReport.warnings } : {}),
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

export function write(projectId: string, file: unknown, options: PlanWriteOptions = {}): JsonRecord {
  const explicitSess = String(options.session ?? options.taskId ?? options.task_id ?? '').trim();
  if (explicitSess && explicitSess !== String(sessionId() || '').trim()) {
    return asRecord(withSession(explicitSess, () => write(projectId, file, { ...options, session: '', taskId: '' })));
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

function readExistingStructuredDesign(projectId: string, root: string = workspace()): ExistingStructuredDesign | null {
  const folder = _folder(root);
  const covFile = join(folder, 'coverage.json');
  if (!isFile(_file(root)) || !isFile(covFile)) return null;
  const existingExecRaw: unknown = planExecution._read({ root });
  const existingExec = isPlainRecord(existingExecRaw) ? existingExecRaw : null;
  if (existingExec && (existingExec.project_id !== projectId || !isSameTaskSession(existingExec, String(sessionId() || '')))) {
    return null;
  }
  let savedCovRaw: unknown;
  try {
    savedCovRaw = readJsonStrict(covFile);
  } catch {
    return null;
  }
  if (!isPlainRecord(savedCovRaw) || !Array.isArray(savedCovRaw.features)) return null;
  if (savedCovRaw.project_id && savedCovRaw.project_id !== projectId) return null;
  if (savedCovRaw.session && !isSameTaskSession({ session: savedCovRaw.session }, String(sessionId() || ''))) return null;
  const shown = readSheet(false, root);
  if (shown.project && shown.project !== projectId) return null;
  const shownCases = Array.isArray(shown.cases) ? (shown.cases as PlanRow[]) : [];
  const rowById = new Map<string, PlanRow>(shownCases.map((r) => [r.id, r]));
  const excludedSheetKeys = new Set([
    'status', 'note', 'replay', 'execution_source', 'needs_reverify', 'reverify_reason',
  ]);
  const baseCases: JsonRecord[] = [];
  const seenCaseIds = new Set<string>();
  for (const covCase of Array.isArray(savedCovRaw.cases) ? savedCovRaw.cases : []) {
    if (!isPlainRecord(covCase) || !covCase.id) continue;
    const cid = String(covCase.id).trim();
    const sheetRow = rowById.get(cid);
    const cleanedRow: JsonRecord = sheetRow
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
    const cleanedEntries = Object.entries(sheetRow).filter(([k]) => !excludedSheetKeys.has(k));
    const cleanedRow: JsonRecord = Object.fromEntries(cleanedEntries);
    if (cleanedRow.scenario_id || (Array.isArray(cleanedRow.covers) && cleanedRow.covers.length)) {
      baseCases.push({
        ...cleanedRow,
        ...(cleanedRow.scenario_id && !cleanedRow.scenario ? { scenario: cleanedRow.scenario_id } : {}),
      });
    }
  }
  return {
    savedCov: savedCovRaw,
    features: savedCovRaw.features,
    cases: baseCases,
    out_of_scope: Array.isArray(savedCovRaw.out_of_scope) ? savedCovRaw.out_of_scope : [],
    visited_routes: Array.isArray(savedCovRaw.visited_routes) ? savedCovRaw.visited_routes : [],
  };
}

export function readSourceDesign(
  projectId: string | null | undefined,
  { root = workspace() }: { root?: string } = {},
): ExistingStructuredDesign | null {
  if (!projectId) return null;
  const curSess = String(sessionId() || '');
  const targetFolder = resolveSessionPlanFolder(projectId, curSess, root);
  if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
    return useFolder(targetFolder, () => readExistingStructuredDesign(projectId, root));
  }
  return readExistingStructuredDesign(projectId, root);
}

export function append(projectId: string, deltaPayload: unknown, options: PlanWriteOptions = {}): JsonRecord {
  const explicitSess = String(options.session ?? options.taskId ?? options.task_id ?? '').trim();
  if (explicitSess && explicitSess !== String(sessionId() || '').trim()) {
    return asRecord(withSession(explicitSess, () => append(projectId, deltaPayload, { ...options, session: '', taskId: '' })));
  }
  const delivery = options.delivery ?? true;
  const sourceDoc = options.sourceDoc ?? options.source_doc ?? null;
  const prdPath = options.prdPath ?? options.prd ?? options.prd_path ?? null;
  const requirement = options.requirement ?? null;
  const strictStructure = Boolean(options.strictStructure ?? options.strict_structure ?? false);
  const visitedRoutes = options.visitedRoutes ?? options.visited_routes ?? (options.route ? [options.route] : null);
  const root = options.root ?? workspace();
  const curSess = String(sessionId() || '');
  const targetFolder = resolveSessionPlanFolder(projectId, curSess, root);

  const runAppend = (): JsonRecord => _sheet_lock(projectId, () => {
    const rawDelta = parseDesignInput(deltaPayload);
    if (!isPlainRecord(rawDelta)) {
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
    const savedPrdPath = typeof existing.savedCov.prd_path === 'string' ? existing.savedCov.prd_path : null;
    const mergedPayload: JsonRecord = {
      ...(isPlainRecord(existing.savedCov.dag_plan) ? { dag_plan: existing.savedCov.dag_plan } : {}),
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
      sourceDoc: sourceDoc ?? savedPrdPath,
      prdPath: prdPath ?? savedPrdPath,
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

planExecution.registerPlanShow(show);
