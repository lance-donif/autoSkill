// Red-Team Adversarial QA Depth Audit: scores per-page test suite depth across 5 senior-QA dimensions,
// cross-checks against inventory risk_profile obligations (dialog dismiss, disabled/fieldset, iframe isolation),
// and emits structured high_value_missing_gaps to drive Round-2 self-healing to 100/100.

import { textOrEmpty } from '../core/text.mts';
import { findReadabilityIssues } from '../case-document.mts';
import { isRecord } from '../files.mts';
import { getPageInventoryProfile } from '../inventory/batch-scanner.mts';
import { normalizeRoutePattern } from '../inventory/deduplicate.mts';
import { workspace } from '../paths.mts';
import { evaluateEffectiveUiCase } from './effective-test-gate.mts';

export const QA_DEPTH_DIMENSIONS = Object.freeze({
  MAIN_FLOW: 'main_flow',
  NEGATIVE_OR_REJECTION: 'negative_or_rejection',
  BOUNDARY_OR_DISABLED: 'boundary_or_disabled',
  DIALOG_CANCEL_OR_BRANCH: 'dialog_cancel_or_branch',
  DUAL_ASSERTION_DEPTH: 'dual_assertion_depth',
});

const INTERACTIVE_ACTION_SET = new Set([
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'click',
  'dblclick',
  'drag',
  'press',
  'upload',
  'dialog',
  'hover',
  'captcha',
]);

const POSITIVE_ASSERTION_SET = new Set([
  'contains',
  'equals',
  'visible',
  'value',
  'checked',
  'enabled',
  'url_contains',
  'url_equals',
  'count',
  'min_count',
  'appears',
  'changed',
  'transition',
  'persisted',
  'delta',
]);

const NEGATIVE_ASSERTION_SET = new Set([
  'not_contains',
  'hidden',
  'disabled',
  'disappears',
  'not_visible',
  'attribute',
]);

const NEGATED_HAPPY_PROSE_RE =
  /(?:(?:没有|未出现|无)(?:任何|明显|异常|错误|报错|故障|失败){1,3}(?:提示|信息|弹层|告警)?|未(?:报错|异常|出错|失败)|(?:no|without)\s+(?:error|errors|failure|failures|exception|exceptions)\b)/gi;

function stripNegatedProse(text: string): string {
  return text.replace(NEGATED_HAPPY_PROSE_RE, ' ');
}

const NEGATIVE_PROSE_RE =
  /(?:非法|无效|(?<!无|未)错误|(?<!无|未)报错|(?<!无|未)故障|拦截|拒绝|失败|(?<!无|未)异常|越界|格式不对|必填|为空|空值|负例|负向|invalid|reject|error|fail|empty|missing)/i;
const BOUNDARY_PROSE_RE =
  /(?:边界|禁用|只读|不可编辑|不可点|隐藏|不可见|显隐|多选|组合|极值|跨\s*iframe|嵌套|合并单元格|disabled|readonly|hidden|boundary|edge|multiple|iframe|colspan|fieldset)/i;
const DIALOG_CANCEL_PROSE_RE =
  /(?:dismiss|拒绝弹窗|弹窗取消|确认框取消|输入框取消|取消确认|(?:alert|confirm|prompt|dialog|弹窗|确认框|输入框).{0,8}(?:取消|关闭|cancel)|(?:取消|关闭|cancel).{0,8}(?:alert|confirm|prompt|dialog|弹窗|确认框|输入框))/i;
const IFRAME_PROSE_RE = /(?:iframe|内嵌|子框架|跨框架|frame)/i;
const DIALOG_PAGE_RE = /(?:alert|confirm|prompt|dialog|弹窗)/i;

interface QaDepthDimensionScore {
  score: number;
  max: number;
  met: boolean;
}

interface QaDepthGap {
  priority: string;
  route_pattern: string;
  dimension: string;
  gap_type: string;
  reason: string;
  recommended_case_idea: string;
}

interface QaDepthAdvisory {
  level: string;
  route_pattern: string;
  code: string;
  message: string;
}

interface AutomationStats {
  startUrl: string;
  interactiveCount: number;
  assertionCount: number;
  totalEffectiveOps: number;
  dialogResponses: string[];
  hasFrameAction: boolean;
  hasPositiveAssertion: boolean;
  hasNegativeAssertion: boolean;
  hasUrlAssertion: boolean;
  hasLandingContentAssertion: boolean;
}

export interface CaseSignals extends AutomationStats {
  case_id: string;
  title: string;
  hasDialogDismiss: boolean;
  hasDialogAccept: boolean;
  hasIframeCoverage: boolean;
  isNegative: boolean;
  isBoundaryOrDisabled: boolean;
  isHighValueNegativeOrEdge: boolean;
}

export interface PageDepthAudit {
  route_pattern: string;
  page_kind: string;
  case_count: number;
  min_cases_required: number;
  max_cases_recommended?: number;
  avg_ops: number;
  score: number;
  passed: boolean;
  dimensions: Record<string, QaDepthDimensionScore>;
  missing_gaps: QaDepthGap[];
  advisories?: QaDepthAdvisory[];
  case_ids: string[];
}

export interface ProjectQaDepthAuditOptions {
  projectId?: string;
  inventory?: unknown;
  cases?: unknown;
  root?: string;
  targetThreshold?: number;
}

export interface ProjectQaDepthAuditResult {
  overall_score: number;
  threshold: number;
  passed: boolean;
  summary: {
    total_cases: number;
    pages_total: number;
    pages_covered: number;
    pages_passed: number;
    negative_boundary_cases: number;
    negative_boundary_ratio: number;
    avg_actions_and_assertions: number;
    dual_gate_warnings: number;
    high_value_missing_count: number;
  };
  pages: PageDepthAudit[];
  high_value_missing_gaps: QaDepthGap[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function cleanText(value: unknown): string {
  return textOrEmpty(value).replace(/\s+/g, ' ').trim();
}

function normLower(value: unknown): string {
  return cleanText(value).toLowerCase();
}

function getNestedRecord(obj: unknown, key: string): Record<string, unknown> | null {
  if (!isPlainRecord(obj)) return null;
  const val = obj[key];
  return isPlainRecord(val) ? val : null;
}

function caseBlob(caseObj: Record<string, unknown>): string {
  const ext = getNestedRecord(caseObj, 'extensions');
  const doc = getNestedRecord(ext, 'test_case_document') ?? {};
  const steps = Array.isArray(doc.steps)
    ? doc.steps.join(' ')
    : (Array.isArray(caseObj.steps) ? caseObj.steps.join(' ') : textOrEmpty(doc.steps ?? caseObj.steps));
  const expected = Array.isArray(doc.expected)
    ? doc.expected.join(' ')
    : textOrEmpty(doc.expected ?? caseObj.expected);
  const tags = Array.isArray(caseObj.tags) ? caseObj.tags.join(' ') : '';
  return cleanText([caseObj.title, doc.description, steps, expected, tags].filter(Boolean).join(' '));
}

function extractAutomationStats(caseObj: Record<string, unknown>): AutomationStats {
  const ext = getNestedRecord(caseObj, 'extensions');
  const auto = getNestedRecord(ext, 'automation') ?? {};
  const rawActions = Array.isArray(auto.actions) ? auto.actions.filter(isPlainRecord) : [];
  const rawAssertions = Array.isArray(auto.assertions) ? auto.assertions.filter(isPlainRecord) : [];
  const interactiveActions = rawActions.filter((step) => INTERACTIVE_ACTION_SET.has(normLower(step.action)));
  const inlineAssertions = rawActions.filter((step) => Object.hasOwn(step, 'assertion') && cleanText(step.assertion));
  const assertions = [...inlineAssertions, ...rawAssertions];

  const dialogResponses = rawActions
    .filter((step) => normLower(step.action) === 'dialog')
    .map((step) => normLower(step.response || step.value || 'accept'));

  const hasFrameAction = rawActions.some((step) =>
    ['frame_enter', 'frame_exit'].includes(normLower(step.action)) || Boolean(step.frame || step.frame_selector),
  );

  let hasPositiveAssertion = false;
  let hasNegativeAssertion = false;
  let hasUrlAssertion = false;
  let hasLandingContentAssertion = false;
  for (const asrt of assertions) {
    const kind = normLower(asrt.assertion);
    if (kind === 'url_contains' || kind === 'url_equals') {
      hasUrlAssertion = true;
    }
    if (['contains', 'equals', 'visible', 'text'].includes(kind)) {
      hasLandingContentAssertion = true;
    }
    if (NEGATIVE_ASSERTION_SET.has(kind)) {
      hasNegativeAssertion = true;
    } else if (kind === 'checked') {
      hasPositiveAssertion = true;
    } else if (POSITIVE_ASSERTION_SET.has(kind)) {
      hasPositiveAssertion = true;
    }
  }

  return {
    startUrl: cleanText(auto.start_url),
    interactiveCount: interactiveActions.length,
    assertionCount: assertions.length,
    totalEffectiveOps: interactiveActions.length + assertions.length,
    dialogResponses,
    hasFrameAction,
    hasPositiveAssertion,
    hasNegativeAssertion,
    hasUrlAssertion,
    hasLandingContentAssertion,
  };
}

export function classifyCaseSignals(caseObj: unknown): CaseSignals {
  const rec = isPlainRecord(caseObj) ? caseObj : {};
  const blob = caseBlob(rec);
  const stats = extractAutomationStats(rec);
  const ext = getNestedRecord(rec, 'extensions');
  const auto = getNestedRecord(ext, 'automation');
  const autoAssertions = auto && Array.isArray(auto.assertions) ? auto.assertions : [];
  const hasDialogDismiss = stats.dialogResponses.includes('dismiss') || DIALOG_CANCEL_PROSE_RE.test(blob);
  const hasDialogAccept = stats.dialogResponses.includes('accept');
  const hasIframeCoverage = stats.hasFrameAction || IFRAME_PROSE_RE.test(blob);
  const isNegative =
    NEGATIVE_PROSE_RE.test(stripNegatedProse(blob))
    || hasDialogDismiss
    || (stats.hasNegativeAssertion && /(?:拦截|拒绝|未跳转|停留|不提交|禁用|disabled)/i.test(blob));
  const isBoundaryOrDisabled =
    BOUNDARY_PROSE_RE.test(blob)
    || autoAssertions.some(
      (a) => isPlainRecord(a) && ['disabled', 'hidden', 'attribute'].includes(normLower(a.assertion)),
    );
  const isHighValueNegativeOrEdge = isNegative || isBoundaryOrDisabled || hasDialogDismiss;

  return {
    case_id: cleanText(rec.id || rec.case_id || 'TC-UI'),
    title: cleanText(rec.title || ''),
    ...stats,
    hasDialogDismiss,
    hasDialogAccept,
    hasIframeCoverage,
    isNegative,
    isBoundaryOrDisabled,
    isHighValueNegativeOrEdge,
  };
}

function getPageRiskTags(pageProfile: unknown, inventoryPage: unknown): Set<string> {
  const profileRisk = getNestedRecord(pageProfile, 'risk_profile');
  const invMeta = getNestedRecord(inventoryPage, 'metadata');
  const invRisk = getNestedRecord(invMeta, 'risk_profile');
  const tags = [
    ...(profileRisk && Array.isArray(profileRisk.risk_tags) ? profileRisk.risk_tags : []),
    ...(invRisk && Array.isArray(invRisk.risk_tags) ? invRisk.risk_tags : []),
  ].filter((t): t is string => typeof t === 'string');
  return new Set(tags);
}

function isStaticPageKind(routePattern: string, pageProfile: unknown, inventoryPage: unknown): boolean {
  const profileRec = isPlainRecord(pageProfile) ? pageProfile : null;
  const invMeta = getNestedRecord(inventoryPage, 'metadata');
  const profileKind = cleanText(profileRec?.interaction_profile || invMeta?.interaction_profile || '');
  if (profileKind === 'static_display' || profileKind === 'static_or_blank') return true;
  if (profileKind === 'form_workflow' || profileKind === 'stateful_widget') return false;
  if (/tables\.html/i.test(routePattern)) return true;
  const controls = profileRec && Array.isArray(profileRec.controls) ? profileRec.controls.filter(isPlainRecord) : [];
  const activeControls = controls.filter((c) => !c.in_global_nav && c.control_kind !== 'display');
  return controls.length > 0 && activeControls.length === 0;
}

function isDialogHeavyPage(
  routePattern: string,
  inventoryPage: unknown,
  signals: CaseSignals[],
  riskTags: Set<string>,
  pageProfile: unknown = null,
): boolean {
  if (riskTags.has('has_native_dialog')) return true;
  const invRec = isPlainRecord(inventoryPage) ? inventoryPage : null;
  const invMeta = getNestedRecord(invRec, 'metadata');
  const htmlAst = getNestedRecord(pageProfile, 'html_ast') ?? getNestedRecord(invMeta, 'html_ast');
  if (htmlAst && htmlAst.has_window_dialog_api === false && !signals.some((s) => s.dialogResponses.length > 0)) {
    return false;
  }
  if (DIALOG_PAGE_RE.test(routePattern)) return true;
  if (DIALOG_PAGE_RE.test(cleanText(invRec?.title))) return true;
  return signals.some((s) => s.dialogResponses.length > 0);
}

function evaluateStaticPageDepth(
  routePattern: string,
  signals: CaseSignals[],
  riskTags: Set<string> = new Set(),
): PageDepthAudit {
  const requiresBoundary = riskTags.has('has_static_table_structure') || /tables\.html/i.test(routePattern);
  const caseCount = signals.length;
  const hasMain = caseCount >= 1 && signals.some((s) => s.assertionCount >= 1);
  const hasBoundaryOrHidden = !requiresBoundary
    ? hasMain
    : signals.some((s) => s.isBoundaryOrDisabled || s.hasNegativeAssertion);
  const hasDualAssertions = !requiresBoundary
    ? hasMain
    : (signals.some((s) => s.hasPositiveAssertion) && signals.some((s) => s.hasNegativeAssertion));
  const avgOps = caseCount > 0
    ? Number((signals.reduce((sum, s) => sum + s.totalEffectiveOps, 0) / caseCount).toFixed(2))
    : 0;

  const dimensions: Record<string, QaDepthDimensionScore> = {
    [QA_DEPTH_DIMENSIONS.MAIN_FLOW]: { score: hasMain ? 40 : 0, max: 40, met: hasMain },
    [QA_DEPTH_DIMENSIONS.BOUNDARY_OR_DISABLED]: {
      score: hasBoundaryOrHidden ? 35 : 0,
      max: 35,
      met: hasBoundaryOrHidden,
    },
    [QA_DEPTH_DIMENSIONS.DUAL_ASSERTION_DEPTH]: {
      score: hasDualAssertions ? 25 : (hasMain ? 10 : 0),
      max: 25,
      met: hasDualAssertions,
    },
  };

  const score = Object.values(dimensions).reduce((acc, d) => acc + d.score, 0);
  const missing: QaDepthGap[] = [];
  if (!hasMain) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.MAIN_FLOW,
      gap_type: 'missing_static_main_verification',
      reason: `静态展示页 ${routePattern} 缺少核心结构与内容呈现核验用例`,
      recommended_case_idea: '补充主表格/标题/关键文本内容核验用例，并覆盖多单元格结构断言',
    });
  }
  if (!hasBoundaryOrHidden) {
    missing.push({
      priority: 'P1',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.BOUNDARY_OR_DISABLED,
      gap_type: 'missing_hidden_or_boundary_assertion',
      reason: `静态展示页 ${routePattern} 缺少隐藏元素不可见或边界结构（如合并单元格/隐匿文本）负向核验`,
      recommended_case_idea: '补充验证隐藏节点不可见（hidden）与合并单元格/边界列结构断言用例',
    });
  }
  if (!hasDualAssertions) {
    missing.push({
      priority: 'P1',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.DUAL_ASSERTION_DEPTH,
      gap_type: 'missing_dual_assertions',
      reason: `静态展示页 ${routePattern} 尚未同时覆盖正向内容断言与负向/属性断言`,
      recommended_case_idea: '补充包含正向文本断言与负向 hidden/not_contains/attribute 断言的组合核验',
    });
  }

  return {
    route_pattern: routePattern,
    page_kind: 'static_display',
    case_count: caseCount,
    min_cases_required: 1,
    max_cases_recommended: 2,
    avg_ops: avgOps,
    score,
    passed: score >= 80 && caseCount >= 1,
    dimensions,
    missing_gaps: missing,
    case_ids: signals.map((s) => s.case_id),
  };
}

function evaluateInteractivePageDepth(
  routePattern: string,
  signals: CaseSignals[],
  inventoryPage: unknown,
  riskTags: Set<string>,
  pageProfile: unknown = null,
): PageDepthAudit {
  const profileRec = isPlainRecord(pageProfile) ? pageProfile : null;
  const invRec = isPlainRecord(inventoryPage) ? inventoryPage : null;
  const rawControls = profileRec && Array.isArray(profileRec.controls)
    ? profileRec.controls
    : (invRec && Array.isArray(invRec.controls) ? invRec.controls : []);
  const activeControls = rawControls.filter(
    (c): c is Record<string, unknown> =>
      isPlainRecord(c) && !c.in_global_nav && cleanText(c.control_kind).toLowerCase() !== 'display',
  );
  const isLightweightSingle =
    rawControls.length > 0
    && activeControls.length <= 1
    && riskTags.size === 0
    && !isDialogHeavyPage(routePattern, inventoryPage, signals, riskTags, pageProfile)
    && !/iframe/i.test(routePattern);
  if (isLightweightSingle) {
    const caseCount = signals.length;
    const isLinkNavigation = activeControls.some((c) => cleanText(c.control_kind).toLowerCase() === 'link');
    const hasMain = signals.some((s) => s.interactiveCount >= 1 && s.assertionCount >= 1);
    const hasTargetPageIdentity = !isLinkNavigation
      || signals.some((s) => s.interactiveCount >= 1 && s.hasUrlAssertion && s.hasLandingContentAssertion);
    const avgOps = caseCount > 0
      ? Number((signals.reduce((sum, s) => sum + s.totalEffectiveOps, 0) / caseCount).toFixed(2))
      : 0;
    const missing: QaDepthGap[] = hasMain
      ? []
      : [{
          priority: 'P0',
          route_pattern: routePattern,
          dimension: QA_DEPTH_DIMENSIONS.MAIN_FLOW,
          gap_type: 'missing_main_flow',
          reason: `轻量交互页 ${routePattern} 缺少核心交互与结果断言主流程用例`,
          recommended_case_idea: `补充 ${routePattern} 核心交互主流程（点击/触发 → 结果断言）`,
        }];
    const advisories: QaDepthAdvisory[] = hasMain && !hasTargetPageIdentity
      ? [{
          level: 'advisory',
          route_pattern: routePattern,
          code: 'recommend_landing_page_identity',
          message: `建议在 ${routePattern} 点击跳转用例中同时核验目标地址与目标页标题/核心内容（非强制）`,
        }]
      : [];
    return {
      route_pattern: routePattern,
      page_kind: 'lightweight_interactive',
      case_count: caseCount,
      min_cases_required: 1,
      avg_ops: avgOps,
      score: hasMain ? 100 : 0,
      passed: hasMain,
      dimensions: {
        [QA_DEPTH_DIMENSIONS.MAIN_FLOW]: { score: hasMain ? 100 : 0, max: 100, met: hasMain },
      },
      missing_gaps: missing,
      ...(advisories.length ? { advisories } : {}),
      case_ids: signals.map((s) => s.case_id),
    };
  }
  const caseCount = signals.length;
  const dialogHeavy = isDialogHeavyPage(routePattern, inventoryPage, signals, riskTags, pageProfile);
  const invMeta = getNestedRecord(invRec, 'metadata');
  const htmlAst = getNestedRecord(profileRec, 'html_ast') ?? getNestedRecord(invMeta, 'html_ast');
  const iframeCount = typeof htmlAst?.iframe_count === 'number' ? htmlAst.iframe_count : 0;
  const isStaticIframeShell = Boolean(
    htmlAst && iframeCount > 0 && htmlAst.empty_iframe_count === iframeCount && !htmlAst.has_js_behavior,
  );
  const iframeRequired = !isStaticIframeShell && ((!dialogHeavy && riskTags.has('has_iframe_form')) || /iframe/i.test(routePattern));
  const hasMain = signals.some((s) => s.interactiveCount >= 1 && s.assertionCount >= 1);
  const hasNegative = signals.some((s) => s.isNegative);
  const hasBoundary = signals.some((s) => s.isBoundaryOrDisabled);
  const hasIframeBranch = !iframeRequired || signals.some((s) => s.hasIframeCoverage);
  const hasDialogCancel = dialogHeavy
    ? signals.some((s) => s.hasDialogDismiss) && signals.some((s) => s.hasDialogAccept)
    : caseCount >= 2 && signals.filter((s) => s.interactiveCount >= 2).length >= 2 && hasIframeBranch;
  const hasPositive = signals.some((s) => s.hasPositiveAssertion);
  const hasNegativeAsrt = signals.some((s) => s.hasNegativeAssertion);
  const avgOps = caseCount > 0
    ? Number((signals.reduce((sum, s) => sum + s.totalEffectiveOps, 0) / caseCount).toFixed(2))
    : 0;
  const hasDualDepth = hasPositive && hasNegativeAsrt && avgOps >= 3.5;

  const dimensions: Record<string, QaDepthDimensionScore> = {
    [QA_DEPTH_DIMENSIONS.MAIN_FLOW]: { score: hasMain ? 25 : 0, max: 25, met: hasMain },
    [QA_DEPTH_DIMENSIONS.NEGATIVE_OR_REJECTION]: { score: hasNegative ? 25 : 0, max: 25, met: hasNegative },
    [QA_DEPTH_DIMENSIONS.BOUNDARY_OR_DISABLED]: { score: hasBoundary ? 20 : 0, max: 20, met: hasBoundary },
    [QA_DEPTH_DIMENSIONS.DIALOG_CANCEL_OR_BRANCH]: {
      score: hasDialogCancel ? 15 : 0,
      max: 15,
      met: hasDialogCancel,
    },
    [QA_DEPTH_DIMENSIONS.DUAL_ASSERTION_DEPTH]: {
      score: hasDualDepth ? 15 : (hasPositive && avgOps >= 3 ? 8 : 0),
      max: 15,
      met: hasDualDepth,
    },
  };

  const score = Object.values(dimensions).reduce((acc, d) => acc + d.score, 0);
  const missing: QaDepthGap[] = [];

  if (caseCount < 3) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: 'min_case_count',
      gap_type: 'insufficient_interactive_cases',
      reason: `交互页 ${routePattern} 当前仅入库 ${caseCount} 条用例，低于资深 QA 最低要求（>= 3 条）`,
      recommended_case_idea: `为 ${routePattern} 补足至少 ${3 - caseCount} 条高价值负例、边界或分支用例`,
    });
  }
  if (!hasMain) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.MAIN_FLOW,
      gap_type: 'missing_main_flow',
      reason: `交互页 ${routePattern} 缺少带真实交互与因果断言的主流程闭环用例`,
      recommended_case_idea: `补充 ${routePattern} 核心交互主流程（输入/选择/触发 → 因果结果断言）`,
    });
  }
  if (!hasNegative) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.NEGATIVE_OR_REJECTION,
      gap_type: 'missing_negative_or_rejection',
      reason: `交互页 ${routePattern} 缺少负例/非法输入拦截或拒绝分支用例`,
      recommended_case_idea: dialogHeavy
        ? `在 ${routePattern} 补充弹窗取消（dismiss）拒绝跳转或空输入负例用例`
        : `在 ${routePattern} 补充非法邮箱/越界数值/空输入拦截或未提交阻断的负例用例`,
    });
  }
  if (!hasBoundary) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.BOUNDARY_OR_DISABLED,
      gap_type: 'missing_boundary_or_disabled',
      reason: `交互页 ${routePattern} 缺少边界值、禁用态（disabled/fieldset/readonly）或隐藏显隐切换用例`,
      recommended_case_idea: `在 ${routePattern} 补充禁用/只读控件约束核验、隐藏态显隐边界或多选组合边界用例`,
    });
  }
  if (!hasIframeBranch) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.DIALOG_CANCEL_OR_BRANCH,
      gap_type: 'missing_iframe_isolation_branch',
      reason: `内嵌框架页 ${routePattern} 缺少跨 iframe 上下文交互与隔离验证用例`,
      recommended_case_idea: `在 ${routePattern} 补充 frame_enter 进入子框架后的表单提交、非法拦截与禁用态隔离用例`,
    });
  }
  if (!hasDialogCancel) {
    missing.push({
      priority: 'P0',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.DIALOG_CANCEL_OR_BRANCH,
      gap_type: dialogHeavy ? 'missing_dialog_cancel_branch' : 'missing_multi_branch_depth',
      reason: dialogHeavy
        ? `弹窗页 ${routePattern} 必须同时覆盖确认（accept）与取消（dismiss）双分支`
        : `交互页 ${routePattern} 缺少多步骤分支/联动交互场景（至少 2 条多交互步骤用例）`,
      recommended_case_idea: dialogHeavy
        ? `在 ${routePattern} 补充 confirm/prompt 点击取消（dismiss）后停留原页或输出 null 的负向分支用例`
        : `在 ${routePattern} 补充多控件联动或异步显隐/跨容器分支用例`,
    });
  }
  if (!hasDualDepth) {
    missing.push({
      priority: 'P1',
      route_pattern: routePattern,
      dimension: QA_DEPTH_DIMENSIONS.DUAL_ASSERTION_DEPTH,
      gap_type: 'missing_dual_assertion_or_depth',
      reason: `交互页 ${routePattern} 需同时具备正向与负向/状态约束断言，且平均交互+断言深度 >= 3.5（当前 ${avgOps}）`,
      recommended_case_idea: `在 ${routePattern} 补充包含 disabled/hidden/not_contains/attribute 约束断言的深度用例`,
    });
  }

  return {
    route_pattern: routePattern,
    page_kind: dialogHeavy ? 'dialog_interactive' : 'interactive',
    case_count: caseCount,
    min_cases_required: 3,
    avg_ops: avgOps,
    score,
    passed: score >= 80 && caseCount >= 3 && hasNegative && hasBoundary && hasDialogCancel && hasIframeBranch,
    dimensions,
    missing_gaps: missing,
    case_ids: signals.map((s) => s.case_id),
  };
}

export function auditProjectQaDepth({
  projectId = '',
  inventory = null,
  cases = [],
  root = workspace(),
  targetThreshold = 80,
}: ProjectQaDepthAuditOptions = {}): ProjectQaDepthAuditResult {
  const uiCases = (Array.isArray(cases) ? cases : []).filter(
    (c): c is Record<string, unknown> =>
      isPlainRecord(c) && (c.kind === 'ui' || !c.kind) && !c.as_login,
  );
  const invRec = isPlainRecord(inventory) ? inventory : null;
  const invPages = invRec && Array.isArray(invRec.pages) ? invRec.pages.filter(isPlainRecord) : [];
  const pageByRoute = new Map<string, Record<string, unknown>>();
  for (const page of invPages) {
    const route = normalizeRoutePattern(String(page.route_pattern || page.url || ''));
    if (route && !pageByRoute.has(route)) pageByRoute.set(route, page);
  }

  const casesByRoute = new Map<string, Record<string, unknown>[]>();
  for (const route of pageByRoute.keys()) {
    casesByRoute.set(route, []);
  }
  for (const item of uiCases) {
    const ext = getNestedRecord(item, 'extensions');
    const auto = getNestedRecord(ext, 'automation');
    const startUrl = cleanText(auto?.start_url);
    const route = normalizeRoutePattern(startUrl || cleanText(item.module) || 'unknown');
    let bucket = casesByRoute.get(route);
    if (!bucket) {
      bucket = [];
      casesByRoute.set(route, bucket);
    }
    bucket.push(item);
  }

  const pageAudits: PageDepthAudit[] = [];
  const highValueMissingGaps: QaDepthGap[] = [];
  let totalNegativeOrEdge = 0;
  let totalOps = 0;
  let gateWarnings = 0;

  for (const [routePattern, routeCases] of [...casesByRoute.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const invPage = pageByRoute.get(routePattern) || null;
    const firstCase = routeCases[0];
    const firstAuto = getNestedRecord(getNestedRecord(firstCase, 'extensions'), 'automation');
    const sampleUrl = cleanText(firstAuto?.start_url || invPage?.url || routePattern);
    const pageProfile: unknown = projectId && sampleUrl
      ? getPageInventoryProfile(projectId, sampleUrl, { root })
      : null;

    const signals = routeCases.map((c) => {
      const sig = classifyCaseSignals(c);
      if (sig.isHighValueNegativeOrEdge) totalNegativeOrEdge += 1;
      totalOps += sig.totalEffectiveOps;
      const readIssues = findReadabilityIssues(c);
      const effVerdict = evaluateEffectiveUiCase(projectId, c, { pageProfile, root });
      if (readIssues.length > 0 || !effVerdict.ok) gateWarnings += 1;
      return sig;
    });

    const riskTags = getPageRiskTags(pageProfile, invPage);
    const isStatic = isStaticPageKind(routePattern, pageProfile, invPage);
    const audit = isStatic
      ? evaluateStaticPageDepth(routePattern, signals, riskTags)
      : evaluateInteractivePageDepth(routePattern, signals, invPage, riskTags, pageProfile);
    pageAudits.push(audit);
    highValueMissingGaps.push(...audit.missing_gaps);
  }

  const totalCases = uiCases.length;
  const pagesTotal = pageAudits.length;
  const pagesCovered = pageAudits.filter((p) => p.case_count > 0).length;
  const pagesPassed = pageAudits.filter((p) => p.passed && p.score >= targetThreshold).length;
  const overallScore = pagesTotal > 0
    ? Number((pageAudits.reduce((sum, p) => sum + p.score, 0) / pagesTotal).toFixed(1))
    : 0;
  const negativeRatio = totalCases > 0 ? Number((totalNegativeOrEdge / totalCases).toFixed(4)) : 0;
  const avgOps = totalCases > 0 ? Number((totalOps / totalCases).toFixed(2)) : 0;

  const richInteractivePages = pageAudits.filter(
    (p) => p.page_kind === 'interactive' || p.page_kind === 'dialog_interactive',
  ).length;
  const requireGlobalNegative = richInteractivePages > 0;
  if (requireGlobalNegative && totalCases > 0 && negativeRatio < 0.45) {
    highValueMissingGaps.unshift({
      priority: 'P0',
      route_pattern: '*',
      dimension: QA_DEPTH_DIMENSIONS.NEGATIVE_OR_REJECTION,
      gap_type: 'global_negative_ratio_below_target',
      reason: `全库高价值负例/边界/取消分支占比为 ${(negativeRatio * 100).toFixed(1)}%（${totalNegativeOrEdge}/${totalCases}），低于 45% 硬红线`,
      recommended_case_idea: '优先按下方各页缺失清单补齐非法拦截、禁用态、边界值与弹窗取消分支用例',
    });
  }
  if (requireGlobalNegative && totalCases > 0 && avgOps < 3.5) {
    highValueMissingGaps.push({
      priority: 'P1',
      route_pattern: '*',
      dimension: QA_DEPTH_DIMENSIONS.DUAL_ASSERTION_DEPTH,
      gap_type: 'global_avg_ops_below_target',
      reason: `全库平均每条用例真实交互与断言数为 ${avgOps}，低于 3.5 红线`,
      recommended_case_idea: '为浅层用例补充多步控件联动与正负组合后态断言',
    });
  }

  const passed =
    pagesTotal > 0
    && pagesPassed === pagesTotal
    && (!requireGlobalNegative || negativeRatio >= 0.45)
    && (!requireGlobalNegative || avgOps >= 3.5)
    && gateWarnings === 0;

  return {
    overall_score: overallScore,
    threshold: targetThreshold,
    passed,
    summary: {
      total_cases: totalCases,
      pages_total: pagesTotal,
      pages_covered: pagesCovered,
      pages_passed: pagesPassed,
      negative_boundary_cases: totalNegativeOrEdge,
      negative_boundary_ratio: negativeRatio,
      avg_actions_and_assertions: avgOps,
      dual_gate_warnings: gateWarnings,
      high_value_missing_count: highValueMissingGaps.length,
    },
    pages: pageAudits,
    high_value_missing_gaps: highValueMissingGaps,
  };
}
