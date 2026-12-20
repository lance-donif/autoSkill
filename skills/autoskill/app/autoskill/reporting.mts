// Excel workbook and Markdown summary for a project: its cases and what the latest replay of each showed.
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as candidatePublication from './candidate-publication-core.mts';
import { missingFunctionalFields } from './case-document.mts';
import * as caseFolders from './case-folders.mts';
import * as dataRefs from './data-refs.mts';
import { now } from './database.mts';
import { fsyncFile, hexId, isRecord, readJsonStrict } from './files.mts';
import { withProjectLock } from './locking.mts';
import * as knowledgeSync from './knowledge-sync.mts';
import { expandHome, localPath, withWorkspace, workspace } from './paths.mts';
import * as projects from './projects.mts';
import { latestPublishedResults } from './published-case-results.mts';
import * as ir from './replay/ir.mts';
import * as taskBugs from './task-bugs.mts';
import * as taskMarkdown from './task-markdown.mts';
import * as taskReportData from './task-report-data.mts';
import * as taskWorkbook from './task-workbook.mts';
import * as taskWorkbookData from './task-workbook-data.mts';
import * as workbookOverview from './workbook-overview.mts';
import { caseSkill } from './workspace-settings.mts';
import { Alignment, Font, PatternFill, Workbook, loadWorkbook, sameWorkbook, stableWorkbook } from './xlsx.mts';

export const STATUS = Object.freeze({
  NotRun: '未执行',
  Pass: '通过',
  Fail: '失败',
  Blocked: '受阻',
  Unverified: '未验证',
} as const);
export type StatusKey = keyof typeof STATUS;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
export const BAD_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;

const EIGHT_METRIC_LABELS = Object.freeze([
  ['feature_design_coverage', '功能设计覆盖率'],
  ['scenario_design_coverage', '场景设计覆盖率'],
  ['equivalence_coverage', '等价类覆盖率'],
  ['boundary_coverage', '边界值覆盖率'],
  ['execution_coverage', '执行覆盖率（含失败）'],
  ['assertion_coverage', '断言覆盖率'],
  ['automated_replay_coverage', '自动化回放覆盖率'],
  ['requirement_coverage', '需求覆盖率'],
] as const);

export type ColumnSpec = [key: string, label: string, width: number];
export type LongTextEntry = [ref: string, part: number, text: string];

export interface ProjectCaseRow {
  id: string;
  kind: string;
  module: string;
  title: string;
  priority: string;
  depends: string;
  steps: string;
  checks: string;
  status: string;
  status_text: string;
  reason: string;
  engine: string;
  ran_at: string;
  ms: number | string;
}

export interface TaskCaseRow extends ProjectCaseRow {
  run_id: string;
  business: string;
  scenarios: string;
  round: number | string;
  actual: string;
}

export interface DefinitionFields {
  id: string;
  kind: string;
  title: string;
  module: string;
  priority: string;
  depends: string;
  steps: string;
  checks: string;
}

interface PlanWorkbookCandidate {
  xlsx: string;
  requireMatchingMeta: boolean;
}

interface CoverageDisclosureItem {
  case_id?: string;
  label?: string;
  reason?: string;
}

interface CoverageMetricDetail {
  numerator?: number;
  denominator?: number;
}

interface CoverageGate {
  can_claim_full_coverage?: boolean;
  verdict?: string;
  blockers?: string[];
}

interface ScopeCounts {
  features_in_scope: number;
  features_covered: number;
  scenarios_in_scope: number;
  scenarios_covered: number;
  scenarios_missing_required: number;
  out_of_scope: number;
  controls_observed: number;
  controls_attributed: number;
}

interface CoverageData {
  measured?: boolean;
  passed?: boolean;
  counts?: ScopeCounts;
  metrics?: Record<string, number | null>;
  metric_details?: Record<string, CoverageMetricDetail>;
  pass_rate?: { failed?: number };
  gates?: { completion?: CoverageGate; design?: { passed?: boolean; blockers?: string[] } };
  blocked?: { count: number; case_ids?: string[]; items?: CoverageDisclosureItem[] };
  unverified?: { count: number; case_ids?: string[]; items?: CoverageDisclosureItem[] };
  unknown_scope?: { count: number; items?: CoverageDisclosureItem[] };
  excluded?: { count?: number };
  uncovered_scenarios?: unknown[];
  out_of_scope?: unknown[];
}

interface ScopeSheet {
  project?: string;
  cases?: unknown[];
  can_claim_done?: boolean;
  coverage?: CoverageData | null;
  execution_gate?: unknown;
}

export type ScopeVerdict = 'complete_pass' | 'complete_with_failures' | 'blocked' | 'incomplete';

export interface ScopeAssessment {
  complete: boolean;
  verdict: ScopeVerdict;
  verdict_label: string;
  incomplete_ids: string[];
  counts: ScopeCounts | null;
  metrics: Record<string, number | null> | null;
  metric_details: Record<string, CoverageMetricDetail> | null;
  pass_rate: { failed?: number } | null;
  blocked: { count: number; case_ids?: string[]; items?: CoverageDisclosureItem[] };
  unverified: { count: number; case_ids?: string[]; items?: CoverageDisclosureItem[] };
  unknown_scope: { count: number; items?: CoverageDisclosureItem[] };
  completion_gate: CoverageGate | null;
  execution_gate: unknown;
  gaps: unknown[];
  excluded: unknown[];
}

interface FolderNode {
  id: string;
  name: string;
  parent_id: string | null;
}

export interface CaseOrganization {
  folders?: FolderNode[];
  assignments?: Record<string, string | null>;
}

interface StageTaggedError extends Error {
  report_stage?: string;
}

function statusText(status: string): string {
  return (STATUS as Record<string, string>)[status] ?? STATUS.Unverified;
}

export function latestResults(
  projectId: string,
  root: string = workspace(),
  definitions: taskReportData.CaseDefinition[] = projects.cases(projectId, { root }) as taskReportData.CaseDefinition[],
): Record<string, taskReportData.ResultRow> {
  return latestPublishedResults(projectId, definitions, root) as Record<string, taskReportData.ResultRow>;
}

function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(BAD_CHARS, '').slice(0, 32000);
}

export const COLUMNS: ColumnSpec[] = [
  ['id', '用例编号', 14],
  ['kind', '类型', 8],
  ['module', '模块', 14],
  ['title', '用例标题', 30],
  ['priority', '优先级', 8],
  ['depends', '前置用例', 16],
  ['steps', '回放步骤', 52],
  ['checks', '断言', 44],
  ['status_text', '最近结果', 14],
  ['reason', '失败或阻塞原因', 44],
  ['engine', '回放引擎', 12],
  ['ran_at', '最近执行时间', 24],
  ['ms', '耗时(ms)', 10],
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localTimestampStamp(): string {
  const d = new Date();
  const ms = String(d.getMilliseconds()).padStart(3, '0') + '000';
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}-${ms}-${hexId('', 6)}`;
}

function localDisplayTime(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function readPlanWorkbook(
  xlsx: string,
  projectId: string,
  { requireMatchingMeta = false }: { requireMatchingMeta?: boolean } = {},
): { unexecuted_ids: string[] } | null {
  if (!existsSync(xlsx)) return null;
  const book = loadWorkbook(xlsx);
  try {
    if (requireMatchingMeta) {
      const meta = book.has('信息') ? book.getSheet('信息') : null;
      const metaProject = meta ? String(meta.cell(1, 2).value ?? '').trim() : '';
      if (metaProject !== projectId) return null;
    }
    const sheet = book.worksheets[0];
    if (!sheet) return null;
    let idCol: number | null = null;
    let statusCol: number | null = null;
    for (const cell of sheet.row(1)) {
      const label = String(cell.value ?? '').trim();
      if (label === '用例编号' || label === '编号' || label === '用例ID') idCol = cell.column;
      if (label === '执行结果' || label === '结果' || label === '是否通过') statusCol = cell.column;
    }
    if (!idCol || !statusCol) return null;
    const remaining: string[] = [];
    for (let r = 2; r <= sheet.max_row; r += 1) {
      const id = String(sheet.cell(r, idCol).value ?? '').trim();
      if (!id) continue;
      const status = String(sheet.cell(r, statusCol).value ?? '').trim() || STATUS.NotRun;
      if (status === STATUS.NotRun) remaining.push(id);
    }
    return { unexecuted_ids: remaining };
  } finally {
    book.close();
  }
}

function collectPlanWorkbookCandidates(projectId: string, root: string): PlanWorkbookCandidate[] {
  const candidates: PlanWorkbookCandidate[] = [
    { xlsx: join(caseSkill(root), 'cases.xlsx'), requireMatchingMeta: true },
  ];
  const byProjectFile = join(localPath(root), 'case-plans', 'by-project.json');
  if (existsSync(byProjectFile)) {
    try {
      const map = readJsonStrict(byProjectFile);
      const entry = isRecord(map) ? map[projectId] : null;
      if (isRecord(entry) && entry.folder) {
        let folder: string;
        try {
          folder = dataRefs.resolve(String(entry.folder), root);
        } catch {
          folder = expandHome(String(entry.folder));
        }
        candidates.push({ xlsx: join(folder, 'cases.xlsx'), requireMatchingMeta: true });
      }
    } catch {
      // Ignore unreadable index file.
    }
  }
  const regFile = join(localPath(root), 'case-plans', 'registered.json');
  if (existsSync(regFile)) {
    try {
      const entries = readJsonStrict(regFile);
      if (Array.isArray(entries)) {
        for (const entry of [...entries].reverse()) {
          if (!isRecord(entry) || entry.project_id !== projectId || !entry.folder) continue;
          let folder: string;
          try {
            folder = dataRefs.resolve(String(entry.folder), root);
          } catch {
            folder = expandHome(String(entry.folder));
          }
          candidates.push({ xlsx: join(folder, 'cases.xlsx'), requireMatchingMeta: false });
        }
      }
    } catch {
      // Ignore unreadable plan registry files.
    }
  }
  const designPlansDir = join(projects.path(projectId, root), 'testcases', 'design-plans');
  if (existsSync(designPlansDir)) {
    try {
      const dirs = readdirSync(designPlansDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const xlsx = join(designPlansDir, d.name, 'cases.xlsx');
          return existsSync(xlsx) ? { xlsx, mtime: statSync(xlsx).mtimeMs } : null;
        })
        .filter((item): item is { xlsx: string; mtime: number } => item !== null)
        .sort((a, b) => b.mtime - a.mtime);
      for (const item of dirs) candidates.push({ xlsx: item.xlsx, requireMatchingMeta: false });
    } catch {
      // Ignore unreadable design-plans directory.
    }
  }
  return candidates;
}

function readRegisteredPlanStatus(projectId: string, root: string): { unexecuted_ids: string[] } | null {
  for (const item of collectPlanWorkbookCandidates(projectId, root)) {
    try {
      const parsed = readPlanWorkbook(item.xlsx, projectId, { requireMatchingMeta: item.requireMatchingMeta });
      if (parsed) return parsed;
    } catch {
      // Try next plan workbook candidate.
    }
  }
  return null;
}

function honestVerdictLabel(verdict: ScopeVerdict | string): string {
  if (verdict === 'complete_pass') return '完整覆盖且已执行用例全部通过';
  if (verdict === 'complete_with_failures') return '已执行登记范围内的全部场景（存在失败缺陷，未全部通过）';
  if (verdict === 'blocked') return '存在阻塞项，尚未完成完整覆盖';
  return '仅汇总已登记用例，尚未证明完整覆盖';
}

function resolveScopeVerdict({
  complete,
  blockedCount,
  failCount,
}: {
  complete: boolean;
  blockedCount: number;
  failCount: number;
}): ScopeVerdict {
  if (complete) {
    return failCount > 0 ? 'complete_with_failures' : 'complete_pass';
  }
  if (blockedCount > 0) return 'blocked';
  return 'incomplete';
}

export function assessScope(
  projectId: string,
  cases: taskReportData.CaseDefinition[],
  sheet: ScopeSheet | null | undefined,
): ScopeAssessment {
  const incomplete = cases.filter((c) => {
    if (c.kind !== 'ui') return false;
    const auto = c.extensions?.automation;
    const assertions = Array.isArray(auto?.assertions) ? auto.assertions : [];
    const actions = Array.isArray(auto?.actions) ? auto.actions : [];
    const checked = assertions.length > 0 || actions.some((step) => isRecord(step) && Boolean(step.assertion));
    return !checked || missingFunctionalFields(c).length > 0;
  }).map((c) => c.id);
  const current = sheet?.project === projectId ? sheet : null;
  const coverage = current?.coverage ?? null;
  const counts = coverage?.counts ?? null;
  const designGate = coverage?.gates?.design ?? null;
  const completionGate = coverage?.gates?.completion ?? null;
  const blocked = coverage?.blocked ?? { count: 0, case_ids: [], items: [] };
  const unverified = coverage?.unverified ?? { count: 0, case_ids: [], items: [] };
  const unknownScope = coverage?.unknown_scope ?? { count: 0, items: [] };
  const baseComplete = Boolean(
    cases.length && !incomplete.length && current?.cases?.length && current.can_claim_done
    && coverage?.measured && coverage.passed && counts && counts.features_in_scope > 0 && counts.scenarios_in_scope > 0
    && counts.features_in_scope === counts.features_covered && counts.scenarios_in_scope === counts.scenarios_covered
    && counts.scenarios_missing_required === 0 && counts.out_of_scope === 0
    && counts.controls_observed > 0
    && counts.controls_observed === counts.controls_attributed,
  );
  const gateAllowsComplete = (completionGate ? completionGate.can_claim_full_coverage === true : true)
    && designGate?.passed !== false;
  const complete = baseComplete && gateAllowsComplete && blocked.count === 0 && unverified.count === 0;
  const failCount = coverage?.pass_rate?.failed ?? 0;
  const verdict = resolveScopeVerdict({ complete, blockedCount: blocked.count, failCount });

  return {
    complete,
    verdict,
    verdict_label: honestVerdictLabel(verdict),
    incomplete_ids: incomplete,
    counts,
    metrics: coverage?.metrics ?? null,
    metric_details: coverage?.metric_details ?? null,
    pass_rate: coverage?.pass_rate ?? null,
    blocked,
    unverified,
    unknown_scope: unknownScope,
    completion_gate: completionGate,
    execution_gate: current?.execution_gate ?? null,
    gaps: coverage?.uncovered_scenarios ?? [],
    excluded: coverage?.out_of_scope ?? [],
  };
}

function formatMetricRate(
  rate: number | null | undefined,
  detail: CoverageMetricDetail | null | undefined,
  emptyLabel = '未知',
): string {
  if (rate === null || rate === undefined || (detail && detail.denominator === 0)) return emptyLabel;
  const pct = `${(rate * 100).toFixed(1)}%`;
  if (detail && typeof detail.numerator === 'number' && typeof detail.denominator === 'number') {
    return `${pct}（${detail.numerator}/${detail.denominator}）`;
  }
  return pct;
}

export function formatCoverageSummaryMarkdown(scope: ScopeAssessment | null | undefined): string[] {
  const lines: string[] = [];
  if (scope?.metrics) {
    lines.push('', '## 覆盖率拆分指标（8项）', '', '| 指标 | 覆盖率 |', '| --- | --- |');
    for (const [key, label] of EIGHT_METRIC_LABELS) {
      const detail = scope.metric_details?.[key] ?? null;
      const rate = scope.metrics[key] ?? null;
      lines.push(`| ${label} (\`${key}\`) | ${formatMetricRate(rate, detail, '未提供/不适用')} |`);
    }
    lines.push('', '> 口径说明：失败用例计入执行覆盖率，绝不计入通过率；分母为 0 或未知时展示为未提供/不适用；受阻、未验证、未知范围与排除项单独披露。');
  }

  const blockedItems = scope?.blocked?.items || [];
  const unverifiedItems = scope?.unverified?.items || [];
  const unknownItems = scope?.unknown_scope?.items || [];
  if (scope?.metrics || blockedItems.length || unverifiedItems.length || unknownItems.length) {
    lines.push('', '## 阻塞 / 未验证 / 未知范围披露');
    lines.push(`- 阻塞项 (Blocked)：${blockedItems.length} 项${blockedItems.length ? ` — ${blockedItems.map((i) => `${i.case_id ?? ''}(${i.reason || '受阻'})`).join('；')}` : ''}`);
    lines.push(`- 未验证项 (Unverified)：${unverifiedItems.length} 项${unverifiedItems.length ? ` — ${unverifiedItems.map((i) => `${i.case_id ?? ''}(${i.reason || '缺独立证据'})`).join('；')}` : ''}`);
    lines.push(`- 未知范围/约束 (Unknown Scope)：${unknownItems.length} 项${unknownItems.length ? ` — ${unknownItems.map((i) => `${i.label || i.case_id || '未知'}(${i.reason || '待确认'})`).join('；')}` : ''}`);
  }

  const gateBlockers = scope?.completion_gate?.blockers || [];
  if (gateBlockers.length > 0) {
    lines.push('', '## 完整覆盖门禁阻断原因');
    for (const blocker of gateBlockers) {
      lines.push(`- ${blocker}`);
    }
  }
  return lines;
}

export function build(
  projectId: string,
  out: string | null = null,
  { root = workspace(), allowPartial = false, sheet = null }: { root?: string; allowPartial?: boolean; sheet?: ScopeSheet | null } = {},
): Record<string, unknown> {
  return withWorkspace(root, () => withProjectLock(projectId, () => buildInternal(projectId, out, root, { allowPartial, sheet }), root));
}

function assertBuildableProject(
  projectId: string,
  activeCases: taskReportData.CaseDefinition[],
  unpublishedCount: number,
  allowPartial: boolean,
  root: string,
): void {
  const replayableCount = activeCases.filter((c) => ir.is_replayable(c)).length;
  if (!allowPartial && replayableCount === 0 && unpublishedCount === 0) {
    throw new Error(
      `项目 ${projectId} 当前用例库中没有可回放用例，拒绝生成报告；`
      + '请先完成实测并提交用例，确需导出空报告请传 --allow-partial',
    );
  }
  if (!allowPartial) {
    const planState = readRegisteredPlanStatus(projectId, root);
    if (planState && planState.unexecuted_ids.length > 0) {
      const sample = planState.unexecuted_ids.slice(0, 12).join('、');
      const suffix = planState.unexecuted_ids.length > 12 ? ` 等共 ${planState.unexecuted_ids.length} 条` : '';
      throw new Error(
        `设计表仍有 ${planState.unexecuted_ids.length} 条未执行用例，拒绝提前生成终版报告：${sample}${suffix}。`
        + '请继续执行剩余计划用例（或用 plan mark 登记原因），确需部分归档请传 --allow-partial',
      );
    }
  }
}

export interface SnapshotOutcomeSummary {
  total: number;
  passed: number;
  failed: number;
  blocked: number;
  unverified: number;
  not_run: number;
  defer_verify: number;
  requirement_deviations: string[];
  requirement_deviation_count: number;
  product_bugs: string[];
  product_bug_count: number;
  needs_fix: string[];
}

function isDeferredVerificationItem(item: taskReportData.ReportCaseItem): boolean {
  const ext = item.definition?.extensions;
  const note = String(item.note ?? '');
  const res = item.result;
  return Boolean(
    item.defer_verify === true
    || ext?.defer_verify === true
    || res?.category === 'deferred'
    || /defer_verify|延后验真|暂缓回放/.test(note),
  );
}

export function summarizeSnapshotOutcome(snapshot: taskReportData.ReportSnapshot): SnapshotOutcomeSummary {
  const stats = taskReportData.taskSummary(snapshot).istqb;
  const foundIssues = taskBugs.issues(snapshot as unknown as Parameters<typeof taskBugs.issues>[0]);
  const deviationIds = foundIssues
    .filter((issue) => !issue.resolved && issue.is_deviation)
    .map((issue) => String(issue.case_id ?? ''))
    .filter(Boolean);
  const productBugIds = foundIssues
    .filter((issue) => !issue.is_deviation && issue.is_product_bug)
    .map((issue) => String(issue.case_id ?? ''))
    .filter(Boolean);
  const deferredSet = new Set<string>();
  for (const item of snapshot.cases || []) {
    if (isDeferredVerificationItem(item) && item.definition?.id) {
      deferredSet.add(String(item.definition.id));
    }
  }
  const deviationSet = new Set(deviationIds);
  const productBugSet = new Set(productBugIds);
  const needsFix = foundIssues
    .filter((issue) => {
      if (issue.resolved || issue.is_deviation || issue.is_product_bug) return false;
      const cid = String(issue.case_id ?? '');
      return !deviationSet.has(cid) && !productBugSet.has(cid) && !deferredSet.has(cid);
    })
    .map((issue) => String(issue.case_id ?? ''))
    .filter(Boolean);
  return {
    total: stats.total,
    passed: stats.passed,
    failed: stats.failed,
    blocked: stats.blocked,
    unverified: stats.unverified ?? 0,
    not_run: stats.strictly_not_run ?? stats.not_run,
    defer_verify: deferredSet.size,
    requirement_deviations: deviationIds,
    requirement_deviation_count: deviationIds.length,
    product_bugs: productBugIds,
    product_bug_count: productBugIds.length,
    needs_fix: needsFix,
  };
}

function buildInternal(
  projectId: string,
  out: string | null,
  root: string,
  { allowPartial, sheet }: { allowPartial: boolean; sheet: ScopeSheet | null },
): Record<string, unknown> {
  const info = projects.get(projectId, { root }) as { id: string; name: string; base_url?: string };
  const activeCases = projects.cases(projectId, { root }) as taskReportData.CaseDefinition[];
  const scope = assessScope(projectId, activeCases, sheet);
  const unpublishedCount = candidatePublication.listUnpublished({ projectIds: [projectId] as unknown as undefined, root }).length;
  assertBuildableProject(projectId, activeCases, unpublishedCount, allowPartial, root);

  const stamp = localTimestampStamp();
  const folder = out ? String(out) : join(projects.path(projectId, root), 'reports', 'project-summary');
  mkdirSync(folder, { recursive: true });
  const xlsx = join(folder, `${projectId}-测试报告-${stamp}.xlsx`);
  const markdown = join(folder, `${projectId}-测试报告-${stamp}.md`);
  const bugs = join(folder, `${projectId}-Bug清单-${stamp}.md`);
  const snapshot = taskReportData.projectDeliverySnapshot(projectId, { includeCandidates: true, root });
  const excelLink = encodeURIComponent(basename(xlsx));
  taskBugs.writeTask(snapshot as unknown as Parameters<typeof taskBugs.writeTask>[0], bugs, { excelLink });

  if (activeCases.length === 0 && unpublishedCount > 0) {
    const outcome = summarizeSnapshotOutcome(snapshot);
    const judged = outcome.passed + outcome.failed;
    const built = writeTask(snapshot, xlsx);
    taskMarkdown.writeTask(snapshot as unknown as Parameters<typeof taskMarkdown.writeTask>[0], markdown, { excelLink });
    try {
      knowledgeSync.syncReportDeviationsKnowledge(projectId, snapshot, { root });
    } catch {
      // Passive KB sync must never fail report generation.
    }
    const candidateScope = { ...scope, complete: false, verdict: 'incomplete' as const, verdict_label: honestVerdictLabel('incomplete') };
    return {
      excel: xlsx,
      markdown,
      bugs,
      scope: candidateScope,
      verdict: candidateScope.verdict,
      coverage_metrics: candidateScope.metrics,
      blocked: candidateScope.blocked,
      unverified: candidateScope.unverified,
      unknown_scope: candidateScope.unknown_scope,
      outcome,
      cases: outcome.total,
      passed: outcome.passed,
      failed: outcome.failed,
      blocked_count: outcome.blocked,
      unverified_count: outcome.unverified,
      not_run: outcome.not_run,
      defer_verify: outcome.defer_verify,
      pass_rate: judged ? Math.round((outcome.passed / judged) * 10000) / 10000 : null,
      template_id: taskWorkbook.TEMPLATE_ID,
      validation: built.validation,
    };
  }

  const groups = taskReportData.logicalCases(snapshot);
  const outcome = summarizeSnapshotOutcome(snapshot);
  const counts: Record<StatusKey, number> = {
    NotRun: outcome.not_run,
    Pass: outcome.passed,
    Fail: outcome.failed,
    Blocked: outcome.blocked,
    Unverified: outcome.unverified,
  };
  if (counts.NotRun || counts.Blocked || counts.Unverified || unpublishedCount) {
    scope.complete = false;
  }
  scope.verdict = resolveScopeVerdict({
    complete: scope.complete,
    blockedCount: (scope.blocked?.count || 0) + (counts.Blocked || 0),
    failCount: counts.Fail,
  });
  scope.verdict_label = honestVerdictLabel(scope.verdict);
  const judged = counts.Pass + counts.Fail;
  const built = writeTask(snapshot, xlsx);
  try {
    knowledgeSync.syncReportDeviationsKnowledge(projectId, snapshot, { root });
  } catch {
    // Passive KB sync must never fail report generation.
  }
  const rows = groups.map((group) => {
    const last = group.items[group.items.length - 1];
    const row = last ? taskRow(last) : null;
    const status = group.conclusion_status || group.status || 'NotRun';
    const fields = _definition_fields(group.definition);
    return {
      id: fields.id,
      kind: fields.kind,
      title: fields.title,
      status_text: statusText(status),
      reason: row?.reason ?? '',
    };
  });
  const deviationRows: Array<[string, string, string, string, string, string]> = [];
  for (const group of groups) {
    const dev = taskWorkbookData.extractRequirementDeviation(group as unknown as Parameters<typeof taskWorkbookData.extractRequirementDeviation>[0]);
    if (!dev || dev.flagged !== true) continue;
    deviationRows.push([
      String(group.definition.id ?? ''),
      dev.req_id,
      dev.type,
      dev.requirement_expected,
      dev.observed_actual,
      dev.source,
    ]);
  }
  const snapSources = isRecord(snapshot.sources) ? snapshot.sources : null;
  const reconcile = isRecord(snapSources?.reconcile) ? snapSources.reconcile : null;
  for (const rawConflict of Array.isArray(reconcile?.conflicts) ? reconcile.conflicts : []) {
    if (!isRecord(rawConflict)) continue;
    const fieldId = String(rawConflict.field ?? rawConflict.id ?? '').trim();
    const property = String(rawConflict.property ?? '').trim();
    const valuesRec = isRecord(rawConflict.values) ? rawConflict.values : null;
    const reqVal = valuesRec && valuesRec.requirement !== undefined && valuesRec.requirement !== null
      ? String(valuesRec.requirement)
      : '';
    const observedParts = valuesRec
      ? Object.entries(valuesRec)
        .filter(([src, val]) => src !== 'requirement' && val !== undefined && val !== null)
        .map(([src, val]) => `${src}=${String(val)}`)
      : [];
    const message = String(rawConflict.message ?? '').trim();
    deviationRows.push([
      '',
      fieldId,
      'constraint_conflict',
      reqVal ? `${property ? `${property}: ` : ''}${reqVal}` : message,
      observedParts.length > 0 ? observedParts.join('; ') : message,
      'source_reconcile',
    ]);
  }
  const recGaps = isRecord(reconcile?.gaps) ? reconcile.gaps : null;
  for (const rawUnimpl of Array.isArray(recGaps?.unimplemented_requirements) ? recGaps.unimplemented_requirements : []) {
    if (!isRecord(rawUnimpl)) continue;
    deviationRows.push([
      '',
      String(rawUnimpl.id ?? rawUnimpl.req_id ?? ''),
      'unimplemented_requirement',
      String(rawUnimpl.title ?? ''),
      String(rawUnimpl.reason ?? ''),
      'source_reconcile',
    ]);
  }
  const mdCell = (val: unknown): string => String(val).replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
  const md = [
    `# ${info.name} 测试报告`,
    '',
    `- 被测地址：${info.base_url ?? ''}`,
    `- 生成时间：${localDisplayTime()}`,
    `- 覆盖结论：${scope.verdict_label}`,
    ...(scope.incomplete_ids.length ? [`- 缺少功能设计或断言的用例共 ${scope.incomplete_ids.length} 条，涉及 ${scope.incomplete_ids.join('、')}`] : []),
    ...(scope.counts ? [`- 已设计场景 ${scope.counts.scenarios_covered}/${scope.counts.scenarios_in_scope}，范围外 ${scope.counts.out_of_scope} 项`] : []),
    `- 用例 ${outcome.total} 条：通过 ${counts.Pass}，失败 ${counts.Fail}，受阻 ${counts.Blocked}，未验证 ${counts.Unverified}，未执行 ${counts.NotRun}${outcome.defer_verify ? `（含延后验真 ${outcome.defer_verify}）` : ''}`,
    `- 需求偏差：${outcome.requirement_deviation_count} 条 ｜ 产品缺陷：${outcome.product_bug_count} 条 ｜ 待修复：${outcome.needs_fix.length} 条`,
    judged
      ? `- 通过率：${((counts.Pass / judged) * 100).toFixed(1)}%（通过 ÷（通过 + 失败），未执行/受阻/未验证不计入）`
      : '- 通过率：未知（还没有可判定的结果）',
    ...(deviationRows.length
      ? [
        '',
        '## 需求偏差',
        '',
        '| 用例 | 需求ID | 偏差类型 | 需求预期 | 实际观测证据 | 来源 |',
        '| --- | --- | --- | --- | --- | --- |',
        ...deviationRows.map(([cid, reqId, type, expected, observed, source]) => (
          `| ${mdCell(cid || '—')} | ${mdCell(reqId)} | ${mdCell(type)} | ${mdCell(expected)} | ${mdCell(observed)} | ${mdCell(source)} |`
        )),
      ]
      : []),
    ...formatCoverageSummaryMarkdown(scope),
    '',
    '| 用例 | 类型 | 标题 | 最近结果 | 原因 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    md.push(`| ${r.id} | ${r.kind} | ${mdCell(r.title)} | ${r.status_text} | ${mdCell(r.reason)} |`);
  }
  writeFileSync(markdown, `${md.join('\n')}\n`, 'utf8');
  return {
    excel: xlsx,
    markdown,
    bugs,
    scope,
    verdict: scope.verdict,
    coverage_metrics: scope.metrics,
    blocked: scope.blocked,
    unverified: scope.unverified,
    unknown_scope: scope.unknown_scope,
    outcome,
    cases: outcome.total,
    passed: counts.Pass,
    failed: counts.Fail,
    blocked_count: counts.Blocked,
    unverified_count: counts.Unverified,
    not_run: counts.NotRun,
    defer_verify: outcome.defer_verify,
    pass_rate: judged ? Math.round((counts.Pass / judged) * 10000) / 10000 : null,
    template_id: taskWorkbook.TEMPLATE_ID,
    validation: built.validation,
  };
}

export function _definition_fields(caseObj: taskReportData.CaseDefinition): DefinitionFields {
  const kind = caseObj.kind || 'unknown';
  let steps: string[];
  let checks: string[];
  if (kind === 'ui') {
    const automation = caseObj.extensions?.automation || {};
    const actions = Array.isArray(automation.actions) ? automation.actions : [];
    const assertions = Array.isArray(automation.assertions) ? automation.assertions : [];
    steps = [
      `打开 ${String(automation.start_url ?? '')}`,
      ...actions.map((step) => (isRecord(step) && typeof step.name === 'string' ? step.name : ir.describe(step))),
    ];
    checks = [...actions, ...assertions]
      .filter((step) => isRecord(step) && 'assertion' in step)
      .map((step) => (isRecord(step) && typeof step.name === 'string' ? step.name : ir.describe(step)));
  } else if (kind === 'api') {
    steps = [`${String(caseObj.method ?? '')} ${String(caseObj.path ?? '')}`];
    checks = [JSON.stringify(caseObj.assertions || {})];
  } else if (kind === 'scenario') {
    const rawSteps = caseObj.steps ?? [];
    steps = typeof rawSteps === 'string'
      ? rawSteps.split(/\r?\n/)
      : Array.isArray(rawSteps) ? rawSteps.map((s) => String(s)) : [];
    const expected = caseObj.expected ?? '';
    checks = Array.isArray(expected) ? expected.map((s) => String(s)) : [String(expected)];
  } else {
    const turns = Array.isArray(caseObj.turns) ? caseObj.turns : [];
    steps = turns.map((turn) => (isRecord(turn) ? String(turn.question ?? '') : ''));
    checks = [JSON.stringify(caseObj.assertions || [])];
  }
  const kindLabels: Record<string, string> = { ui: '页面', api: '接口', native: '原生/对话', scenario: '设计场景' };
  return {
    id: caseObj.id,
    kind: kindLabels[kind] ?? '输入不可用',
    title: String(caseObj.title ?? caseObj.id),
    module: String(caseObj.module ?? ''),
    priority: String(caseObj.priority ?? ''),
    depends: projects.dependsOn(caseObj).join('、'),
    steps: steps.map((step, i) => `${i + 1}. ${step}`).join('\n'),
    checks: checks.join('\n'),
  };
}

function taskRow(item: taskReportData.ReportCaseItem): TaskCaseRow {
  const result: Partial<taskReportData.ResultRow> = item.result || {};
  const detail = (isRecord(result.detail) ? result.detail : {}) as Record<string, unknown>;
  let status = taskReportData.observationConclusionStatus(item);
  let note = item.note || '';
  if (result.status === 'Pass' && status === 'Unverified') note += ' 缺少独立断言或有效执行证据，降级为未验证。';
  const historical = (isRecord(item.historical_result) ? item.historical_result : {}) as Record<string, unknown>;
  if (historical.business_status === 'Fail' || historical.status === 'Fail') {
    status = 'Fail';
    note += ' 保留历史失败摘要；原始执行证据已删除。';
  }
  if (item.recording_result) {
    note += ` 录制观察：${JSON.stringify(item.recording_result)}`;
  }
  const fields = _definition_fields(item.definition);
  if (item.resolved_module && (!fields.module || fields.module === '未分组')) {
    fields.module = item.resolved_module;
  }
  let business = typeof detail.business_status === 'string' ? detail.business_status : 'Unverified';
  if ((status === 'Unverified' || !item.evidence_valid) && business !== 'Fail') business = 'Unverified';
  const reasonParts = [typeof result.reason === 'string' ? result.reason : '', note].filter(Boolean);
  const actualVal = result.actual ?? '';
  return {
    ...fields,
    status,
    status_text: statusText(status),
    reason: reasonParts.join('\n'),
    engine: String(result.engine ?? ''),
    ran_at: String(result.started_at ?? ''),
    ms: typeof result.duration_ms === 'number' || typeof result.duration_ms === 'string' ? result.duration_ms : '',
    run_id: item.run_id ?? '',
    business,
    scenarios: (item.scenario_ids || []).join('、'),
    round: typeof item.validation_round === 'number' || typeof item.validation_round === 'string' ? item.validation_round : '',
    actual: typeof actualVal === 'string' && actualVal ? actualVal : JSON.stringify(detail.assertions || []),
  };
}

type SheetLike = ReturnType<Workbook['create_sheet']>;

export function _append_cells(sheet: SheetLike, values: unknown[], longText: LongTextEntry[]): void {
  const clean: Array<string | number | boolean | null | undefined> = [];
  const extended: Array<[number, string]> = [];
  for (let idx = 0; idx < values.length; idx += 1) {
    const original = values[idx];
    const index = idx + 1;
    let value: unknown = Array.isArray(original) || isRecord(original) ? JSON.stringify(original) : original;
    if (typeof value === 'string') {
      value = value.replace(BAD_CHARS, '');
      if (typeof value === 'string' && value.length > 32000) {
        extended.push([index, value]);
        value = '';
      }
    }
    clean.push(value as string | number | boolean | null | undefined);
  }
  sheet.append(clean);
  for (const [index, value] of extended) {
    const reference = `${sheet.title}!R${sheet.max_row}C${index}`;
    const fragments = taskWorkbookData.textFragments(value);
    for (let part = 0; part < fragments.length; part += 1) {
      longText.push([reference, part + 1, fragments[part] ?? '']);
    }
    const c = sheet.cell(sheet.max_row, index, `全文见「长文本」：${reference}\n${value.slice(0, 1000)}`);
    c.data_type = 's';
    c.literalString = true;
  }
  for (const cell of sheet.row(sheet.max_row)) {
    if (typeof cell.value === 'string') {
      cell.data_type = 's';
      cell.literalString = true;
    }
  }
}

function tableValues(
  sheet: SheetLike,
  row: Record<string, unknown>,
  columns: ColumnSpec[],
  longText: LongTextEntry[],
): unknown[] {
  const values: unknown[] = [];
  const identityKeys = new Set(['id', 'case_id', 'run_id', 'display', 'original', 'version', 'ref', 'part']);
  for (let idx = 0; idx < columns.length; idx += 1) {
    const col = columns[idx];
    if (!col) continue;
    const [key, , width] = col;
    const index = idx + 1;
    const original = row[key] ?? '';
    let value: unknown = Array.isArray(original) || isRecord(original) ? JSON.stringify(original) : original;
    if (typeof value === 'string' && !identityKeys.has(key) && taskWorkbookData.displayLines(value, width) > 20) {
      const reference = `${sheet.title}!R${sheet.max_row + 1}C${index}`;
      const fragments = taskWorkbookData.textFragments(value);
      for (let part = 0; part < fragments.length; part += 1) {
        longText.push([reference, part + 1, fragments[part] ?? '']);
      }
      const previewLen = key === 'actual' ? 400 : 160;
      value = `${value.slice(0, previewLen)}\n全文见「长文本」：${reference}`;
    }
    values.push(value);
  }
  return values;
}

export function _table(
  book: Workbook,
  title: string,
  columns: ColumnSpec[],
  rows: Array<object>,
  longText: LongTextEntry[],
): SheetLike {
  const sheet = book.create_sheet(title);
  _append_cells(sheet, columns.map(([, label]) => label), longText);
  for (const row of rows) {
    _append_cells(sheet, tableValues(sheet, row as Record<string, unknown>, columns, longText), longText);
  }
  for (let idx = 0; idx < columns.length; idx += 1) {
    const col = columns[idx];
    if (!col) continue;
    const [, , width] = col;
    const cell = sheet.cell(1, idx + 1);
    cell.font = new Font({ name: '宋体', size: 11, color: 'FFFFFF', bold: true });
    cell.fill = new PatternFill('solid', '1C5CAB');
    const colDim = sheet.column_dimensions[cell.column_letter];
    if (colDim) colDim.width = width;
  }
  const align = new Alignment({ vertical: 'top', wrap_text: true });
  const bodyFont = new Font({ name: '宋体', size: 11 });
  for (let r = 1; r <= sheet.max_row; r += 1) {
    let height = 1;
    for (const cell of sheet.row(r)) {
      if (cell.row > 1) cell.font = bodyFont;
      cell.alignment = align;
      const col = columns[cell.column - 1];
      if (col) {
        height = Math.max(height, taskWorkbookData.displayLines(String(cell.value ?? ''), col[2]));
      }
    }
    const rowDim = sheet.row_dimensions[r];
    if (rowDim) rowDim.height = Math.min(409, Math.max(28, height * 16 + 8));
  }
  sheet.freeze_panes = 'B2';
  sheet.auto_filter.ref = sheet.dimensions;
  return sheet;
}

interface TurnRow {
  case_id: string;
  run_id: string;
  turn: unknown;
  question: unknown;
  answer: unknown;
  status: string;
  business: unknown;
  checks: unknown;
  performance: unknown;
  timings: unknown;
  judgement: unknown;
  reason: string;
}

function turnRows(snapshot: taskReportData.ReportSnapshot): TurnRow[] {
  const rows: TurnRow[] = [];
  for (const result of snapshot.results || []) {
    const detail = (isRecord(result.detail) ? result.detail : {}) as Record<string, unknown>;
    const turns = Array.isArray(detail.turns) ? detail.turns : [];
    for (const rawTurn of turns) {
      if (!isRecord(rawTurn)) continue;
      const turnStatus = String(rawTurn.status ?? '');
      rows.push({
        case_id: result.case_id,
        run_id: result.run_id,
        turn: rawTurn.turn,
        question: rawTurn.question,
        answer: rawTurn.answer,
        status: (STATUS as Record<string, string>)[turnStatus] ?? turnStatus,
        business: rawTurn.business_status,
        checks: rawTurn.assertions || [],
        performance: rawTurn.performance_assertions || [],
        timings: rawTurn.timings || {},
        judgement: rawTurn.judgement,
        reason: String(rawTurn.reason || ''),
      });
    }
  }
  return rows;
}

function addTaskSheets(
  book: Workbook,
  snapshot: taskReportData.ReportSnapshot,
  rows: TaskCaseRow[],
  longText: LongTextEntry[],
): void {
  const columns: ColumnSpec[] = [
    ...COLUMNS.map(([key, label, width]): ColumnSpec => [key, key === 'status_text' ? '本次结果' : label, width]),
    ['run_id', '运行标识', 26],
    ['business', '业务判断', 16],
    ['round', '验证轮次', 10],
    ['scenarios', '关联场景', 24],
    ['actual', '实际结果', 48],
  ];
  _table(book, '用例与结果', columns, rows, longText);

  const rowKey = (row: Partial<taskReportData.ResultRow>): string => `${row.run_id ?? ''}\0${row.case_id ?? ''}\0${row.id ?? ''}`;
  const byResult = new Map<string, taskReportData.ReportCaseItem>();
  for (const item of snapshot.cases || []) {
    if (item.result) byResult.set(rowKey(item.result), item);
  }
  const details = (snapshot.results || []).map((result) => {
    const item = byResult.get(rowKey(result)) ?? {
      definition: { id: result.case_id },
      result,
      evidence_valid: Boolean(result.evidence_valid),
    };
    const conclusion = taskReportData.observationConclusionStatus(item);
    return { ...result, status: statusText(conclusion) };
  });
  _table(book, '执行明细', [
    ['run_id', '运行标识', 26],
    ['case_id', '用例编号', 24],
    ['prerequisite', '自动前置', 10],
    ['status', '执行结果', 14],
    ['reason', '原因', 42],
    ['detail', '原始结果与证据引用', 90],
  ], details, longText);

  const turns = turnRows(snapshot);
  if (turns.length) {
    _table(book, '多轮对话', [
      ['case_id', '所属用例', 24],
      ['run_id', '运行标识', 26],
      ['turn', '轮次', 8],
      ['question', '提问', 42],
      ['answer', '实际回答', 55],
      ['status', '结果', 14],
      ['business', '业务判断', 16],
      ['checks', '独立预期与断言', 60],
      ['performance', '性能断言', 38],
      ['timings', '响应时延', 38],
      ['judgement', '独立语义判断', 60],
      ['reason', '原因', 42],
    ], turns, longText);
  }

  const facts: Array<{ key: string; value: unknown }> = Object.entries(snapshot.sources || {}).map(([key, value]) => ({ key, value }));
  for (const item of snapshot.cases || []) {
    facts.push({ key: `用例定义：${item.definition.id}`, value: item.definition });
  }
  _table(book, '来源与冻结定义', [
    ['key', '来源', 32],
    ['value', '内容或证据引用', 110],
  ], facts, longText);
}

export function _same_workbook(first: string | URL, second: string | URL): boolean {
  return sameWorkbook(String(first), String(second));
}

export function _stable_workbook(file: string | URL): void {
  stableWorkbook(String(file));
}

export function reportStage<T>(name: string, callback: () => T): T {
  try {
    return callback();
  } catch (error: unknown) {
    if (error && typeof error === 'object' && !('report_stage' in error)) {
      (error as StageTaggedError).report_stage = name;
    }
    throw error;
  }
}

export function _verify_task_workbook(
  file: string | URL,
  expected: TaskCaseRow[],
  functional: unknown[],
): Record<string, unknown> {
  const check = loadWorkbook(String(file));
  try {
    const sheet = check.getSheet('用例与结果');
    const actual: unknown[] = [];
    for (const row of sheet.iter_rows({ min_row: 2, max_col: 1, values_only: true })) {
      actual.push(row[0]);
    }
    const expIds = expected.map((r) => r.id);
    if (actual.length !== expIds.length || actual.some((v, i) => v !== expIds[i])) {
      throw new Error('生成后的 Excel 用例范围核验失败，未交付文件');
    }
    return { ...(taskWorkbook.verify(check as unknown as Parameters<typeof taskWorkbook.verify>[0], functional as unknown as Parameters<typeof taskWorkbook.verify>[1]) as Record<string, unknown>), execution_rows: actual.length };
  } finally {
    check.close();
  }
}

function buildCoverageOverviewRows(snapshot: taskReportData.ReportSnapshot): Array<[string, string | number]> {
  const rawCov = snapshot.coverage || snapshot.metadata?.coverage || taskReportData.evaluateSnapshotCoverage(snapshot);
  const cov = isRecord(rawCov) ? rawCov as CoverageData : null;
  if (!cov?.metrics) return [];
  const rows: Array<[string, string | number]> = [];
  for (const [key, label] of EIGHT_METRIC_LABELS) {
    const rate = cov.metrics[key] ?? null;
    rows.push([label, formatMetricRate(rate, cov.metric_details?.[key], '未知')]);
  }
  rows.push(['阻塞项数 (Blocked)', cov.blocked?.count ?? 0]);
  rows.push(['未验证项数 (Unverified)', cov.unverified?.count ?? 0]);
  rows.push(['未知范围项数 (Unknown Scope)', cov.unknown_scope?.count ?? 0]);
  rows.push(['范围外排除项数 (Excluded)', cov.excluded?.count ?? 0]);
  if (cov.gates?.completion?.verdict) {
    rows.push(['完整覆盖结论', honestVerdictLabel(cov.gates.completion.verdict)]);
  }
  return rows;
}

export interface WriteTaskResult {
  renderer: string;
  template_id: string;
  cases: number;
  execution_rows: number;
  validation: Record<string, unknown>;
}

export function writeTask(snapshot: taskReportData.ReportSnapshot, destination: string | URL): WriteTaskResult {
  const dest = String(destination);
  const book = new Workbook();
  book.remove(book.active);
  const longText: LongTextEntry[] = [];
  const rows = (snapshot.cases || []).map((item) => taskRow(item));
  const functional = taskWorkbook.render(
    book as unknown as Parameters<typeof taskWorkbook.render>[0],
    snapshot as unknown as Parameters<typeof taskWorkbook.render>[1],
    _append_cells as unknown as Parameters<typeof taskWorkbook.render>[2],
    _table as unknown as Parameters<typeof taskWorkbook.render>[3],
    longText,
  ) as unknown[];
  workbookOverview.render(book, snapshot, functional as Parameters<typeof workbookOverview.render>[2]);
  const summary = taskReportData.taskSummary(snapshot);
  const overviewEntries = [
    ['任务类型', snapshot.kind],
    ['任务标识', snapshot.task_id],
    ['项目', snapshot.project?.name],
    ['任务标题', snapshot.title],
    ['任务状态', snapshot.status],
    ['渲染模板', taskWorkbook.TEMPLATE_ID],
    ['执行观察行数', summary.execution_rows],
    ['冻结用例定义数', summary.cases],
    ['通过', summary.istqb.passed],
    ['失败', summary.istqb.failed],
    ['受阻', summary.istqb.blocked],
    ['未验证', summary.istqb.unverified ?? 0],
    ['未执行', summary.istqb.strictly_not_run ?? summary.counts.NotRun],
    ...buildCoverageOverviewRows(snapshot),
    ['范围与说明', snapshot.notes],
    ['任务元数据', snapshot.metadata],
    ['统计口径', '仅本任务冻结范围。主表每个原始用例及冻结定义一行；缺少独立断言证据的通过记录降级为未验证。'],
  ].map(([key, value]) => ({ key, value }));
  _table(book, '任务概览', [['key', '项目', 24], ['value', '内容', 100]], overviewEntries, longText);
  addTaskSheets(book, snapshot, rows, longText);
  if (longText.length) {
    _table(
      book,
      '长文本',
      [['ref', '原单元格', 38], ['part', '片段顺序', 12], ['text', '全文片段', 110]],
      longText.map(([ref, part, text]) => ({ ref, part, text })),
      [],
    );
  }
  const temporary = join(dirname(dest), `.${basename(dest)}.${hexId()}.tmp`);
  let validation: Record<string, unknown>;
  try {
    reportStage('workbook_write', () => {
      mkdirSync(dirname(dest), { recursive: true });
      book.save(temporary, { deterministic: true });
    });
    reportStage('workbook_sync', () => {
      fsyncFile(temporary);
    });
    validation = reportStage('workbook_validate', () => _verify_task_workbook(temporary, rows, functional));
    reportStage('workbook_replace', () => {
      if (!_same_workbook(temporary, dest)) {
        renameSync(temporary, dest);
      }
    });
  } finally {
    book.close();
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
  return {
    renderer: taskWorkbook.TEMPLATE_ID,
    template_id: taskWorkbook.TEMPLATE_ID,
    cases: functional.length,
    execution_rows: rows.length,
    validation: { workbook_readable: true, ...validation },
  };
}

function exportPaths(
  project: { name: string },
  caseIds: string[],
  organization: CaseOrganization,
): Record<string, string[]> {
  const nodes = new Map<string, FolderNode>((organization.folders || []).map((f) => [f.id, f]));
  const display: Record<string, string[]> = {};
  for (const identity of caseIds) {
    const assignments = organization.assignments || {};
    if (!Object.hasOwn(assignments, identity)) {
      throw new Error('导出范围的文件夹归属已变化，请刷新后重试');
    }
    let folderId: string | null | undefined = assignments[identity];
    const names: string[] = [];
    const visited = new Set<string>();
    while (folderId !== null && folderId !== undefined) {
      const node = nodes.get(folderId);
      if (visited.has(folderId) || !node) {
        throw new Error('导出的文件夹结构无效，请刷新后重试');
      }
      visited.add(folderId);
      names.push(node.name);
      folderId = node.parent_id;
    }
    display[identity] = names.length ? [project.name, ...names.reverse()] : [project.name, '【项目根目录用例】'];
  }
  return display;
}

export function exportCases(
  projectId: string,
  caseIds: string[],
  {
    organization = null,
    outFile = null,
    root = workspace(),
  }: { organization?: CaseOrganization | null; outFile?: string | null; root?: string } = {},
): WriteTaskResult & { excel: string; case_ids: string[] } {
  return withProjectLock(projectId, () => {
    const definitions = Object.fromEntries(
      (projects.cases(projectId, { root }) as taskReportData.CaseDefinition[]).map((c) => [c.id, c]),
    );
    const selected = [...new Set(caseIds)];
    if (selected.some((id) => !Object.hasOwn(definitions, id))) {
      throw new Error('导出范围包含已删除或归档的用例，请刷新后重试');
    }
    const selectedDefs = selected
      .map((id) => definitions[id])
      .filter((c): c is taskReportData.CaseDefinition => c !== undefined);
    const latest = latestResults(projectId, root, selectedDefs);
    const items: taskReportData.ReportCaseItem[] = [];
    const results: taskReportData.ResultRow[] = [];
    const runIds: string[] = [];
    for (const c of selectedDefs) {
      const item = taskReportData.currentCaseItem(projectId, c, latest[c.id] ?? null, { root });
      items.push(item);
      if (item.result) results.push(item.result);
      if (item.run_id) runIds.push(item.run_id);
    }
    const info = projects.get(projectId, { root }) as { id: string; name: string; base_url?: string };
    const folderExport = organization !== null;
    const org = (folderExport ? organization : caseFolders.listFolders(projectId)) as CaseOrganization;
    const displayPaths = exportPaths(info, selected, org);
    const identity = hexId('export-');
    const snapshot: taskReportData.ReportSnapshot = {
      schema: 1,
      kind: 'project_export',
      task_id: identity,
      project_id: projectId,
      project: { id: info.id, name: info.name, base_url: info.base_url ?? '', start_url: '' },
      title: folderExport ? '按文件夹导出测试用例' : '项目测试用例导出',
      status: 'Exported',
      session_id: '',
      run_ids: [...new Set(runIds)],
      cases: items,
      results,
      sources: { organization: org, report_business_paths: displayPaths },
      notes: ['仅导出所选范围的当前用例定义；包含从未执行的用例，不自动加入范围外的依赖，也不重新执行测试。'],
      metadata: { case_ids: selected, organization: org || {}, generated_at: now() },
    };
    const destination = outFile ?? join(projects.path(projectId, root), 'reports', `${identity}.xlsx`);
    const receipt = writeTask(snapshot, destination);
    return { ...receipt, excel: destination, case_ids: selected };
  }, root);
}

export const write_task = writeTask;
export const report_stage = reportStage;
export const _text = cleanText;
