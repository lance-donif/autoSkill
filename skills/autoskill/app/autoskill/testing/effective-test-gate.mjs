// Effective functional UI test depth and causal post-state assertion gate.
// Rejects zero-action probes on interactive pages, incomplete 1-step form writes without trigger/value oracle,
// shallow <3-step interactive case documentation, and tautological static-heading / button-label assertions.

import { functionalExpected, functionalSteps, MISSING_STEPS } from '../case-document.mjs';
import { isRecord } from '../files.mjs';
import { getPageInventoryProfile } from '../inventory/batch-scanner.mjs';
import { normalizeRoutePattern } from '../inventory/deduplicate.mjs';
import { workspace } from '../paths.mjs';

const INTERACTIVE_ACTIONS = new Set([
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

const FIELD_WRITE_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'upload']);
const TRIGGER_ACTIONS = new Set(['click', 'dblclick', 'press', 'drag', 'dialog']);
const PROPERTY_ASSERTIONS = new Set([
  'value',
  'checked',
  'attribute',
  'enabled',
  'disabled',
  'count',
  'min_count',
  'url_contains',
  'url_equals',
  'delta',
  'changed',
  'transition',
  'persisted',
  'appears',
  'disappears',
]);

const BOILERPLATE_EXPECTED_RE = /^.{0,80}符合业务预期[。.]?$/;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normLower(value) {
  return cleanText(value).toLowerCase();
}

export class EffectiveTestGateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'EffectiveTestGateError';
    this.code = code;
    this.details = details;
  }
}

function isLoginPrerequisiteCase(caseObj, rawItem = null) {
  if (rawItem?.as_login === true || caseObj?.as_login === true) return true;
  if (caseObj?.extensions?.as_login === true) return true;
  const tags = Array.isArray(caseObj?.tags) ? caseObj.tags : [];
  return tags.some((t) => /^(?:login|auth[-_]?prerequisite|as[-_]?login)$/i.test(cleanText(t)));
}

function collectCaseActionsAndAssertions(automation) {
  const rawActions = Array.isArray(automation?.actions) ? automation.actions.filter(isRecord) : [];
  const rawAsserts = Array.isArray(automation?.assertions) ? automation.assertions.filter(isRecord) : [];
  const interactiveActions = rawActions.filter((step) => INTERACTIVE_ACTIONS.has(cleanText(step.action).toLowerCase()));
  const inlineAssertions = rawActions.filter((step) => Object.hasOwn(step, 'assertion') && cleanText(step.assertion));
  const allAssertions = [...inlineAssertions, ...rawAsserts];
  const startRoute = cleanText(automation?.start_url) ? normalizeRoutePattern(cleanText(automation?.start_url)) : '';
  const hasMidCaseNavigation = rawActions.some(
    (step, idx) =>
      idx > 0
      && cleanText(step.action).toLowerCase() === 'goto'
      && (!startRoute || normalizeRoutePattern(cleanText(step.url)) !== startRoute),
  );
  return { rawActions, interactiveActions, allAssertions, hasMidCaseNavigation };
}

function extractClickedButtonLabels(interactiveActions) {
  const labels = new Set();
  for (const step of interactiveActions) {
    const op = cleanText(step.action).toLowerCase();
    if (op !== 'click' && op !== 'dblclick') continue;
    const locs = Array.isArray(step.locators) ? step.locators : [];
    const isLink = locs.some((loc) => normLower(loc?.role) === 'link' || /^a(?:\b|[#.[])/i.test(cleanText(loc?.value)));
    if (isLink) continue;
    for (const loc of locs) {
      if (!isRecord(loc)) continue;
      if (loc.by === 'role' && normLower(loc.role) === 'button' && cleanText(loc.name)) {
        labels.add(normLower(loc.name));
      } else if (loc.by === 'text' && cleanText(loc.value)) {
        labels.add(normLower(loc.value));
      }
    }
  }
  return labels;
}

function checkButtonSelfTautology(caseId, interactiveActions, allAssertions, hasMidCaseNavigation) {
  if (!interactiveActions.length || !allAssertions.length || hasMidCaseNavigation) return null;
  const clickedLabels = extractClickedButtonLabels(interactiveActions);
  if (!clickedLabels.size) return null;
  const allSelfButtonContains = allAssertions.every((a) => {
    const kind = normLower(a.assertion);
    if (kind !== 'contains') return false;
    const exp = normLower(a.expected);
    return Boolean(exp && clickedLabels.has(exp));
  });
  if (!allSelfButtonContains) return null;
  const sample = [...clickedLabels][0];
  return new EffectiveTestGateError(
    'TAUTOLOGICAL_STATIC_ASSERTION',
    `用例 ${caseId} 点击触发控件「${sample}」后，仅断言了该按钮自身的固定文本「${sample}」，未验证点击产出的任何业务结果或 DOM 后态变化（无效伪断言）；请改为断言点击后变化的结果节点、属性值、列表项或跳转 URL。`,
    { case_id: caseId, button_label: sample },
  );
}

function checkBaselineHeadingTautology(caseId, pageProfile, interactiveActions, allAssertions, hasMidCaseNavigation) {
  if (!interactiveActions.length || !allAssertions.length || hasMidCaseNavigation) return null;
  const headings = new Set((pageProfile?.baseline_headings || []).map(normLower).filter(Boolean));
  const btnLabels = new Set((pageProfile?.baseline_button_labels || []).map(normLower).filter(Boolean));
  if (!headings.size && !btnLabels.size) return null;

  const onlyStaticBaseline = allAssertions.every((a) => {
    const kind = normLower(a.assertion);
    if (kind !== 'contains') return false;
    const exp = normLower(a.expected);
    return Boolean(exp && (headings.has(exp) || btnLabels.has(exp)));
  });
  if (!onlyStaticBaseline) return null;
  const matched = cleanText(allAssertions[0]?.expected);
  return new EffectiveTestGateError(
    'TAUTOLOGICAL_STATIC_ASSERTION',
    `用例 ${caseId} 执行交互动作后仅断言了页面初始固有的静态标题/按钮文本「${matched}」，操作未生效也会假阳性通过（无效测试）；请改为断言受影响控件的 value/checked/attribute、校验提示、结果容器动态文本或提交后 url_contains。`,
    { case_id: caseId, baseline_text: matched, route: pageProfile?.route_pattern },
  );
}

function isInitialConstraintInspectionCase(caseObj, pageProfile, allAssertions) {
  if (Array.isArray(pageProfile?.onload_dialogs) && pageProfile.onload_dialogs.length > 0) {
    return true;
  }
  const hasPropertyOracle = allAssertions.some((a) => {
    const kind = normLower(a.assertion);
    return ['attribute', 'enabled', 'disabled', 'value', 'checked', 'count'].includes(kind);
  });
  if (!hasPropertyOracle) return false;
  const blob = `${cleanText(caseObj?.title)} ${(caseObj?.steps || []).join(' ')} ${cleanText(caseObj?.expected)}`;
  return /(?:只读|禁用|不可编辑|默认值|初始状态|readonly|disabled|default\s*value)/i.test(blob);
}

function checkInteractivePageActions(caseId, caseObj, pageProfile, interactiveActions, allAssertions, hasMidCaseNavigation) {
  const profile = pageProfile?.interaction_profile;
  if (profile !== 'form_workflow' && profile !== 'stateful_widget') return null;
  if (interactiveActions.length > 0 || hasMidCaseNavigation) return null;
  if (isInitialConstraintInspectionCase(caseObj, pageProfile, allAssertions)) return null;

  const activeControls = (pageProfile.controls || [])
    .filter((c) => !c.in_global_nav && c.control_kind !== 'display')
    .slice(0, 6)
    .map((c) => `${c.role || c.tag}(${c.label || c.name || c.selector})`)
    .join('、');

  return new EffectiveTestGateError(
    'INTERACTIVE_PAGE_REQUIRES_ACTIONS',
    `用例 ${caseId} 目标页（${pageProfile.route_pattern}）属于可交互页面（含控件：${activeControls || '表单/按钮'}），禁止零交互动作仅打开页面看静态文本；请执行真实交互链（输入/选择/勾选/点击/拖拽/弹窗处理）并断言因果后态结果。`,
    { case_id: caseId, route: pageProfile.route_pattern, profile },
  );
}

function checkFormWorkflowCompletion(caseId, pageProfile, interactiveActions, allAssertions) {
  if (pageProfile?.interaction_profile !== 'form_workflow') return null;
  const hasSubmitButton = (pageProfile.forms || []).some((f) => Boolean(f.submit_selector));
  if (!hasSubmitButton) return null;

  const fieldWrites = interactiveActions.filter((s) => FIELD_WRITE_ACTIONS.has(normLower(s.action)));
  const triggers = interactiveActions.filter((s) => TRIGGER_ACTIONS.has(normLower(s.action)));
  const hasPropertyAssert = allAssertions.some((a) => PROPERTY_ASSERTIONS.has(normLower(a.assertion)));

  if (fieldWrites.length > 0 && triggers.length === 0 && !hasPropertyAssert) {
    const submitSel = pageProfile.forms.find((f) => f.submit_selector)?.submit_selector || 'button[type=submit]';
    return new EffectiveTestGateError(
      'INCOMPLETE_FORM_WORKFLOW',
      `用例 ${caseId} 在表单页（${pageProfile.route_pattern}）填写控件后既未点击提交触发器（如 ${submitSel}），也未断言控件 value/checked/attribute 或校验反馈；请补全「输入 → 提交/触发 → 结果/参数核验」完整闭环。`,
      { case_id: caseId, route: pageProfile.route_pattern, submit_selector: submitSel },
    );
  }
  return null;
}

function checkMultiStepDocumentationDepth(caseId, caseObj, pageProfile, interactiveActions, allAssertions) {
  const profile = pageProfile?.interaction_profile;
  if (profile !== 'form_workflow' && profile !== 'stateful_widget') return null;

  const steps = functionalSteps(caseObj).filter((s) => s && s !== MISSING_STEPS);
  const expectedText = cleanText(functionalExpected(caseObj));

  if (steps.length < 3) {
    return new EffectiveTestGateError(
      'SHALLOW_CASE_STEPS',
      `用例 ${caseId} 目标页（${pageProfile.route_pattern}）为可交互页面，当前业务步骤仅 ${steps.length} 步（步骤过少，未形成有效测试闭环）；请编写并执行至少 3 步完整业务步骤（例如：1. 打开页面核对控件初态 → 2. 输入/选择/切换目标数据 → 3. 触发动作并核验具体后态变化）。`,
      { case_id: caseId, step_count: steps.length, route: pageProfile.route_pattern },
    );
  }
  if (!expectedText || BOILERPLATE_EXPECTED_RE.test(expectedText)) {
    return new EffectiveTestGateError(
      'VAGUE_EXPECTED_OUTCOME',
      `用例 ${caseId} 的预期结果过于空泛（「${expectedText || '空'}」），必须写明可观察的具体业务后态（如具体回显文本、控件值、状态变化或跳转路径参数）。`,
      { case_id: caseId },
    );
  }
  if (steps.length >= 4 && interactiveActions.length + allAssertions.length < 2) {
    return new EffectiveTestGateError(
      'STEP_ACTION_MISMATCH',
      `用例 ${caseId} 文档声明了 ${steps.length} 步业务操作，但实际仅录制了 ${interactiveActions.length} 个交互动作与 ${allAssertions.length} 条断言；请确保每一步关键业务操作和核验均在真实浏览器中执行。`,
      { case_id: caseId, step_count: steps.length, action_count: interactiveActions.length },
    );
  }
  return null;
}

export function evaluateEffectiveUiCase(projectId, caseObj, { rawItem = null, pageProfile = undefined, root = workspace() } = {}) {
  if (!isRecord(caseObj) || caseObj.kind !== 'ui') return { ok: true };
  if (isLoginPrerequisiteCase(caseObj, rawItem)) return { ok: true, skipped: 'login_prerequisite' };

  const auto = caseObj.extensions?.automation;
  if (!isRecord(auto)) return { ok: true };
  const caseId = cleanText(caseObj.id || 'TC-UI');
  const { interactiveActions, allAssertions, hasMidCaseNavigation } = collectCaseActionsAndAssertions(auto);

  const selfBtnErr = checkButtonSelfTautology(caseId, interactiveActions, allAssertions, hasMidCaseNavigation);
  if (selfBtnErr) return { ok: false, error: selfBtnErr };

  const profile = pageProfile !== undefined
    ? pageProfile
    : (projectId && auto.start_url ? getPageInventoryProfile(projectId, auto.start_url, { root }) : null);

  if (!profile) return { ok: true };

  const zeroActErr = checkInteractivePageActions(caseId, caseObj, profile, interactiveActions, allAssertions, hasMidCaseNavigation);
  if (zeroActErr) return { ok: false, error: zeroActErr };

  const headingTautErr = checkBaselineHeadingTautology(caseId, profile, interactiveActions, allAssertions, hasMidCaseNavigation);
  if (headingTautErr) return { ok: false, error: headingTautErr };

  const formErr = checkFormWorkflowCompletion(caseId, profile, interactiveActions, allAssertions);
  if (formErr) return { ok: false, error: formErr };

  const stepDepthErr = checkMultiStepDocumentationDepth(caseId, caseObj, profile, interactiveActions, allAssertions);
  if (stepDepthErr) return { ok: false, error: stepDepthErr };

  return { ok: true, profile: profile.interaction_profile };
}

export function assertEffectiveUiCase(projectId, caseObj, options = {}) {
  const verdict = evaluateEffectiveUiCase(projectId, caseObj, options);
  if (!verdict.ok && verdict.error) {
    throw verdict.error;
  }
  return verdict;
}
