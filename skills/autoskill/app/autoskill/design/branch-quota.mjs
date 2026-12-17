// Human-granularity per-page branch quota gate for design.review freeze.
// Consumes unified risk_profile metadata from inventory.scan (with heuristic fallback),
// rejects happy-path-only or atomic-explosion plans, and emits precise actionable gap lists.

import { isRecord, normalizeFeatureId } from './boundary.mjs';

const NEGATIVE_TYPES = new Set(['无效', '失败', '异常', '边界', '无权限', '负例', 'negative', 'boundary', 'reject']);

const INVALID_INPUT_RE =
  /(?:非法|无效|格式错误|越界|超出范围|必填|为空|空值|拦截|校验失败|拒绝提交|不符合格式|invalid|reject|out[_-]?of[_-]?range|malformed|required|empty[_-]?submit)/i;
const DISABLED_STATE_RE =
  /(?:禁用|只读|不可编辑|不可点击|置灰|disabled|readonly|read[-_ ]?only|notworking|off[-_ ]?field|fieldset)/i;
const DIALOG_NEGATIVE_RE =
  /(?:取消|拒绝|关闭弹窗|空弹窗|空输入|取消确认|dismiss|cancel|empty[_-]?alert|empty[_-]?prompt|prompt[_-]?cancel|confirm[_-]?cancel|null)/i;
const IFRAME_BRANCH_RE = /(?:iframe|内嵌|子框架|frame)/i;
const BOUNDARY_EDGE_RE =
  /(?:边界|极值|隐藏|初始不可见|异步前|未显示|重复|连续|多次|多选|清空|重置|boundary|hidden|initial|repeat|multi|min|max)/i;
const DIALOG_CONTROL_RE = /(?:alert|confirm|prompt|dialog|modal|弹窗|确认框|输入框)/i;
const DYNAMIC_CONTROL_RE = /(?:reveal|add\s*a\s*box|adder|dynamic|toggle|show|hide|隐藏|动态)/i;
const CONSTRAINED_TYPES = new Set(['email', 'number', 'url', 'tel', 'range', 'file', 'date', 'datetime-local', 'time']);

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePath(rawUrl) {
  const text = cleanText(rawUrl);
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      const base = u.pathname.replace(/\/+$/, '') || '/';
      const h = /^#!?\/[^#\s]*$/.test(u.hash || '') ? u.hash.split('?')[0].replace(/\/+$/, '') : '';
      return h ? (base === '/' ? `/${h}` : `${base}${h}`) : base;
    } catch {
      return text.toLowerCase();
    }
  }
  const hashMatch = /^(.*?)(#!?\/[^#\s]*)$/.exec(text);
  if (hashMatch) {
    const base = hashMatch[1].split('?')[0].replace(/\/+$/, '') || '/';
    const h = hashMatch[2].split('?')[0].replace(/\/+$/, '');
    return h ? (base === '/' ? `/${h}` : `${base}${h}`) : base;
  }
  return text.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
}

function pageMatchesRoute(page, rawUrl) {
  const targetPath = normalizePath(rawUrl);
  if (!targetPath) return false;
  const candidates = [page?.route_pattern, page?.sample_url, page?.url, page?.path]
    .map(normalizePath)
    .filter(Boolean);
  return candidates.some((cand) => cand === targetPath || targetPath.endsWith(cand) || cand.endsWith(targetPath));
}

function collectPageControls(page, allControls) {
  const pid = cleanText(page?.page_id);
  const matched = [];
  for (const ctrl of Array.isArray(allControls) ? allControls : []) {
    if (!isRecord(ctrl)) continue;
    if (pid && cleanText(ctrl.page_id) === pid) {
      matched.push(ctrl);
      continue;
    }
    if (ctrl.url && pageMatchesRoute(page, ctrl.url)) {
      matched.push(ctrl);
    }
  }
  return matched;
}

function collectFormFields(page) {
  const forms = Array.isArray(page?.metadata?.forms) ? page.metadata.forms : [];
  const fields = [];
  for (const form of forms) {
    if (!isRecord(form)) continue;
    if (Array.isArray(form.fields)) {
      for (const fld of form.fields) {
        if (isRecord(fld)) fields.push(fld);
      }
    }
  }
  return fields;
}

export function classifyPageProfile(page, pageControls = []) {
  const htmlAst = isRecord(page?.metadata?.html_ast) ? page.metadata.html_ast : null;
  if (htmlAst?.is_static_form_fixture && !htmlAst.has_js_behavior && Number(htmlAst.real_submittable_forms_count || 0) === 0) {
    return 'static_display';
  }
  const metaProfile = cleanText(page?.metadata?.interaction_profile).toLowerCase();
  if (metaProfile === 'form_workflow') return 'form_workflow';
  if (metaProfile === 'stateful_widget') return 'stateful_widget';
  if (metaProfile === 'static_or_blank' || metaProfile === 'static_display') return 'static_display';

  const forms = Array.isArray(page?.metadata?.forms) ? page.metadata.forms : [];
  const hasInteractiveForm = forms.some(
    (f) => (Array.isArray(f?.fields) && f.fields.some((fld) => !fld?.disabled && !fld?.readonly)) || Boolean(f?.submit_selector),
  );
  if (hasInteractiveForm) return 'form_workflow';

  const onloadDialogs = Array.isArray(page?.metadata?.onload_dialogs) ? page.metadata.onload_dialogs : [];
  const interactiveControls = pageControls.filter(
    (c) => !c.in_global_nav && cleanText(c.control_kind).toLowerCase() !== 'display',
  );
  if (interactiveControls.length > 0 || onloadDialogs.length > 0) {
    const hasFormLike = interactiveControls.some((c) =>
      ['textbox', 'number', 'email', 'select', 'combobox', 'checkbox', 'radio', 'file', 'enum', 'switch'].includes(
        cleanText(c.control_kind || c.role || c.tag).toLowerCase(),
      ),
    );
    return hasFormLike && interactiveControls.length >= 3 ? 'form_workflow' : 'stateful_widget';
  }
  return 'static_display';
}

export function detectSpecialControls(page, pageControls = []) {
  const meta = isRecord(page?.metadata) ? page.metadata : {};
  const riskTags = new Set(Array.isArray(meta.risk_profile?.risk_tags) ? meta.risk_profile.risk_tags : []);
  const forms = Array.isArray(meta.forms) ? meta.forms : [];
  const formFields = collectFormFields(page);
  const frames = Array.isArray(meta.frames) ? meta.frames : [];
  const onloadDialogs = Array.isArray(meta.onload_dialogs) ? meta.onload_dialogs : [];
  const routeAndTitle = `${cleanText(page?.route_pattern)} ${cleanText(page?.sample_url)} ${cleanText(page?.title)}`;

  const htmlAst = isRecord(meta.html_ast) ? meta.html_ast : null;
  const astNoWindowDialog = Boolean(htmlAst && htmlAst.has_window_dialog_api === false && onloadDialogs.length === 0);
  const astBogusStaticForm = Boolean(htmlAst?.is_static_form_fixture && !htmlAst.has_js_behavior && Number(htmlAst.real_submittable_forms_count || 0) === 0);
  const astStaticIframeShell = Boolean(htmlAst && htmlAst.iframe_count > 0 && htmlAst.empty_iframe_count === htmlAst.iframe_count && !htmlAst.has_js_behavior);

  const hasDialogControl = astNoWindowDialog
    ? riskTags.has('has_native_dialog')
    : (
      riskTags.has('has_native_dialog')
      || onloadDialogs.length > 0
      || DIALOG_CONTROL_RE.test(routeAndTitle)
      || pageControls.some((c) =>
        DIALOG_CONTROL_RE.test(`${cleanText(c.label)} ${cleanText(c.name)} ${cleanText(c.selector)} ${cleanText(c.feature_id)}`),
      )
    );

  const hasDisabledControl =
    riskTags.has('has_disabled_controls')
    || riskTags.has('has_readonly_controls')
    || formFields.some((f) => f.disabled === true || f.readonly === true)
    || pageControls.some(
      (c) =>
        c.disabled === true
        || c.readonly === true
        || DISABLED_STATE_RE.test(`${cleanText(c.label)} ${cleanText(c.name)} ${cleanText(c.selector)}`),
    );

  const hasIframeForm = astStaticIframeShell
    ? false
    : (
      riskTags.has('has_iframe_form')
      || (frames.length > 0 && (forms.length > 0 || pageControls.some((c) => Boolean(c.frame_selector))))
      || pageControls.some((c) => Boolean(c.frame_selector || c.in_iframe))
      || (IFRAME_BRANCH_RE.test(routeAndTitle) && (forms.length > 0 || pageControls.length > 0))
    );

  const hasConstrainedInput = astBogusStaticForm
    ? false
    : (
      riskTags.has('has_validation_rules')
    || formFields.some(
      (f) =>
        CONSTRAINED_TYPES.has(cleanText(f.type).toLowerCase())
        || f.required === true
        || f.maxlength !== undefined
        || f.min !== undefined
        || f.max !== undefined,
    )
    || pageControls.some((c) => {
      const inputType = cleanText(c.input_type || c.type).toLowerCase();
      const kind = cleanText(c.control_kind).toLowerCase();
      return (
        CONSTRAINED_TYPES.has(inputType)
        || ['number', 'date', 'file'].includes(kind)
        || Boolean(c.required || c.pattern || c.min !== undefined || c.max !== undefined || c.minlength !== undefined || c.maxlength !== undefined)
      );
    })
    );

  const hasDynamicState =
    riskTags.has('has_async_dom_mutation')
    || DYNAMIC_CONTROL_RE.test(routeAndTitle)
    || pageControls.some((c) =>
      DYNAMIC_CONTROL_RE.test(`${cleanText(c.label)} ${cleanText(c.name)} ${cleanText(c.selector)}`),
    );

  return {
    native_dialog: hasDialogControl,
    disabled_control: hasDisabledControl,
    iframe_form: hasIframeForm,
    constrained_input: hasConstrainedInput,
    dynamic_state: hasDynamicState,
  };
}

export function classifyScenarioBranches(item) {
  const rec = isRecord(item) ? item : {};
  const outcome = cleanText(rec.expect_outcome).toLowerCase();
  const type = cleanText(rec.type).toLowerCase();
  const tags = Array.isArray(rec.tags) ? rec.tags.map(cleanText).join(' ') : '';
  const stepsText = Array.isArray(rec.steps) ? rec.steps.map(cleanText).join(' ') : cleanText(rec.steps);
  const expectedText = Array.isArray(rec.expected) ? rec.expected.map(cleanText).join(' ') : cleanText(rec.expected);
  const blob = [
    cleanText(rec.scenario_id || rec.id),
    cleanText(rec.case_id),
    cleanText(rec.partition_key),
    cleanText(rec.title || rec.name),
    type,
    tags,
    stepsText,
    expectedText,
  ].join(' ');

  const branches = new Set();
  if (INVALID_INPUT_RE.test(blob) || outcome === 'reject') {
    branches.add('invalid_input_reject');
  }
  if (DISABLED_STATE_RE.test(blob)) {
    branches.add('disabled_state_guard');
  }
  if (DIALOG_NEGATIVE_RE.test(blob)) {
    branches.add('dialog_cancel_or_negative');
  }
  if (IFRAME_BRANCH_RE.test(blob)) {
    branches.add('iframe_form_branch');
  }
  if (BOUNDARY_EDGE_RE.test(blob) || type === '边界' || type === 'boundary') {
    branches.add('boundary_or_edge');
  }

  const isNegative =
    outcome === 'reject'
    || NEGATIVE_TYPES.has(type)
    || branches.has('invalid_input_reject')
    || branches.has('disabled_state_guard')
    || branches.has('dialog_cancel_or_negative')
    || branches.has('boundary_or_edge');

  return { isNegative, branches };
}

function buildFeatureToPageMap(pages, features, controls) {
  const map = new Map();
  for (const feat of Array.isArray(features) ? features : []) {
    if (!isRecord(feat) || !(feat.feature_id || feat.id)) continue;
    const fid = normalizeFeatureId(feat.feature_id || feat.id);
    if (feat.page_id) {
      map.set(fid, cleanText(feat.page_id));
      continue;
    }
    const rawUrl = feat.page_url || feat.url || feat.route || feat.page || '';
    if (rawUrl && Array.isArray(pages)) {
      const matched = pages.find((p) => pageMatchesRoute(p, rawUrl));
      if (matched?.page_id) map.set(fid, cleanText(matched.page_id));
    }
  }
  for (const ctrl of Array.isArray(controls) ? controls : []) {
    if (!isRecord(ctrl) || !ctrl.feature_id || !ctrl.page_id) continue;
    const fid = normalizeFeatureId(ctrl.feature_id);
    if (!map.has(fid)) map.set(fid, cleanText(ctrl.page_id));
  }
  return map;
}

function resolveItemPageId(item, pages, featureToPage) {
  const urlCandidates = [
    item?.page_url,
    item?.page,
    item?.url,
    item?.route,
    item?.start_url,
    item?.extensions?.automation?.start_url,
  ].filter(Boolean);
  for (const rawUrl of urlCandidates) {
    const matched = pages.find((p) => pageMatchesRoute(p, rawUrl));
    if (matched?.page_id) return cleanText(matched.page_id);
  }
  const fidCandidates = [
    item?.feature_id,
    item?.extensions?.design_binding?.feature_id,
  ].filter(Boolean);
  for (const fid of fidCandidates) {
    const pid = featureToPage.get(normalizeFeatureId(fid));
    if (pid) return pid;
  }
  const sid = cleanText(item?.scenario_id || item?.id);
  if (sid) {
    for (const [fid, pid] of featureToPage.entries()) {
      if (sid.toUpperCase().startsWith(`${fid}.`)) return pid;
    }
  }
  return '';
}

function collectLogicalUnitsPerPage(pages, features, controls, scenarios, cases) {
  const featureToPage = buildFeatureToPageMap(pages, features, controls);
  const byPage = new Map();
  for (const page of pages) {
    byPage.set(cleanText(page.page_id), []);
  }

  const primaryList = Array.isArray(cases) && cases.length > 0 ? cases : (Array.isArray(scenarios) ? scenarios : []);
  const scenarioById = new Map();
  for (const sc of Array.isArray(scenarios) ? scenarios : []) {
    if (!isRecord(sc)) continue;
    const sid = cleanText(sc.scenario_id || sc.id);
    if (sid) scenarioById.set(sid, sc);
  }

  const seenKeys = new Set();
  for (let i = 0; i < primaryList.length; i += 1) {
    const item = primaryList[i];
    if (!isRecord(item)) continue;
    const sid = cleanText(item.scenario_id || item.extensions?.design_binding?.scenario_id);
    const linkedScenario = sid ? scenarioById.get(sid) : null;
    const merged = linkedScenario
      ? {
          ...linkedScenario,
          ...item,
          expect_outcome: item.expect_outcome || linkedScenario.expect_outcome,
          type: item.type || linkedScenario.type,
          partition_key: item.partition_key || linkedScenario.partition_key,
        }
      : item;
    const pid = resolveItemPageId(merged, pages, featureToPage);
    if (!pid || !byPage.has(pid)) continue;
    const dedupKey = `${pid}::${cleanText(merged.case_id || merged.id || merged.scenario_id || `idx-${i}`)}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    byPage.get(pid).push(merged);
  }
  return byPage;
}

function computePageQuota(profile, special, activeControlCount, strict, riskBudget) {
  if (profile === 'static_display') {
    return {
      min_cases: 1,
      max_recommended: Number(riskBudget?.max_cases || 2),
      min_negative: 0,
    };
  }
  const specialCount = Object.values(special).filter(Boolean).length;
  if (profile === 'form_workflow') {
    if (strict || activeControlCount >= 3 || specialCount >= 1) {
      return {
        min_cases: Math.max(3, Number(riskBudget?.min_cases || 3)),
        max_recommended: Math.max(6, Number(riskBudget?.max_cases || 6)),
        min_negative: specialCount >= 2 ? 2 : 1,
      };
    }
    return {
      min_cases: Math.max(1, activeControlCount),
      max_recommended: 4,
      min_negative: special.constrained_input ? 1 : 0,
    };
  }
  const isLightweightSingle =
    activeControlCount > 0 && activeControlCount <= 1 && specialCount === 0;
  if (isLightweightSingle) {
    return { min_cases: 1, max_recommended: 2, min_negative: 0 };
  }
  if (strict || activeControlCount >= 2 || special.native_dialog || special.dynamic_state) {
    return {
      min_cases: 3,
      max_recommended: 6,
      min_negative: special.native_dialog ? 2 : 1,
    };
  }
  return { min_cases: 1, max_recommended: 3, min_negative: 0 };
}

function buildSpecialControlGaps(route, special, coveredBranches, isInteractive) {
  if (!isInteractive) return [];
  const gaps = [];
  if (special.constrained_input && !coveredBranches.has('invalid_input_reject')) {
    gaps.push({
      code: 'missing_invalid_input_negative',
      route,
      message: `页面 ${route} 含受约束输入控件，缺 1 条非法输入拦截负例`,
    });
  }
  if (special.disabled_control && !coveredBranches.has('disabled_state_guard')) {
    gaps.push({
      code: 'missing_disabled_state_check',
      route,
      message: `页面 ${route} 含禁用/只读控件，缺 1 条禁用态核验`,
    });
  }
  if (special.native_dialog && !coveredBranches.has('dialog_cancel_or_negative')) {
    gaps.push({
      code: 'missing_dialog_negative_branch',
      route,
      message: `页面 ${route} 含原生弹窗（alert/confirm/prompt），缺 1 条弹窗取消/空输入负例`,
    });
  }
  if (special.iframe_form && !coveredBranches.has('iframe_form_branch')) {
    gaps.push({
      code: 'missing_iframe_form_branch',
      route,
      message: `页面 ${route} 含 iframe 内嵌表单，缺 1 条 iframe 内嵌表单分支用例`,
    });
  }
  return gaps;
}

export function evaluateBranchQuota({
  inventory = null,
  scenarios = [],
  cases = [],
  strict = false,
  autoGenerated = false,
  enforce = undefined,
  minNegativeRatio = 0.45,
} = {}) {
  const rawPages = Array.isArray(inventory?.pages) ? inventory.pages.filter(isRecord) : [];
  // Deduplicate virtual sub-dialog pages that share the same normalized route_pattern
  const pages = [];
  const seenRoutes = new Set();
  for (const p of rawPages) {
    const rk = normalizePath(p.route_pattern || p.sample_url || p.url || p.page_id);
    if (rk && seenRoutes.has(rk)) continue;
    if (rk) seenRoutes.add(rk);
    pages.push(p);
  }
  if (pages.length === 0) {
    return {
      evaluated: false,
      enforced: false,
      passed: true,
      pages: [],
      issues: [],
      summary: {
        total_pages: 0,
        interactive_pages: 0,
        static_pages: 0,
        total_cases: 0,
        negative_cases: 0,
        negative_ratio: 0,
      },
    };
  }

  const controls = Array.isArray(inventory?.controls) ? inventory.controls : [];
  const features = Array.isArray(inventory?.features) ? inventory.features : [];
  const unitsByPage = collectLogicalUnitsPerPage(pages, features, controls, scenarios, cases);

  let hasScannedProfile = false;
  let hasRichInteractive = false;
  let interactivePages = 0;
  let staticPages = 0;
  let totalUnits = 0;
  let totalNegative = 0;
  const pageReports = [];
  const rawGaps = [];

  for (const page of pages) {
    const pid = cleanText(page.page_id);
    const route = cleanText(page.route_pattern || page.sample_url || page.title || pid);
    const pageControls = collectPageControls(page, controls);
    const formFields = collectFormFields(page);
    const activeControlCount = Math.max(
      pageControls.filter((c) => !c.in_global_nav && cleanText(c.control_kind).toLowerCase() !== 'display').length,
      formFields.length,
    );
    if (cleanText(page?.metadata?.interaction_profile)) hasScannedProfile = true;

    const profile = classifyPageProfile(page, pageControls);
    const special = detectSpecialControls(page, pageControls);
    const isInteractive = profile === 'form_workflow' || profile === 'stateful_widget';
    if (isInteractive) {
      interactivePages += 1;
      if (activeControlCount >= 3 || Object.values(special).some(Boolean)) {
        hasRichInteractive = true;
      }
    } else {
      staticPages += 1;
    }

    const riskBudget = page?.metadata?.risk_profile?.recommended_case_budget || null;
    const quota = computePageQuota(profile, special, activeControlCount, strict, riskBudget);
    const pageUnits = unitsByPage.get(pid) || [];
    const coveredBranches = new Set();
    let pageNegative = 0;

    for (const unit of pageUnits) {
      const classified = classifyScenarioBranches(unit);
      if (classified.isNegative) pageNegative += 1;
      for (const b of classified.branches) coveredBranches.add(b);
    }

    totalUnits += pageUnits.length;
    totalNegative += pageNegative;

    const pageGaps = [];
    if (pageUnits.length < quota.min_cases) {
      pageGaps.push({
        code: 'insufficient_page_case_quota',
        route,
        message: `页面 ${route}（${profile}）用例数不足：当前 ${pageUnits.length} 条，至少需 ${quota.min_cases} 条（缺 ${quota.min_cases - pageUnits.length} 条）`,
      });
    }
    const explosionLimit = quota.max_recommended * 2 + (special.disabled_control || special.constrained_input ? 2 : 0);
    if (pageUnits.length > explosionLimit) {
      pageGaps.push({
        code: 'atomic_case_explosion',
        route,
        message: `页面 ${route}（${profile}）疑似原子爆炸：当前 ${pageUnits.length} 条，超过人类粒度上限 ${explosionLimit} 条，请合并为多步组合场景`,
      });
    }
    if (pageNegative < quota.min_negative) {
      pageGaps.push({
        code: 'insufficient_page_negative_quota',
        route,
        message: `页面 ${route}（${profile}）负例/异常分支不足：当前 ${pageNegative} 条，至少需 ${quota.min_negative} 条（缺 ${quota.min_negative - pageNegative} 条）`,
      });
    }
    pageGaps.push(...buildSpecialControlGaps(route, special, coveredBranches, isInteractive));
    rawGaps.push(...pageGaps);

    pageReports.push({
      page_id: pid,
      route,
      profile,
      risk_level: page?.metadata?.risk_profile?.risk_level || (isInteractive ? 'medium' : 'low'),
      active_controls: activeControlCount,
      special_controls: Object.entries(special)
        .filter(([, active]) => active)
        .map(([key]) => key),
      quota,
      actual: {
        cases: pageUnits.length,
        negative_cases: pageNegative,
        branches: [...coveredBranches],
      },
      gaps: pageGaps.map((g) => g.message),
      passed: pageGaps.length === 0,
    });
  }

  const negativeRatio = totalUnits > 0 ? Number((totalNegative / totalUnits).toFixed(4)) : 0;
  const targetRatio = strict ? minNegativeRatio : Math.min(minNegativeRatio, 0.4);
  if (interactivePages > 0 && (strict || pages.length >= 2) && totalUnits > 0 && negativeRatio < targetRatio) {
    const needed = Math.max(1, Math.ceil(totalUnits * targetRatio) - totalNegative);
    rawGaps.push({
      code: 'insufficient_negative_ratio',
      route: '*',
      message: `全局高价值负例/异常分支占比 ${Math.round(negativeRatio * 100)}% 低于阈值 ${Math.round(targetRatio * 100)}%（当前 ${totalNegative}/${totalUnits}，至少需补 ${needed} 条负例）`,
    });
  }

  const shouldEnforce =
    enforce === true
    || strict === true
    || (enforce !== false && !autoGenerated && hasScannedProfile && hasRichInteractive);

  const severity = shouldEnforce ? 'error' : 'warning';
  const issues = rawGaps.map((gap) => ({
    code: gap.code,
    severity,
    route: gap.route,
    message: gap.message,
  }));

  return {
    evaluated: true,
    enforced: shouldEnforce,
    passed: shouldEnforce ? issues.length === 0 : true,
    pages: pageReports,
    issues,
    gap_list: rawGaps.map((g) => g.message),
    summary: {
      total_pages: pages.length,
      interactive_pages: interactivePages,
      static_pages: staticPages,
      total_cases: totalUnits,
      negative_cases: totalNegative,
      negative_ratio: negativeRatio,
      target_negative_ratio: targetRatio,
    },
  };
}

export function evaluateDesignBranchQuota(arg1 = {}, maybeCases = undefined, extraOpts = {}) {
  if (isRecord(arg1) && Array.isArray(arg1.pages) && !Object.hasOwn(arg1, 'inventory')) {
    return evaluateBranchQuota({
      inventory: arg1,
      cases: Array.isArray(maybeCases) ? maybeCases : [],
      ...(isRecord(extraOpts) ? extraOpts : {}),
    });
  }
  return evaluateBranchQuota(arg1);
}
