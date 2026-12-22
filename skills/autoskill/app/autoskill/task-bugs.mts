// List observed issues from frozen task facts without turning execution blockers into product bugs.
import { isRecord, stableJson } from './files.mts';
import * as taskMarkdown from './task-markdown.mts';
import * as taskReportData from './task-report-data.mts';

export const KINDS = Object.freeze({
  requirement_deviation: '需求偏差（实现与需求不符）',
  business: '业务断言失败（待定位）',
  script_locator: '脚本或定位器问题（非产品缺陷）',
  execution: '执行或环境阻塞（非产品缺陷）',
  unverified: '失败记录（证据待核验）',
  recording: '录制时的问题线索',
  historical: '历史失败（执行证据已删除）',
});

type BugKind = keyof typeof KINDS;

interface ResultDetail extends Record<string, unknown> {
  business_status?: unknown;
  assertions?: unknown;
  performance_assertions?: unknown;
  turns?: unknown;
  attempts?: unknown;
  screenshots?: unknown;
}

interface CaseResult extends Record<string, unknown> {
  status?: unknown;
  business_status?: unknown;
  category?: unknown;
  reason?: unknown;
  actual?: unknown;
  detail?: ResultDetail;
  screenshots?: unknown;
}

interface CaseObservationItem extends Record<string, unknown> {
  run_id?: unknown;
  result?: CaseResult | null;
  historical_result?: CaseResult | null;
  recording_result?: CaseResult | null;
  evidence_valid?: unknown;
  manual_mark?: unknown;
  note?: unknown;
}

interface BugObservation {
  run_id: unknown;
  status: unknown;
  reason: unknown;
  actual: unknown;
  checks: Record<string, unknown>[];
  evidence_valid: boolean;
  category: unknown;
  screenshots: unknown[];
  attempts: Record<string, unknown>[];
}

interface RequirementDeviationMeta extends Record<string, unknown> {
  flagged?: unknown;
  type?: unknown;
  req_id?: unknown;
  requirement_expected?: unknown;
  observed_actual?: unknown;
  evidence_ref?: unknown;
  source?: unknown;
}

interface ObservedIssue {
  id: string;
  case_id: unknown;
  title: unknown;
  definition_hash: unknown;
  definition: Record<string, unknown>;
  kinds: BugKind[];
  resolved: boolean;
  is_product_bug: boolean;
  is_deviation: boolean;
  deviation: RequirementDeviationMeta | null;
  final_status: string;
  observations: BugObservation[];
  run_ids: unknown[];
  verdicts: string[];
}

interface BugSummary {
  issues: number;
  non_bug_issues: number;
  resolved_issues: number;
  total_observed_issues: number;
  counts: Record<string, number>;
}

interface RenderOptions {
  excelLink?: string | null;
  excel_link?: string | null;
}

interface TaskSnapshot extends Record<string, unknown> {
  status?: string;
  kind?: string;
  project_id?: unknown;
  task_id?: unknown;
  project?: { name?: unknown } | null;
  metadata?: Record<string, unknown> | null;
}

interface LogicalCaseGroup {
  definition: Record<string, unknown>;
  definition_hash: unknown;
  final_status: string;
  status: string;
  run_ids: unknown[];
  items: CaseObservationItem[];
}

const SCRIPT_LOCATOR_CATEGORIES = new Set(['locator_not_found', 'entry_not_found', 'missing_variable', 'script_locator']);
const SCRIPT_LOCATOR_REASON_RE = /\bSyntaxError\b|is not a valid selector|invalid selector|querySelector(?:All)?.*failed|shadow.*(?:SyntaxError|selector)/i;
const EXECUTION_CATEGORIES = new Set(['timeout', 'environment', 'missing_secret', 'unauthorized_origin', 'blocked']);
const PRODUCT_BUG_KINDS = new Set<BugKind>(['business', 'unverified', 'recording', 'historical']);

const LABELS_MAP: Record<string, string> = taskMarkdown.LABELS;

function extractRequirementDeviation(item: CaseObservationItem | null | undefined, definition?: Record<string, unknown> | null): RequirementDeviationMeta | null {
  const def = definition ?? (isRecord(item?.definition) ? item.definition : null);
  const ext = def && isRecord(def.extensions) ? def.extensions : null;
  const candidate = (ext && isRecord(ext.requirement_deviation) ? ext.requirement_deviation : null)
    ?? (isRecord(item?.requirement_deviation) ? item.requirement_deviation : null);
  return candidate && candidate.flagged === true ? (candidate as RequirementDeviationMeta) : null;
}

function classify(item: CaseObservationItem): BugKind | null {
  if (extractRequirementDeviation(item)) return 'requirement_deviation';
  const result = item.result || {};
  const historical = item.historical_result || {};
  if (historical.status === 'Fail' || historical.business_status === 'Fail') return 'historical';
  const category = String(result.category || '').trim();
  const reasonText = String(result.reason || item.note || '');
  if (SCRIPT_LOCATOR_CATEGORIES.has(category) || SCRIPT_LOCATOR_REASON_RE.test(reasonText)) return 'script_locator';
  if (EXECUTION_CATEGORIES.has(category) || result.status === 'Blocked') return 'execution';
  const business = result.detail?.business_status;
  if (item.result && taskReportData.observationVerdict(item as unknown as Parameters<typeof taskReportData.observationVerdict>[0]) === 'Fail') {
    if (!item.evidence_valid) return 'unverified';
    return business === 'Fail' || category === 'assertion_failed' || item.manual_mark ? 'business' : 'execution';
  }
  const def = isRecord(item.definition) ? item.definition : null;
  const defExt = def && isRecord(def.extensions) ? def.extensions : null;
  const recResult = (isRecord(item.recording_result) ? item.recording_result : null)
    ?? (defExt && isRecord(defExt.recording_result) ? defExt.recording_result : null);
  return recResult?.status === 'Fail' ? 'recording' : null;
}

function listEntries(detail: Record<string, unknown> | null | undefined, key: string): unknown[] {
  const value = detail?.[key];
  return Array.isArray(value) ? value : [];
}

function failedChecks(detail: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (const key of ['assertions', 'performance_assertions']) {
    for (const check of listEntries(detail, key)) {
      if (isRecord(check) && check.passed === false) found.push(check);
    }
  }
  for (const key of ['turns', 'attempts']) {
    for (const item of listEntries(detail, key)) {
      if (isRecord(item)) {
        const target = isRecord(item.outcome) ? item.outcome : item;
        found.push(...failedChecks(target));
      }
    }
  }
  const unique = new Map<string, Record<string, unknown>>();
  for (const check of found) {
    unique.set(stableJson(check), check);
  }
  return [...unique.values()];
}

function buildObservation(item: CaseObservationItem, kind: BugKind): BugObservation {
  const preferred = kind === 'historical' ? 'historical_result' : kind === 'recording' ? 'recording_result' : 'result';
  const result = (item[preferred] || {}) as CaseResult;
  const detail = (result.detail || result) as ResultDetail;
  const checks = failedChecks(detail);
  const screenshots = detail.screenshots || result.screenshots || [];
  return {
    run_id: item.run_id,
    status: result.status,
    reason: result.reason || item.note,
    actual: result.actual,
    checks,
    evidence_valid: Boolean(item.evidence_valid),
    category: result.category,
    screenshots: Array.isArray(screenshots) ? screenshots : [screenshots],
    attempts: listEntries(detail, 'attempts').filter((a): a is Record<string, unknown> => isRecord(a)),
  };
}

export function issues(snapshot: TaskSnapshot): ObservedIssue[] {
  const found: ObservedIssue[] = [];
  for (const group of taskReportData.logicalCases(snapshot as unknown as Parameters<typeof taskReportData.logicalCases>[0]) as unknown as LogicalCaseGroup[]) {
    const failing: Array<[CaseObservationItem, BugKind]> = [];
    for (const item of group.items) {
      const kind = classify(item) || (!item.result && snapshot.status === 'Blocked' ? 'execution' : null);
      if (kind) failing.push([item, kind]);
    }
    if (!failing.length) continue;
    const kinds = [...new Set(failing.map(([, k]) => k))];
    const deviation = extractRequirementDeviation(null, group.definition)
      ?? failing.map(([item]) => extractRequirementDeviation(item, group.definition)).find((d) => d !== null)
      ?? null;
    const isDeviation = kinds.includes('requirement_deviation') || deviation !== null;
    const resolved = !isDeviation && group.final_status === 'Pass';
    const isProductBug = !resolved && !isDeviation && kinds.some((k) => PRODUCT_BUG_KINDS.has(k));
    found.push({
      id: `BUG-${String(found.length + 1).padStart(3, '0')}`,
      case_id: group.definition.id,
      title: group.definition.title,
      definition_hash: group.definition_hash,
      definition: group.definition,
      kinds,
      resolved,
      is_product_bug: isProductBug,
      is_deviation: isDeviation,
      deviation,
      final_status: isDeviation ? 'Fail' : group.final_status,
      observations: failing.map(([item, kind]) => buildObservation(item, kind)),
      run_ids: group.run_ids,
      verdicts: group.items.map((item) => taskReportData.observationVerdict(item as unknown as Parameters<typeof taskReportData.observationVerdict>[0])),
    });
  }
  return found;
}

function issueExpected(issue: ObservedIssue, checks: Record<string, unknown>[]): unknown {
  const declared = checks.map((c) => ({ 检查: c.name ?? '未命名检查', 预期: c.expected ?? '未记录' }));
  if (declared.length) return declared;
  const definition = issue.definition;
  for (const key of ['expected', 'assertions']) {
    if (key in definition) return definition[key];
  }
  return '未记录独立预期；不能从实际结果反推预期';
}

function issueReproduction(issue: ObservedIssue): string {
  const definition = issue.definition;
  if (definition.method && definition.path) {
    return `${definition.method} ${definition.path}；参数及前置条件见同轮 Excel 中的冻结定义`;
  }
  return '按同轮 Excel 中本用例版本的步骤、前置条件和对话轮次复现；未提供的步骤不能由运行状态补造';
}

function valueString(value: unknown): string {
  return Array.isArray(value) || isRecord(value) ? JSON.stringify(value) : String(value);
}

function formatText(value: unknown, limit = 600): string {
  if (value === null || value === undefined || value === '') return '未记录';
  const original = valueString(value);
  const shown = taskMarkdown._text(original, limit);
  return shown + (original.length > limit ? '（完整内容见同轮 Excel）' : '');
}

function issueLines(issue: ObservedIssue): string[] {
  const checks = issue.observations.flatMap((o) => o.checks);
  const reasons = [...new Set(issue.observations.filter((i) => i.reason).map((i) => String(i.reason)))];
  let actual: unknown[] = checks.map((c) => ({ 检查: c.name ?? '未命名检查', 实际: c.actual ?? '未记录' }));
  if (!actual.length) {
    actual = issue.observations.filter((i) => i.actual !== null && i.actual !== undefined).map((i) => i.actual);
  }
  const dev = issue.deviation;
  const devExpected = typeof dev?.requirement_expected === 'string' && dev.requirement_expected.trim()
    ? dev.requirement_expected
    : null;
  const devActual = typeof dev?.observed_actual === 'string' && dev.observed_actual.trim()
    ? dev.observed_actual
    : null;
  const lines = [
    '',
    `## ${issue.id} · ${formatText(issue.title, 160)}`,
    '',
    `- 类型：${issue.kinds.map((k) => KINDS[k]).join('、')}`,
    `- 用例：${formatText(issue.case_id)}；冻结定义 SHA-256：${String(issue.definition_hash)}`,
    ...(dev
      ? [
          `- 需求偏差：${formatText(dev.req_id)}（${formatText(dev.type)}；来源：${formatText(dev.source)}）`,
          `- 需求预期：${formatText(devExpected ?? issueExpected(issue, checks))}`,
          `- 实际观测证据：${formatText(devActual ?? (actual.length ? actual : (reasons.length ? reasons : '未记录')))}${dev.evidence_ref ? `（证据引用：${formatText(dev.evidence_ref)}）` : ''}`,
        ]
      : []),
    `- 问题摘要：${formatText(reasons.join('；') || '失败检查见下方预期与实际；根因尚未定位')}`,
    `- 预期：${formatText(devExpected ?? issueExpected(issue, checks))}`,
    `- 实际：${formatText(devActual ?? (actual.length ? actual : (reasons.length ? reasons : '未记录')))}`,
    `- 复现线索：${formatText(issueReproduction(issue))}`,
    `- 执行历史：${issue.verdicts.map((v) => LABELS_MAP[v] ?? v).join(' → ')}`,
    `- 证据：运行 ${formatText(issue.run_ids.join('、'))}；详细步骤、检查和结果见同轮 Excel 的功能测试用例`,
  ];
  const screenshots = [...new Set(issue.observations.flatMap((i) => i.screenshots.map((p) => String(p))))];
  if (screenshots.length) lines.push(`- 截图引用：${formatText(screenshots.join('、'))}`);
  if (issue.final_status === 'Pass') lines.push('- 后续复测：通过；本轮此前失败仍保留');
  return lines;
}

export function render(snapshot: TaskSnapshot, { excelLink = null, excel_link = null }: RenderOptions = {}): [string, BugSummary] {
  const link = excelLink ?? excel_link ?? '';
  const summary = taskReportData.taskSummary(snapshot as unknown as Parameters<typeof taskReportData.taskSummary>[0]) as {
    istqb: { total: number; executed: number; passed: number; failed: number; blocked: number; not_run: number; conclusion: string };
    account?: string;
    environment: string[];
    cases: number;
    execution_rows: number;
  };
  const stats = summary.istqb;
  const found = issues(snapshot);
  const deviationIssues = found.filter((issue) => !issue.resolved && issue.is_deviation);
  const productBugs = found.filter((issue) => !issue.is_deviation && issue.is_product_bug);
  const locatorIssues = found.filter((issue) => !issue.resolved && !issue.is_deviation && !issue.is_product_bug && issue.kinds.includes('script_locator'));
  const nonBugIssues = found.filter((issue) => !issue.resolved && !issue.is_deviation && !issue.is_product_bug && !issue.kinds.includes('script_locator'));
  const resolvedIssues = found.filter((issue) => issue.resolved);
  const counts: Record<string, number> = {};
  for (const kind of Object.keys(KINDS) as BugKind[]) {
    counts[kind] = found.filter((issue) => !issue.resolved && issue.kinds.includes(kind)).length;
  }
  const project = snapshot.project || {};
  const metadata = snapshot.metadata || {};
  const accountText = summary.account || '未指定/免登录';
  const lines = [
    '# Bug 清单',
    '',
    `- 项目：${formatText(project.name || snapshot.project_id)}`,
    `- 任务：${formatText(snapshot.task_id)}；轮次：${taskMarkdown._rounds(snapshot as unknown as Parameters<typeof taskMarkdown._rounds>[0])}`,
    `- 时间：${formatText(taskMarkdown.localTime(metadata.finished_at || metadata.updated_at || metadata.created_at))}`,
    `- 环境：${formatText(summary.environment.join('；'))}`,
    `- 账号：${formatText(accountText, 120)}`,
    `- 任务状态：${formatText(LABELS_MAP[snapshot.status ?? ''] ?? snapshot.status)}`,
    `- 结论：${formatText(stats.conclusion, 120)}`,
    `- 任务说明：${formatText(metadata.reason)}`,
    '',
    `总用例 ${stats.total} ｜ 本次执行 ${stats.executed} ｜ 通过 ${stats.passed} ｜ 失败 ${stats.failed} ｜ 受阻 ${stats.blocked} ｜ 未执行 ${stats.not_run}`,
    '',
    '| 分类 | 涉及用例版本数 |',
    '| --- | ---: |',
  ];
  for (const [kind, label] of Object.entries(KINDS)) {
    lines.push(`| ${label} | ${counts[kind]} |`);
  }
  lines.push(
    '',
    `本轮共 ${summary.cases} 个用例版本、${summary.execution_rows} 条结果；问题按用例版本归组，不表示同一根因。`,
    '问题类型区分业务断言、执行环境和录制观察。',
  );
  if (!deviationIssues.length && !productBugs.length && !locatorIssues.length && !nonBugIssues.length && !resolvedIssues.length) {
    lines.push('本轮没有记录到可列出的失败或阻塞问题；这不等于全部需求均已验证。');
  }
  if (deviationIssues.length) {
    lines.push('', `## 需求偏差（${deviationIssues.length} 条）`);
    for (const issue of deviationIssues) {
      lines.push(...issueLines(issue));
    }
  }
  if (productBugs.length) {
    lines.push('', `## 产品缺陷候选（${productBugs.length} 条）`);
    for (const issue of productBugs) {
      lines.push(...issueLines(issue));
    }
  } else if (deviationIssues.length || locatorIssues.length || nonBugIssues.length || resolvedIssues.length) {
    lines.push('', '本轮未发现未决产品缺陷候选；需求偏差、脚本/环境问题与已复测通过的历史记录见下方分区。');
  }
  if (locatorIssues.length) {
    lines.push('', `## 脚本/定位器问题（非产品缺陷，${locatorIssues.length} 条）`);
    for (const issue of locatorIssues) {
      lines.push(...issueLines(issue));
    }
  }
  if (nonBugIssues.length && snapshot.kind === 'project') {
    // In a delivery the bug list holds product defects only; cases that do not replay are ours to fix and sit in the report.
    lines.push('', `另有 ${nonBugIssues.length} 条用例没通过回放，属于用例、数据或环境问题，不是产品缺陷：见测试报告的「待修复用例」。`);
  } else if (nonBugIssues.length) {
    lines.push('', `## 非产品缺陷（环境阻塞，${nonBugIssues.length} 条）`);
    for (const issue of nonBugIssues) {
      lines.push(...issueLines(issue));
    }
  }
  if (resolvedIssues.length) {
    lines.push('', `## 已复测通过（历史失败记录，${resolvedIssues.length} 条）`);
    for (const issue of resolvedIssues) {
      lines.push(...issueLines(issue));
    }
  }
  const incomplete = (taskReportData.logicalCases(snapshot as unknown as Parameters<typeof taskReportData.logicalCases>[0]) as unknown as LogicalCaseGroup[]).filter((g) => g.status === 'NotRun');
  if (incomplete.length) {
    lines.push('', '## 未执行用例', '', '| 用例 | 状态 | 说明 |', '| --- | --- | --- |');
    for (const group of incomplete) {
      const reasons = [...new Set(group.items.map((item) => String(item.note || item.result?.reason || '')))];
      lines.push(`| ${formatText(group.definition.id)} | ${LABELS_MAP[group.status] ?? group.status} | ${formatText(reasons.join('；'))} |`);
    }
  }
  lines.push('', `[查看同轮 Excel 与完整证据引用](${link})`, '');
  return [lines.join('\n'), {
    issues: productBugs.length + deviationIssues.length,
    non_bug_issues: locatorIssues.length + nonBugIssues.length,
    resolved_issues: resolvedIssues.length,
    total_observed_issues: found.length,
    counts,
  }];
}

export function writeTask(snapshot: TaskSnapshot, destination: string, options: RenderOptions = {}) {
  const [text, summary] = render(snapshot, options);
  taskMarkdown.writeText(destination, text);
  return {
    bugs_validation: { bugs_readable: true },
    bugs_count: summary.issues,
    non_bug_issues_count: summary.non_bug_issues,
    resolved_issues_count: summary.resolved_issues,
    bugs_counts: summary.counts,
  };
}

export const write_task = writeTask;
