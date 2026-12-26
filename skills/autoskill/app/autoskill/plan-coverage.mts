// Coverage evaluation, DAG/report track metadata, execution gates, planned routes, and progress.
import { textOrEmpty } from './core/text.mts';
import { unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as commandInput from './command-input.mts';
import * as coverage from './coverage.mts';
import * as dependencyGraph from './dependency-graph.mts';
import * as executionInputs from './execution-inputs.mts';
import { isDirectory, isFile, readJsonStrict } from './files.mts';
import * as inPageAsserter from './in-page-asserter.mts';
import { withNamedLock } from './locking.mts';
import * as observedTestIds from './observed-testids.mts';
import { localPath, workspace } from './paths.mts';
import {
  STATUS,
  asRecord,
  filterObservedForRoutes,
  isPlainRecord,
  isSmokeCase,
  normalizeRoutePath,
  splitReplayRef,
  type CoverageReportLike,
  type ExecutionGateResult,
  type JsonRecord,
  type ObservedControlsLike,
  type PlanProgressOptions,
  type PlanRouteOptions,
  type PlanRow,
  type PlanTrackBundle,
} from './plan-schema.mts';
import {
  _current_cases,
  _file,
  _folder,
  _open,
  _rows,
  readRememberedPlanEntry,
  resolveProjectPlanFolder,
  resolveSessionPlanFolder,
  useFolder,
} from './plan-sheet.mts';
import * as projects from './projects.mts';
import * as reporting from './reporting.mts';
import { sessionId } from './task-context.mts';

export interface BuildTracksInput {
  rawInput?: unknown;
  effectiveSourceDoc?: string | null;
  cleanRequirement?: string | null;
  info?: unknown;
}

export function buildDagAndReportTrack({
  rawInput = null,
  effectiveSourceDoc = null,
  cleanRequirement = null,
  info = null,
}: BuildTracksInput = {}): { dagPlan: JsonRecord; reportTrack: JsonRecord } {
  let prdContent: string | null = null;
  if (effectiveSourceDoc) {
    const resolvedDoc = resolve(String(effectiveSourceDoc));
    if (isFile(resolvedDoc)) {
      const lower = resolvedDoc.toLowerCase();
      if (['.md', '.markdown', '.txt', '.json'].some((ext) => lower.endsWith(ext))) {
        prdContent = String(commandInput.readTextAuto(resolvedDoc));
      }
    }
  }
  const selectReportTrackFn = inPageAsserter.selectReportTrack as unknown as (
    opts: { prdPath?: string | null; prdContent?: string | null },
  ) => unknown;
  const baseTrack = effectiveSourceDoc
    ? asRecord(selectReportTrackFn({ prdPath: String(effectiveSourceDoc), prdContent }))
    : asRecord(selectReportTrackFn({}));
  const reportTrack: JsonRecord = {
    ...baseTrack,
    extracted_formulas: prdContent ? dependencyGraph.extractPrdFormulas(prdContent) : [],
  };

  const rawRec = isPlainRecord(rawInput) ? rawInput : {};
  const inferTargetPageRoleFn = dependencyGraph.inferTargetPageRole as unknown as (
    prompt: string,
    projectInfo: unknown,
  ) => string | undefined;
  const inferredDag = asRecord(dependencyGraph.buildBoundedDag({
    targetPage: inferTargetPageRoleFn(cleanRequirement || '', info),
    prompt: cleanRequirement || '',
    ...(isPlainRecord(rawRec.knowledge) ? { knowledge: rawRec.knowledge } : {}),
    ...(Array.isArray(rawRec.nav_items) ? { navItems: rawRec.nav_items } : {}),
    ...(isPlainRecord(rawRec.endpoints) ? { endpoints: rawRec.endpoints } : {}),
    ...(isPlainRecord(rawRec.permissions) ? { permissions: rawRec.permissions } : {}),
    prdPath: effectiveSourceDoc,
  }));
  const hasExplicitDag = isPlainRecord(rawInput) && (
    isPlainRecord(rawInput.dag_plan)
    || Array.isArray(rawInput.dag_nodes)
    || Array.isArray(rawInput.capabilities)
  );
  const dagPlan: JsonRecord = hasExplicitDag
    ? {
      ...inferredDag,
      ...(isPlainRecord(rawRec.dag_plan) ? rawRec.dag_plan : {}),
      ...(Array.isArray(rawRec.capabilities) ? { capabilities: rawRec.capabilities } : {}),
      ...(Array.isArray(rawRec.dag_nodes) ? { nodes: rawRec.dag_nodes } : {}),
      ...(Array.isArray(rawRec.degradation_notes) ? { degradation_notes: rawRec.degradation_notes } : {}),
    }
    : inferredDag;

  return { dagPlan, reportTrack };
}

export function readSavedPlanTracks(
  folder: string,
  projectId: string | null = null,
  requirement: string | null = null,
  root: string = workspace(),
): PlanTrackBundle {
  const file = join(folder, 'coverage.json');
  let saved: JsonRecord | null = null;
  if (isFile(file)) {
    try {
      const parsed: unknown = readJsonStrict(file);
      saved = isPlainRecord(parsed) ? parsed : null;
    } catch {
      saved = null;
    }
  }
  if (saved && isPlainRecord(saved.dag_plan) && isPlainRecord(saved.report_track)) {
    return { dag_plan: saved.dag_plan, report_track: saved.report_track };
  }
  let info: unknown = null;
  if (projectId) {
    try {
      info = projects.meta(projectId, root);
    } catch {
      info = null;
    }
  }
  const prdPath = typeof saved?.prd_path === 'string' ? saved.prd_path : null;
  const { dagPlan, reportTrack } = buildDagAndReportTrack({
    rawInput: saved,
    effectiveSourceDoc: prdPath,
    cleanRequirement: requirement,
    info,
  });
  return {
    dag_plan: isPlainRecord(saved?.dag_plan) ? saved.dag_plan : dagPlan,
    report_track: isPlainRecord(saved?.report_track) ? saved.report_track : reportTrack,
  };
}

export interface NormalizedDesignLike {
  legacy?: boolean;
  features?: unknown[];
  cases: JsonRecord[];
  out_of_scope?: unknown[];
  caseScenarios?: Map<string, string[]>;
}

export function saveCoverageMetadata(
  folder: string,
  projectId: string,
  design: NormalizedDesignLike | null | undefined,
  extraMeta: JsonRecord = {},
): void {
  const file = join(folder, 'coverage.json');
  if (!design || design.legacy) {
    try {
      if (isFile(file)) unlinkSync(file);
    } catch { /* ignore */ }
    return;
  }
  const dagPlan = isPlainRecord(extraMeta.dag_plan) ? extraMeta.dag_plan : null;
  const reportTrack = isPlainRecord(extraMeta.report_track) ? extraMeta.report_track : null;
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
  const coverageMode = typeof extraMeta.coverage_mode === 'string' && extraMeta.coverage_mode.trim()
    ? extraMeta.coverage_mode.trim().toLowerCase()
    : '';
  const preservedCaseKeys = [
    'module', 'priority', 'preconditions', 'description', 'author',
    'remarks', 'source', 'requirement_ids', 'business_path', 'prefix',
  ] as const;
  executionInputs.writeJson(file, {
    schema: 1,
    project_id: projectId,
    session: String(sessionId() || ''),
    features: design.features,
    out_of_scope: design.out_of_scope,
    ...(coverageMode ? { coverage_mode: coverageMode } : {}),
    ...(visitedRoutes.length ? { visited_routes: visitedRoutes } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(dagNodes ? { dag_nodes: dagNodes } : {}),
    ...(degradationNotes ? { degradation_notes: degradationNotes } : {}),
    ...(extraMeta.prd_path ? { prd_path: extraMeta.prd_path } : {}),
    ...(dagPlan ? { dag_plan: dagPlan } : {}),
    ...(reportTrack ? { report_track: reportTrack } : {}),
    cases: design.cases.map((c) => {
      const extraFields: JsonRecord = {};
      for (const key of preservedCaseKeys) {
        if (c[key] !== undefined && c[key] !== null && c[key] !== '') extraFields[key] = structuredClone(c[key]);
      }
      const cid = typeof c.id === 'string' ? c.id : textOrEmpty(c.id);
      const covers = design.caseScenarios?.get(cid)
        || (Array.isArray(c.covers) && c.covers.length ? [...c.covers] : (c.scenario_id ? [c.scenario_id] : []));
      return {
        id: c.id,
        title: c.title,
        scenario: c.scenario_id,
        covers,
        type: c.type || '功能',
        ...extraFields,
        steps: c.steps || '',
        expected: c.expected || '',
      };
    }),
  });
}

type EvidenceProvider = (projectId: string, row: PlanRow, options: { root: string }) => unknown;
let evidenceProvider: EvidenceProvider | null = null;

export function registerPlanExecutionEvidence(fn: EvidenceProvider): void {
  evidenceProvider = fn;
}

function buildPlanRowExecutions(
  folder: string,
  pid: string | null,
  rows: ReadonlyArray<PlanRow>,
  root: string,
): Record<string, JsonRecord> {
  if (!pid || !Array.isArray(rows) || !rows.length) return {};
  const out: Record<string, JsonRecord> = {};
  let latestByCase: JsonRecord | null = null;
  useFolder(folder, () => {
    for (const row of rows) {
      if (!row.id) continue;
      const evRaw: unknown = evidenceProvider ? evidenceProvider(pid, row, { root }) : null;
      const ev = isPlainRecord(evRaw) ? evRaw : null;
      if (ev && isPlainRecord(ev.result)) {
        out[row.id] = {
          ...ev.result,
          case_id: row.id,
          ...(ev.current === false ? { stale_evidence: true } : {}),
        };
        continue;
      }
      if (ev && typeof ev.status === 'string') {
        const evStatus = ev.status.trim();
        if (evStatus && evStatus.toLowerCase() !== 'notrun' && evStatus !== STATUS.NotRun) {
          out[row.id] = {
            case_id: row.id,
            status: evStatus,
            ...(ev.current === false ? { stale_evidence: true } : {}),
          };
          continue;
        }
      }
      const [refProj, replayCase] = splitReplayRef(row.replay);
      if (replayCase && (!refProj || refProj === pid)) {
        if (!latestByCase) latestByCase = asRecord(reporting.latestResults(pid, root));
        const latest = latestByCase[replayCase];
        if (isPlainRecord(latest)) {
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

export function evaluateSavedCoverage(
  folder: string,
  projectId: string | null,
  rows: ReadonlyArray<PlanRow> = [],
  root: string = workspace(),
): CoverageReportLike | null {
  const file = join(folder, 'coverage.json');
  if (!isFile(file)) return null;
  try {
    const savedRaw: unknown = readJsonStrict(file);
    if (!isPlainRecord(savedRaw)) return null;
    const designRaw: unknown = coverage.normalizeDesign({
      features: savedRaw.features,
      cases: savedRaw.cases,
      out_of_scope: savedRaw.out_of_scope,
    }, { strictStructure: true });
    const design = asRecord(designRaw);
    const pid = projectId || (typeof savedRaw.project_id === 'string' ? savedRaw.project_id : null);
    const isTargetedMode = String(savedRaw.coverage_mode || '').trim().toLowerCase() === 'targeted';
    const savedRoutes = isTargetedMode && Array.isArray(savedRaw.visited_routes) && savedRaw.visited_routes.length
      ? savedRaw.visited_routes
      : null;
    const loadObservedFn = observedTestIds.loadObservedControls as unknown as (
      projectId: string,
      opts: { root: string; activeRoutes?: unknown[]; session?: unknown },
    ) => unknown;
    const rawObserved: unknown = pid
      ? loadObservedFn(pid, {
        root,
        ...(savedRoutes ? { activeRoutes: savedRoutes } : (savedRaw.session ? { session: savedRaw.session } : {})),
      })
      : { all_testids: [], all_controls: [] };
    const observed = isTargetedMode
      ? filterObservedForRoutes(rawObserved as ObservedControlsLike, savedRaw.visited_routes)
      : (rawObserved as ObservedControlsLike);
    const caseStatuses = Object.fromEntries((rows || []).map((r) => [r.id, r.status || '未执行']));
    const executions = buildPlanRowExecutions(folder, pid, rows, root);
    const designOutOfScope = Array.isArray(design.out_of_scope) ? design.out_of_scope : [];
    const evaluateCoverageFn = coverage.evaluate as unknown as (
      designInput: JsonRecord,
      opts: {
        observed: ObservedControlsLike;
        caseStatuses: Record<string, string>;
        executions?: Record<string, JsonRecord>;
        outOfScope: unknown[];
      },
    ) => unknown;
    const evaluated: unknown = evaluateCoverageFn(
      { ...design, out_of_scope: [] },
      {
        observed,
        caseStatuses,
        ...(Object.keys(executions).length > 0 ? { executions } : {}),
        outOfScope: designOutOfScope,
      },
    );
    return isPlainRecord(evaluated) ? (evaluated as CoverageReportLike) : null;
  } catch {
    return null;
  }
}

export function checkCoverage(
  projectId: string | null = null,
  { root = workspace() }: { root?: string } = {},
): JsonRecord {
  if (projectId) {
    const targetFolder = resolveProjectPlanFolder(projectId, { root });
    if (targetFolder && resolve(targetFolder) !== resolve(_folder(root))) {
      return useFolder(targetFolder, () => checkCoverageInternal(projectId, root));
    }
  }
  return checkCoverageInternal(projectId, root);
}

function checkCoverageInternal(projectId: string | null = null, root: string = workspace()): JsonRecord {
  const folder = _folder(root);
  let rows: PlanRow[] = [];
  let sheetProject = projectId;
  if (isFile(_file(root))) {
    const [book, sheet, columns] = _open(root);
    try {
      rows = _rows(sheet, columns).map(([, row]) => row);
      const meta = book.has('信息') ? book.getSheet('信息') : null;
      if (!sheetProject && meta) sheetProject = textOrEmpty(meta.cell(1, 2).value) || null;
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
  const out: JsonRecord = {
    project: sheetProject || null,
    has_structure: true,
    coverage: report,
  };
  if (Array.isArray(report.warnings) && report.warnings.length) out.coverage_warnings = report.warnings;
  return out;
}

const UNVERIFIED_OR_BLOCKED_STATUSES: ReadonlySet<string> = new Set([
  'Unverified', 'Blocked', '未验证', '业务未验证', '阻塞',
]);

function normalizeEffectiveStatus(raw: unknown): string {
  const s = textOrEmpty(raw).trim();
  const lower = s.toLowerCase();
  if (s === STATUS.Pass || lower === 'pass' || lower === 'passed') return STATUS.Pass;
  if (s === STATUS.Fail || lower === 'fail' || lower === 'failed') return STATUS.Fail;
  if (UNVERIFIED_OR_BLOCKED_STATUSES.has(s) || lower === 'unverified' || lower === 'blocked') return s;
  return STATUS.NotRun;
}

function isExecutedStatus(status: unknown): boolean {
  const s = textOrEmpty(status).trim();
  const lower = s.toLowerCase();
  return (
    s === STATUS.Pass
    || s === STATUS.Fail
    || lower === 'pass'
    || lower === 'passed'
    || lower === 'fail'
    || lower === 'failed'
    || UNVERIFIED_OR_BLOCKED_STATUSES.has(s)
    || lower === 'unverified'
    || lower === 'blocked'
  );
}

export function executionGate(
  projectId: string | null,
  rows: ReadonlyArray<PlanRow>,
  root: string = workspace(),
  { coverage: covReport = null }: { coverage?: CoverageReportLike | null } = {},
): ExecutionGateResult {
  const list = Array.isArray(rows) ? rows : [];
  const total = list.length;
  const executed = list.filter((row) => isExecutedStatus(row.status)).length;
  const judged = list.filter((row) => row.status === STATUS.Pass || row.status === STATUS.Fail).length;
  const savedCases = projectId ? _current_cases(projectId, root) : {};
  const publishedCount = Object.keys(savedCases).length;
  const unpublishedPassed: string[] = [];
  const smokeCases: string[] = [];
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
    const uncovered = Array.isArray(covReport.uncovered_scenarios) ? covReport.uncovered_scenarios : [];
    const gaps = uncovered.length
      ? `（缺口：${uncovered.slice(0, 6).join('、')}${uncovered.length > 6 ? ` 等共 ${uncovered.length} 项` : ''}）`
      : '';
    nextAction = `${covReport.next_required_action || '存在覆盖缺口'}${gaps}`;
  } else if (judged < total) {
    gate = 'INCOMPLETE';
    const unexecutedCount = total - executed;
    const unverifiedCount = executed - judged;
    const parts: string[] = [];
    if (unexecutedCount > 0) parts.push(`${unexecutedCount} 条未执行用例`);
    if (unverifiedCount > 0) parts.push(`${unverifiedCount} 条未验证/阻塞用例`);
    nextAction = `仍有 ${parts.join('、')}；继续执行剩余项或在交付时明确标注未完成范围`;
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

export function plannedRoutes(
  projectId: string | null | undefined,
  { session = null, root = workspace() }: PlanRouteOptions = {},
): string[] {
  if (!projectId) return [];
  const effectiveSess = session !== null ? String(session || '').trim() : String(sessionId() || '').trim();
  const folder = resolveSessionPlanFolder(projectId, effectiveSess, root);
  const routes = new Set<string>();
  if (folder) {
    const covFile = join(folder, 'coverage.json');
    if (isFile(covFile)) {
      try {
        const cov: unknown = readJsonStrict(covFile);
        if (isPlainRecord(cov)) {
          for (const r of Array.isArray(cov.visited_routes) ? cov.visited_routes : []) {
            const norm = normalizeRoutePath(r);
            if (norm) routes.add(norm);
          }
          for (const feat of Array.isArray(cov.features) ? cov.features : []) {
            const featRec = isPlainRecord(feat) ? feat : {};
            const norm = normalizeRoutePath(featRec.route || '');
            if (norm) routes.add(norm);
          }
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

export function recordPlannedRoute(
  projectId: string | null | undefined,
  rawUrlOrPath: unknown,
  { session = null, root = workspace() }: PlanRouteOptions = {},
): string[] {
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
      const cov: unknown = readJsonStrict(covFile);
      if (isPlainRecord(cov)) {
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
      const map: unknown = isFile(file) ? readJsonStrict(file) : {};
      const next: JsonRecord = isPlainRecord(map) ? map : {};
      const prev = isPlainRecord(next[projectId]) ? next[projectId] : { folder: resolve(String(folder)) };
      next[projectId] = {
        ...prev,
        folder: resolve(String(folder)),
        session: effectiveSess || (typeof prev.session === 'string' ? prev.session : ''),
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

export function projectProgress(
  projectId: string,
  { folder = null, root = workspace() }: PlanProgressOptions = {},
): JsonRecord | null {
  const activeFolder = resolveProjectPlanFolder(projectId, { folder, root });
  if (!activeFolder || !isDirectory(activeFolder)) return null;
  return useFolder(activeFolder, () => {
    if (!isFile(_file(root))) return null;
    const [book, sheet, columns] = _open(root);
    try {
      const rows = _rows(sheet, columns).map(([, row]) => row);
      const executions = buildPlanRowExecutions(activeFolder, projectId, rows, root);
      const effectiveRows: PlanRow[] = rows.map((row) => {
        const exec = executions[row.id];
        const status = normalizeEffectiveStatus(exec?.status ?? row.status ?? STATUS.NotRun);
        return status === row.status ? row : { ...row, status };
      });
      const passed = effectiveRows.filter((r) => r.status === STATUS.Pass).length;
      const failed = effectiveRows.filter((r) => r.status === STATUS.Fail).length;
      const remainingCaseIds = effectiveRows.filter((r) => !isExecutedStatus(r.status)).map((r) => r.id);
      const covReport = evaluateSavedCoverage(activeFolder, projectId, rows, root);
      const covPassRate = isPlainRecord(covReport?.pass_rate) ? covReport.pass_rate : null;
      const covJudged = typeof covPassRate?.judged === 'number' && Number.isFinite(covPassRate.judged)
        ? covPassRate.judged
        : 0;
      const judged = Math.max(passed + failed, covJudged);
      const executed = Math.max(effectiveRows.length - remainingCaseIds.length, judged);
      const gate = executionGate(projectId, effectiveRows, root, { coverage: covReport });
      return {
        folder: activeFolder,
        total: effectiveRows.length,
        executed,
        judged,
        passed,
        failed,
        unexecuted: Math.max(0, effectiveRows.length - executed),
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
