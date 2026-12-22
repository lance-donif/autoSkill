// Derive page-level risk profile (risk_level, risk_tags, required_obligations, recommended_case_budget)
// from DOM structure & risk signals during inventory.scan.
// Downstream consumers (design/branch-quota.mjs and testing/qa-depth-audit.mjs) read this unified profile.
import { textOrEmpty } from '../core/text.mts';
import { uniqueStrings } from './shared.mts';

const NEGATIVE_CATEGORIES = new Set(['negative', 'boundary', 'cancel_branch', 'disabled_state']);

export interface RiskObligation {
  tag: string;
  priority: string;
  category: string;
  obligation: string;
  targets?: string[];
}

export interface RiskCaseBudget {
  min_cases: number;
  max_cases: number;
  min_negative_cases: number;
  min_negative_ratio: number;
}

export type RiskLevel = 'high' | 'medium' | 'low';

export interface PageRiskProfile {
  risk_level: RiskLevel;
  risk_tags: string[];
  required_obligations: RiskObligation[];
  negative_obligations_count: number;
  recommended_case_budget: RiskCaseBudget;
}

interface FormFieldLike {
  label?: unknown;
  name?: unknown;
  selector?: unknown;
  disabled?: unknown;
  readonly?: unknown;
  type?: unknown;
  required?: unknown;
  maxlength?: unknown;
  min?: unknown;
  max?: unknown;
  pattern?: unknown;
  multiple?: unknown;
  rule?: unknown;
}

interface FormLike {
  frame?: unknown;
  fields?: FormFieldLike[];
}

interface FrameLike {
  has_forms?: unknown;
  has_controls?: unknown;
  name?: unknown;
  selector?: unknown;
}

interface HtmlAstLike {
  is_static_form_fixture?: unknown;
  has_js_behavior?: unknown;
  real_submittable_forms_count?: unknown;
  iframe_count?: number;
  empty_iframe_count?: number;
  has_shadow_dom?: unknown;
  hidden_elements_count?: number;
}

export interface RiskStructInfo {
  risk_signals?: Record<string, unknown>;
  forms?: FormLike[];
  frames?: FrameLike[];
  html_ast?: HtmlAstLike | null;
  display_anchors?: {
    table_cells?: unknown[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface DeriveRiskProfileOptions {
  onloadDialogs?: Array<{ type?: unknown }>;
  fileInputs?: FormFieldLike[];
  visibleControls?: Array<{
    input_type?: unknown;
    frame_selector?: unknown;
    in_global_nav?: unknown;
    control_kind?: unknown;
  }>;
  interactionProfile?: unknown;
}

export interface ScannedPageRiskSummaryInput {
  risk_tags?: string[];
  required_obligations?: Array<{ category?: string }>;
  risk_level?: string;
  recommended_case_budget?: { min_cases?: number };
}

function cleanStr(value: unknown): string {
  return textOrEmpty(value).replace(/\s+/g, ' ').trim();
}

function formatReadableTarget(raw: unknown): string {
  const text = cleanStr(raw);
  if (!text) return '';
  if (/^[#.][A-Za-z0-9_-]+$/.test(text)) {
    return text.slice(1).replace(/[_-]+/g, ' ').trim();
  }
  return text.replace(/#([A-Za-z0-9_-]+)/g, '$1').trim();
}

function collectFormDerivedSignals(forms: FormLike[]) {
  const disabledTargets: string[] = [];
  const readonlyTargets: string[] = [];
  const validationTargets: string[] = [];
  const iframeForms: string[] = [];
  const hasRadioOrMulti: string[] = [];

  for (const form of Array.isArray(forms) ? forms : []) {
    if (form?.frame) iframeForms.push(String(form.frame));
    for (const fld of Array.isArray(form?.fields) ? form.fields : []) {
      const target = formatReadableTarget(fld.label || fld.name || fld.selector);
      if (fld.disabled && target) disabledTargets.push(target);
      if (fld.readonly && target) readonlyTargets.push(target);
      const t = cleanStr(fld.type).toLowerCase();
      if (
        fld.required
        || fld.maxlength
        || fld.min !== undefined
        || fld.max !== undefined
        || fld.pattern
        || ['email', 'number', 'url', 'range', 'date'].includes(t)
      ) {
        if (target) validationTargets.push(`${target}(${t || 'constrained'})`);
      }
      if (t === 'radio' || t === 'range' || fld.multiple) {
        if (target) hasRadioOrMulti.push(target);
      }
    }
  }
  return { disabledTargets, readonlyTargets, validationTargets, iframeForms, hasRadioOrMulti };
}

function pushObligation(
  tags: string[],
  obligations: RiskObligation[],
  {
    tag,
    priority,
    category,
    obligation,
    targets = [],
  }: {
    tag: string;
    priority: string;
    category: string;
    obligation: string;
    targets?: string[];
  },
): void {
  if (!tags.includes(tag)) tags.push(tag);
  obligations.push({
    tag,
    priority,
    category,
    obligation,
    ...(targets.length ? { targets: uniqueStrings(targets, 6) } : {}),
  });
}

function computeRiskLevel(isInteractive: boolean, requiredObligations: RiskObligation[]): RiskLevel {
  if (!isInteractive) return 'low';
  const p0Count = requiredObligations.filter((o) => o.priority === 'P0').length;
  if (p0Count >= 1 || requiredObligations.length >= 3) return 'high';
  return 'medium';
}

export function derivePageRiskProfile(
  structInfo: RiskStructInfo = {},
  opts: DeriveRiskProfileOptions = {},
): PageRiskProfile {
  const signals: Record<string, unknown> = structInfo?.risk_signals && typeof structInfo.risk_signals === 'object'
    ? structInfo.risk_signals
    : {};
  const forms = Array.isArray(structInfo?.forms) ? structInfo.forms : [];
  const frames = Array.isArray(structInfo?.frames) ? structInfo.frames : [];
  const onloadDialogs = Array.isArray(opts.onloadDialogs) ? opts.onloadDialogs : [];
  const fileInputs = Array.isArray(opts.fileInputs) ? opts.fileInputs : [];
  const visibleControls = Array.isArray(opts.visibleControls) ? opts.visibleControls : [];
  const interactionProfile = cleanStr(opts.interactionProfile || 'static_or_blank');
  const htmlAst = structInfo?.html_ast && typeof structInfo.html_ast === 'object' ? structInfo.html_ast : null;
  const isBogusStaticForm = Boolean(
    htmlAst?.is_static_form_fixture
    && !htmlAst?.has_js_behavior
    && Number(htmlAst?.real_submittable_forms_count || 0) === 0,
  );

  const derived = collectFormDerivedSignals(forms);
  const riskTags: string[] = [];
  const requiredObligations: RiskObligation[] = [];

  const disabledTargets = uniqueStrings([
    ...(Array.isArray(signals.disabled_controls)
      ? (signals.disabled_controls as FormFieldLike[]).map((d) => formatReadableTarget(d.label || d.name || d.selector))
      : []),
    ...derived.disabledTargets,
  ], 6);
  if (disabledTargets.length > 0 || Number(signals.disabled_options_count || 0) > 0) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_disabled_controls',
      priority: 'P1',
      category: 'disabled_state',
      obligation: '必测禁用态：验证禁用控件/fieldset/禁选项保持 disabled 不可编辑状态，且阻止非法修改或提交',
      targets: disabledTargets,
    });
  }

  const readonlyTargets = uniqueStrings([
    ...(Array.isArray(signals.readonly_controls)
      ? (signals.readonly_controls as FormFieldLike[]).map((r) => formatReadableTarget(r.label || r.name || r.selector))
      : []),
    ...derived.readonlyTargets,
  ], 6);
  if (readonlyTargets.length > 0) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_readonly_controls',
      priority: 'P1',
      category: 'boundary',
      obligation: '必测只读态：验证只读控件保持原值且不可修改',
      targets: readonlyTargets,
    });
  }

  const validationTargets = uniqueStrings([
    ...(Array.isArray(signals.validation_rules)
      ? (signals.validation_rules as FormFieldLike[]).map(
        (v) => `${formatReadableTarget(v.label || v.name || v.selector)}(${String(v.rule || v.type || 'rule')})`,
      )
      : []),
    ...derived.validationTargets,
  ], 6);
  if (validationTargets.length > 0 && !isBogusStaticForm) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_validation_rules',
      priority: 'P0',
      category: 'negative',
      obligation: '必测非法输入拦截与边界值：覆盖非法格式阻止提交（如无效 email/越界数值）及有效边界值校验',
      targets: validationTargets,
    });
  }

  const hasPasswordField = forms.some(
    (f) => Array.isArray(f?.fields) && f.fields.some((fld) => cleanStr(fld.type).toLowerCase() === 'password'),
  ) || visibleControls.some((c) => cleanStr(c?.input_type).toLowerCase() === 'password');
  if (hasPasswordField && !isBogusStaticForm) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_auth_credential_boundaries',
      priority: 'P0',
      category: 'boundary',
      obligation: '必测认证状态机全分支：覆盖空密码/空账号提交防 500 校验、错误验证码拦截、错误密码拦截、正常登录及未登录路由守卫拦截',
      targets: ['password', 'username', 'captcha'],
    });
  }

  const dialogSig = (signals.native_dialogs && typeof signals.native_dialogs === 'object'
    ? signals.native_dialogs
    : {}) as Record<string, unknown>;
  const hasConfirm = Boolean(dialogSig.has_confirm || onloadDialogs.some((d) => d?.type === 'confirm'));
  const hasPrompt = Boolean(dialogSig.has_prompt || onloadDialogs.some((d) => d?.type === 'prompt'));
  const hasAlert = Boolean(dialogSig.has_alert || onloadDialogs.some((d) => d?.type === 'alert'));
  const dialogTargets = uniqueStrings(
    Array.isArray(dialogSig.triggers)
      ? (dialogSig.triggers as FormFieldLike[]).map((t) => formatReadableTarget(t.label || t.name || t.selector))
      : [],
    6,
  );
  if (hasConfirm || hasPrompt) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_native_dialog',
      priority: 'P0',
      category: 'cancel_branch',
      obligation: '必测原生弹窗确认（accept）与取消（dismiss）双分支，验证取消后不触发副作用（不跳转或回显 null）',
      targets: dialogTargets,
    });
  } else if (hasAlert) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_native_dialog',
      priority: 'P1',
      category: 'positive',
      obligation: '必测原生 alert 弹窗触发与关闭，并验证关闭后页面仍可正常交互',
      targets: dialogTargets,
    });
  }

  const iframeFormTargets = uniqueStrings([
    ...derived.iframeForms,
    ...frames.filter((f) => f?.has_forms || f?.has_controls).map((f) => formatReadableTarget(f.name || f.selector)),
  ], 4);
  const hasIframeControls = visibleControls.some((c) => Boolean(c?.frame_selector));
  const isStaticIframeShell = Boolean(
    htmlAst
    && (htmlAst.iframe_count ?? 0) > 0
    && htmlAst.empty_iframe_count === htmlAst.iframe_count
    && !htmlAst.has_js_behavior,
  );
  if (!isStaticIframeShell && (derived.iframeForms.length > 0 || iframeFormTargets.length > 0 || hasIframeControls)) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_iframe_form',
      priority: 'P0',
      category: 'cross_frame',
      obligation: '必测跨 iframe 表单/控件正常提交与异常拦截（含非法输入、禁用态与上下文隔离验证）',
      targets: iframeFormTargets.length ? iframeFormTargets : frames.map((f) => formatReadableTarget(f.name || f.selector)),
    });
  }

  const asyncSig = (signals.async_dom && typeof signals.async_dom === 'object'
    ? signals.async_dom
    : {}) as Record<string, unknown>;
  const hiddenControls = uniqueStrings(
    Array.isArray(asyncSig.hidden_controls) ? asyncSig.hidden_controls.map(formatReadableTarget) : [],
    6,
  );
  if (asyncSig.has_timers || asyncSig.has_dynamic_dom || hiddenControls.length > 0) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_async_dom_mutation',
      priority: 'P0',
      category: 'async_state',
      obligation: '必测异步延迟渲染/显隐切换：验证触发前初始隐藏态、等待后元素显现以及出现后的真实二次交互与状态累积',
      targets: hiddenControls,
    });
  }

  if (fileInputs.length > 0 || Number(signals.file_inputs_count || 0) > 0) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_file_upload',
      priority: 'P1',
      category: 'positive',
      obligation: '必测文件上传或变更事件回显',
      targets: fileInputs.map((f) => formatReadableTarget(f.label || f.name || f.selector)),
    });
  }

  const compositeTargets = uniqueStrings([
    ...(Array.isArray(signals.composite_controls) ? signals.composite_controls : []),
    ...derived.hasRadioOrMulti,
  ], 6);
  if (compositeTargets.length >= 2) {
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_composite_controls',
      priority: 'P1',
      category: 'positive',
      obligation: '必测多控件状态联动与切换（单选互斥、复选框、多选下拉、滑块/数值等）',
      targets: compositeTargets,
    });
  }

  const tableSig = (signals.table_structure && typeof signals.table_structure === 'object'
    ? signals.table_structure
    : {}) as Record<string, unknown>;
  if (
    interactionProfile === 'static_or_blank'
    && (Number(tableSig.table_count || 0) > 0 || (structInfo?.display_anchors?.table_cells?.length || 0) > 0)
  ) {
    const details: string[] = [];
    if (tableSig.has_colspan_or_rowspan) details.push('合并表头/单元格(colspan/rowspan)');
    if (tableSig.has_hidden_text) details.push('隐藏文本(display:none)不可见性');
    pushObligation(riskTags, requiredObligations, {
      tag: 'has_static_table_structure',
      priority: 'P1',
      category: 'boundary',
      obligation: `必测静态表格结构展示${details.length ? `，重点核验${details.join('与')}` : ''}`,
      targets: uniqueStrings(tableSig.table_selectors || ['table'], 4),
    });
  }

  if (isBogusStaticForm && !riskTags.includes('static_form_fixture')) {
    riskTags.push('static_form_fixture');
  }
  if (htmlAst?.has_shadow_dom && !riskTags.includes('has_shadow_dom')) {
    riskTags.push('has_shadow_dom');
  }
  if (
    htmlAst
    && (htmlAst.hidden_elements_count ?? 0) > 0
    && interactionProfile === 'static_or_blank'
    && !riskTags.includes('has_hidden_content')
  ) {
    riskTags.push('has_hidden_content');
  }
  const isInteractive = interactionProfile === 'form_workflow' || interactionProfile === 'stateful_widget';
  const activeVisibleControls = visibleControls.filter(
    (c) => !c?.in_global_nav && cleanStr(c?.control_kind).toLowerCase() !== 'display',
  );
  const isLightweightInteractive =
    interactionProfile === 'stateful_widget'
    && requiredObligations.length === 0
    && visibleControls.length > 0
    && activeVisibleControls.length <= 1;
  const riskLevel = isLightweightInteractive ? 'low' : computeRiskLevel(isInteractive, requiredObligations);
  const negativeCount = requiredObligations.filter((o) => NEGATIVE_CATEGORIES.has(o.category)).length;
  const minInteractive = Math.max(3, Math.min(5, requiredObligations.length + 1));
  const recommendedBudget: RiskCaseBudget = isInteractive && !isLightweightInteractive
    ? {
        min_cases: minInteractive,
        max_cases: Math.max(5, minInteractive + 1),
        min_negative_cases: Math.max(2, Math.ceil(minInteractive * 0.5)),
        min_negative_ratio: 0.5,
      }
    : {
        min_cases: 1,
        max_cases: 2,
        min_negative_cases: tableSig.has_hidden_text ? 1 : 0,
        min_negative_ratio: 0,
      };

  return {
    risk_level: riskLevel,
    risk_tags: riskTags,
    required_obligations: requiredObligations,
    negative_obligations_count: negativeCount,
    recommended_case_budget: recommendedBudget,
  };
}

export function summarizeBatchRiskProfiles(scannedPages: ScannedPageRiskSummaryInput[] = []) {
  const byTag: Record<string, number> = {};
  const byLevel: Record<RiskLevel, number> = { high: 0, medium: 0, low: 0 };
  let totalObligations = 0;
  let negativeObligations = 0;
  let pagesWithRisks = 0;
  let recommendedMinCases = 0;

  for (const page of Array.isArray(scannedPages) ? scannedPages : []) {
    const tags = Array.isArray(page?.risk_tags) ? page.risk_tags : [];
    const obligations = Array.isArray(page?.required_obligations) ? page.required_obligations : [];
    const level = page?.risk_level || 'low';
    if (level === 'high' || level === 'medium' || level === 'low') byLevel[level] += 1;
    if (tags.length > 0) pagesWithRisks += 1;
    for (const tag of tags) {
      byTag[tag] = (byTag[tag] || 0) + 1;
    }
    totalObligations += obligations.length;
    negativeObligations += obligations.filter((o) => NEGATIVE_CATEGORIES.has(String(o?.category ?? ''))).length;
    recommendedMinCases += Number(page?.recommended_case_budget?.min_cases || 1);
  }

  return {
    pages_with_risks: pagesWithRisks,
    total_obligations: totalObligations,
    negative_or_boundary_obligations: negativeObligations,
    recommended_min_cases: recommendedMinCases,
    by_level: byLevel,
    by_tag: byTag,
  };
}
