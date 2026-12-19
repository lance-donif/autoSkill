// Effective functional UI test depth and causal post-state assertion gate.
// Rejects zero-action probes on interactive pages, incomplete 1-step form writes without trigger/value oracle,
// shallow <3-step interactive case documentation, boilerplate expected text, start_url/self-echo assertions,
// and tautological static-heading / button-label assertions.

import { functionalExpected, functionalSteps, MISSING_STEPS } from '../case-document.mts';
import { isRecord } from '../files.mts';
import { getPageInventoryProfile } from '../inventory/batch-scanner.mts';
import { normalizeRoutePattern } from '../inventory/deduplicate.mts';
import { workspace } from '../paths.mts';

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
const URL_ASSERTIONS = new Set(['url_contains', 'url_equals']);
const SELF_ECHO_ASSERTIONS = new Set(['value', 'checked']);
const TAUTOLOGY_TEXT_ASSERTIONS = new Set(['contains', 'equals', 'text', 'visible', 'title']);
const NAV_ONLY_ACTIONS = new Set(['reload', 'goto', 'open']);
const COUNT_ONLY_ASSERTIONS = new Set(['count', 'min_count']);
const WEAK_STATIC_ASSERTIONS = new Set(['visible', 'title']);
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

export const STYLE_ONLY_ASSERTION = 'STYLE_ONLY_ASSERTION';
export const UNSCOPED_BODY_CONTAINS = 'UNSCOPED_BODY_CONTAINS';

const STYLE_ONLY_ASSERTIONS = new Set([
  'style',
  'css',
  'color',
  'class',
  'visible',
  'hidden',
  'font',
  'width',
  'height',
  'opacity',
]);
const STYLE_ATTRIBUTE_RE =
  /^(?:style|class|color|background(?:-color)?|font(?:-[a-z-]+)?|width|height|opacity|display|visibility)$/i;
const UNSCOPED_BODY_SELECTOR_RE = /^(?:css\s*=\s*)?(?:html\s*>\s*)?body$/i;

const BOILERPLATE_EXPECTED_LINE_PATTERNS = [
  /^.{0,80}符合业务预期$/,
  /^页面(?:与控件|及控件)?(?:正常加载|加载正常)(?:且初始状态渲染完整|无报错|无异常)?$/,
  /^页面(?:与|及)控件初始状态正常渲染$/,
  /^(?:核心)?(?:控件)?交互(?:操作|动作|与边界(?:处理|操作))?(?:执行成功)?(?:生效|正常生效|通过)(?:且无未预期异常|无异常|无报错)?$/,
  /^交互或渲染核验通过$/,
  /^后态断言(?:通过|一致|与(?:页面)?(?:实际表现|预期结果)一致)$/,
];

const INTERACTIVE_STEP_CLAIM_RE =
  /(?:填写|键入|拖拽|上传|单击|双击|取消勾选|输入(?!框|域|项|控件)|点击(?!区|区域|热区)|(?<!未|不|默认)勾选|选择(?!框|器|项|列表)|提交(?!按钮|控件|提示|状态)|执行.{0,20}(?:操作|交互)|(?:触发|交互|边界)操作|核心交互)/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function normLower(value: unknown): string {
  return cleanText(value).toLowerCase();
}

function isInteractiveProfile(pageProfile: unknown): pageProfile is Record<string, unknown> {
  if (!isPlainRecord(pageProfile)) return false;
  const profile = pageProfile.interaction_profile;
  return profile === 'form_workflow' || profile === 'stateful_widget';
}

export class EffectiveTestGateError extends Error {
  code: string;
  details: Record<string, unknown>;
  status: number;
  isUserError: boolean;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'EffectiveTestGateError';
    this.code = code;
    this.details = details;
    this.status = 400;
    this.isUserError = true;
  }
}

export interface EffectiveUiCaseWarning {
  code: string;
  message: string;
  details: Record<string, unknown>;
}

export interface EffectiveUiCaseOptions {
  rawItem?: unknown;
  pageProfile?: unknown;
  root?: string;
}

export interface EffectiveUiCaseVerdict {
  ok: boolean;
  skipped?: string;
  error?: EffectiveTestGateError;
  warnings?: EffectiveUiCaseWarning[];
  profile?: unknown;
}

interface CaseActionsSummary {
  rawActions: Record<string, unknown>[];
  interactiveActions: Record<string, unknown>[];
  allAssertions: Record<string, unknown>[];
  hasMidCaseNavigation: boolean;
}

function isLoginPrerequisiteCase(caseObj: Record<string, unknown>, rawItem: unknown = null): boolean {
  if (isPlainRecord(rawItem) && rawItem.as_login === true) return true;
  if (caseObj.as_login === true) return true;
  if (isPlainRecord(caseObj.extensions) && caseObj.extensions.as_login === true) return true;
  const tags = Array.isArray(caseObj.tags) ? caseObj.tags : [];
  return tags.some((t) => /^(?:login|auth[-_]?prerequisite|as[-_]?login)$/i.test(cleanText(t)));
}

function collectCaseActionsAndAssertions(automation: Record<string, unknown>): CaseActionsSummary {
  const rawActions = Array.isArray(automation.actions) ? automation.actions.filter(isPlainRecord) : [];
  const rawAsserts = Array.isArray(automation.assertions) ? automation.assertions.filter(isPlainRecord) : [];
  const interactiveActions = rawActions.filter((step) => INTERACTIVE_ACTIONS.has(cleanText(step.action).toLowerCase()));
  const inlineAssertions = rawActions.filter((step) => Object.hasOwn(step, 'assertion') && cleanText(step.assertion));
  const allAssertions = [...inlineAssertions, ...rawAsserts];
  const startUrlText = cleanText(automation.start_url);
  const startRoute = startUrlText ? normalizeRoutePattern(startUrlText) : '';
  const hasMidCaseNavigation = rawActions.some(
    (step, idx) =>
      idx > 0
      && cleanText(step.action).toLowerCase() === 'goto'
      && (!startRoute || normalizeRoutePattern(cleanText(step.url)) !== startRoute),
  );
  return { rawActions, interactiveActions, allAssertions, hasMidCaseNavigation };
}

function extractExpectedLines(rawExpected: unknown): string[] {
  return String(rawExpected ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^\d+[.、)）]\s*/, '').replace(/[。.;；!！]+$/, '').trim())
    .filter(Boolean);
}

function isBoilerplateExpectedLine(line: string): boolean {
  return BOILERPLATE_EXPECTED_LINE_PATTERNS.some((pattern) => pattern.test(line));
}

function checkBoilerplateExpected(caseId: string, caseObj: Record<string, unknown>): EffectiveTestGateError | null {
  const rawExpected = functionalExpected(caseObj);
  const lines = extractExpectedLines(rawExpected);
  if (!lines.length || !lines.every(isBoilerplateExpectedLine)) return null;
  return new EffectiveTestGateError(
    'BOILERPLATE_EXPECTED',
    `用例 ${caseId} 的预期结果全部为泛化套话（${lines.slice(0, 3).join('；')}），未写明可观察的具体业务后态；请明确写出具体的回显文本、控件值、状态变化或跳转路径。`,
    { case_id: caseId, expected_lines: lines },
  );
}

function extractUrlPathAndSearch(rawUrl: unknown): string {
  const cleaned = cleanText(rawUrl);
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      return `${parsed.pathname}${parsed.search}`.toLowerCase();
    } catch {
      return cleaned.toLowerCase();
    }
  }
  return cleaned.toLowerCase();
}

function isStartUrlEchoAssertion(assertObj: Record<string, unknown>, startUrl: string): boolean {
  const kind = normLower(assertObj.assertion);
  if (!URL_ASSERTIONS.has(kind)) return false;
  const expected = cleanText(assertObj.expected ?? assertObj.value);
  if (!expected) return true;
  const startLower = cleanText(startUrl).toLowerCase();
  if (!startLower) return false;
  const expLower = expected.toLowerCase();
  if (startLower.includes(expLower)) return true;
  const startPath = extractUrlPathAndSearch(startUrl);
  const expPath = extractUrlPathAndSearch(expected);
  return Boolean(startPath && expPath && startPath.includes(expPath));
}

function checkStartUrlEchoAssertion(
  caseId: string,
  startUrl: string,
  allAssertions: Record<string, unknown>[],
): EffectiveTestGateError | null {
  if (!startUrl || !allAssertions.length) return null;
  if (!allAssertions.every((a) => isStartUrlEchoAssertion(a, startUrl))) return null;
  const first = allAssertions[0];
  const sample = cleanText(first?.expected ?? first?.value);
  return new EffectiveTestGateError(
    'START_URL_ECHO_ASSERTION',
    `用例 ${caseId} 的全部断言仅回显初始地址 start_url（${startUrl}）或其路径子串「${sample}」，未验证任何页面内容变化、状态变化或跳转到新 URL；请补充实质性 DOM/文本/属性或新 URL 断言。`,
    { case_id: caseId, start_url: startUrl, expected: sample },
  );
}

function extractClickedButtonLabels(interactiveActions: Record<string, unknown>[]): Set<string> {
  const labels = new Set<string>();
  for (const step of interactiveActions) {
    const op = cleanText(step.action).toLowerCase();
    if (op !== 'click' && op !== 'dblclick') continue;
    const locs = Array.isArray(step.locators) ? step.locators : [];
    const isLink = locs.some(
      (loc) =>
        isPlainRecord(loc)
        && (normLower(loc.role) === 'link' || /^a(?:\b|[#.[])/i.test(cleanText(loc.value))),
    );
    if (isLink) continue;
    for (const loc of locs) {
      if (!isPlainRecord(loc)) continue;
      if (loc.by === 'role' && normLower(loc.role) === 'button' && cleanText(loc.name)) {
        labels.add(normLower(loc.name));
      } else if (loc.by === 'text' && cleanText(loc.value)) {
        labels.add(normLower(loc.value));
      }
    }
  }
  return labels;
}

function checkButtonSelfTautology(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (!interactiveActions.length || !allAssertions.length || hasMidCaseNavigation) return null;
  const clickedLabels = extractClickedButtonLabels(interactiveActions);
  if (!clickedLabels.size) return null;
  const allSelfButtonStatic = allAssertions.every((a) => {
    const kind = normLower(a.assertion);
    if (!TAUTOLOGY_TEXT_ASSERTIONS.has(kind)) return false;
    const exp = normLower(a.expected ?? a.value ?? a.text);
    if (exp && clickedLabels.has(exp)) return true;
    if (kind === 'visible') {
      const locKeys = extractStepLocatorKeys(a);
      return [...clickedLabels].some((label) =>
        [...locKeys].some((k) => k === `role:button:${label}` || k === `text:${label}`),
      );
    }
    return false;
  });
  if (!allSelfButtonStatic) return null;
  const sample = [...clickedLabels][0] ?? '';
  return new EffectiveTestGateError(
    'TAUTOLOGICAL_STATIC_ASSERTION',
    `用例 ${caseId} 点击触发控件「${sample}」后，仅断言了该按钮自身的固定文本/可见性「${sample}」，未验证点击产出的任何业务结果或 DOM 后态变化（无效伪断言）；请改为断言点击后变化的结果节点、属性值、列表项或跳转 URL。`,
    { case_id: caseId, button_label: sample },
  );
}

function checkBaselineHeadingTautology(
  caseId: string,
  pageProfile: Record<string, unknown>,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (!interactiveActions.length || !allAssertions.length || hasMidCaseNavigation) return null;
  const rawHeadings = Array.isArray(pageProfile.baseline_headings) ? pageProfile.baseline_headings : [];
  const rawBtnLabels = Array.isArray(pageProfile.baseline_button_labels) ? pageProfile.baseline_button_labels : [];
  const headings = new Set(rawHeadings.map(normLower).filter(Boolean));
  const btnLabels = new Set(rawBtnLabels.map(normLower).filter(Boolean));
  if (!headings.size && !btnLabels.size) return null;

  const onlyStaticBaseline = allAssertions.every((a) => {
    const kind = normLower(a.assertion);
    if (!TAUTOLOGY_TEXT_ASSERTIONS.has(kind)) return false;
    const exp = normLower(a.expected ?? a.value ?? a.text);
    return Boolean(exp && (headings.has(exp) || btnLabels.has(exp)));
  });
  if (!onlyStaticBaseline) return null;
  const matched = cleanText(allAssertions[0]?.expected ?? allAssertions[0]?.value ?? allAssertions[0]?.text);
  return new EffectiveTestGateError(
    'TAUTOLOGICAL_STATIC_ASSERTION',
    `用例 ${caseId} 执行交互动作后仅断言了页面初始固有的静态标题/按钮文本/可见性「${matched}」，操作未生效也会假阳性通过（无效测试）；请改为断言受影响控件的 value/checked/attribute、校验提示、结果容器动态文本或提交后 url_contains。`,
    { case_id: caseId, baseline_text: matched, route: pageProfile.route_pattern },
  );
}

function isPureConstraintInspection(
  caseObj: Record<string, unknown>,
  allAssertions: Record<string, unknown>[],
): boolean {
  const hasPropertyOracle = allAssertions.some((a) => {
    const kind = normLower(a.assertion);
    return ['attribute', 'enabled', 'disabled', 'value', 'checked', 'count'].includes(kind);
  });
  if (!hasPropertyOracle) return false;
  const stepsText = Array.isArray(caseObj.steps) ? caseObj.steps.join(' ') : '';
  const blob = `${cleanText(caseObj.title)} ${stepsText} ${cleanText(caseObj.expected)}`;
  return /(?:只读|禁用|不可编辑|默认值|初始状态|readonly|disabled|default\s*value)/i.test(blob);
}

function isInitialConstraintInspectionCase(
  caseObj: Record<string, unknown>,
  pageProfile: Record<string, unknown>,
  allAssertions: Record<string, unknown>[],
): boolean {
  if (Array.isArray(pageProfile.onload_dialogs) && pageProfile.onload_dialogs.length > 0) {
    return true;
  }
  return isPureConstraintInspection(caseObj, allAssertions);
}

function checkInteractivePageActions(
  caseId: string,
  caseObj: Record<string, unknown>,
  pageProfile: Record<string, unknown>,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (!isInteractiveProfile(pageProfile)) return null;
  if (interactiveActions.length > 0 || hasMidCaseNavigation) return null;
  if (isInitialConstraintInspectionCase(caseObj, pageProfile, allAssertions)) return null;

  const controls = Array.isArray(pageProfile.controls) ? pageProfile.controls.filter(isPlainRecord) : [];
  const activeControls = controls
    .filter((c) => !c.in_global_nav && c.control_kind !== 'display')
    .slice(0, 6)
    .map((c) => `${String(c.role || c.tag)}(${String(c.label || c.name || c.selector)})`)
    .join('、');

  return new EffectiveTestGateError(
    'INTERACTIVE_PAGE_REQUIRES_ACTIONS',
    `用例 ${caseId} 目标页（${String(pageProfile.route_pattern)}）属于可交互页面（含控件：${activeControls || '表单/按钮'}），禁止零交互动作仅打开页面看静态文本；请执行真实交互链（输入/选择/勾选/点击/拖拽/弹窗处理）并断言因果后态结果。`,
    { case_id: caseId, route: pageProfile.route_pattern, profile: pageProfile.interaction_profile },
  );
}

function checkZeroInteractionStepMismatch(
  caseId: string,
  caseObj: Record<string, unknown>,
  pageProfile: unknown,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (interactiveActions.length > 0 || hasMidCaseNavigation) return null;
  if (isPureConstraintInspection(caseObj, allAssertions)) return null;

  const rawSteps = functionalSteps(caseObj);
  const steps = (Array.isArray(rawSteps) ? rawSteps : []).filter(
    (s): s is string => typeof s === 'string' && Boolean(s) && s !== MISSING_STEPS,
  );
  const claimsInteraction = steps.some((step) => INTERACTIVE_STEP_CLAIM_RE.test(step));
  if (claimsInteraction) {
    return new EffectiveTestGateError(
      'STEP_ACTION_MISMATCH',
      `用例 ${caseId} 文档步骤声称执行了交互动作，但实际录制的交互动作为 0；请补全真实浏览器交互动作，或若为纯展示页请如实描述展示核验步骤。`,
      { case_id: caseId, step_count: steps.length, action_count: 0 },
    );
  }

  if (isInteractiveProfile(pageProfile) && steps.length >= 2) {
    return new EffectiveTestGateError(
      'ZERO_INTERACTION_STEPS',
      `用例 ${caseId} 目标页（${String(pageProfile.route_pattern)}）属于可交互页面且文档声明了 ${steps.length} 步流程，但未录制任何交互动作；请补全真实交互链并断言后态变化。`,
      { case_id: caseId, step_count: steps.length, action_count: 0, route: pageProfile.route_pattern },
    );
  }
  return null;
}

function extractStepLocatorKeys(step: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  const locs: unknown[] = [];
  if (Array.isArray(step.locators)) locs.push(...step.locators);
  if (isPlainRecord(step.locator)) locs.push(step.locator);
  for (const loc of locs) {
    if (!isPlainRecord(loc)) continue;
    const by = normLower(loc.by);
    if (by === 'role' && cleanText(loc.role)) {
      keys.add(`role:${normLower(loc.role)}:${normLower(loc.name)}`);
    } else if (by && cleanText(loc.value)) {
      keys.add(`${by}:${normLower(loc.value)}`);
    }
  }
  if (cleanText(step.selector)) keys.add(`sel:${normLower(step.selector)}`);
  if (cleanText(step.target)) keys.add(`tgt:${normLower(step.target)}`);
  return keys;
}

function isSelfEchoPropertyAssertion(
  assertObj: Record<string, unknown>,
  fieldWrites: Record<string, unknown>[],
): boolean {
  const kind = normLower(assertObj.assertion);
  if (!SELF_ECHO_ASSERTIONS.has(kind)) return false;
  const assertKeys = extractStepLocatorKeys(assertObj);
  if (!assertKeys.size) return false;
  const exp = normLower(assertObj.expected ?? assertObj.value);
  return fieldWrites.some((write) => {
    const op = normLower(write.action);
    const writeKeys = extractStepLocatorKeys(write);
    const overlaps = [...assertKeys].some((k) => writeKeys.has(k));
    if (!overlaps) return false;
    if (kind === 'value') {
      return normLower(write.value ?? write.text) === exp;
    }
    return (op === 'check' && (exp === 'true' || exp === 'checked'))
      || (op === 'uncheck' && (exp === 'false' || exp === 'unchecked'));
  });
}

function checkGlobalSelfEchoAssertion(
  caseId: string,
  startUrl: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (hasMidCaseNavigation || !allAssertions.length) return null;
  const fieldWrites = interactiveActions.filter((s) => FIELD_WRITE_ACTIONS.has(normLower(s.action)));
  if (!fieldWrites.length) return null;

  const hasSelfEcho = allAssertions.some((a) => isSelfEchoPropertyAssertion(a, fieldWrites));
  if (!hasSelfEcho) return null;
  const onlySelfEchoOrStartUrl = allAssertions.every(
    (a) => isSelfEchoPropertyAssertion(a, fieldWrites) || isStartUrlEchoAssertion(a, startUrl),
  );
  if (!onlySelfEchoOrStartUrl) return null;

  return new EffectiveTestGateError(
    'SELF_ECHO_ASSERTION',
    `用例 ${caseId} 的全部断言只是回读同一控件刚写入的值或 start_url（自回显伪断言），未验证任何提交/触发后态变化；请补充至少一条非自回显的业务后态、状态变化或新 URL 断言。`,
    { case_id: caseId, write_count: fieldWrites.length },
  );
}

function hasSubmitCoverageClaim(caseObj: Record<string, unknown>): boolean {
  const ext = isPlainRecord(caseObj.extensions) ? caseObj.extensions : null;
  const caseBinding = isPlainRecord(caseObj.design_binding) ? caseObj.design_binding : null;
  const extBinding = ext && isPlainRecord(ext.design_binding) ? ext.design_binding : null;
  const tokens = [
    ...(Array.isArray(caseObj.covers) ? caseObj.covers : []),
    ...(ext && Array.isArray(ext.covers) ? ext.covers : []),
    caseBinding?.scenario_id,
    extBinding?.scenario_id,
  ].map(cleanText).filter(Boolean);
  return tokens.some((t) => /(?:SUBMIT|ACTION_SUCCESS|ACTION_REJECT|FORM_SUBMIT|DIALOG)/i.test(t));
}

function checkFormWorkflowCompletion(
  caseId: string,
  caseObj: Record<string, unknown>,
  pageProfile: Record<string, unknown>,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (pageProfile.interaction_profile !== 'form_workflow') return null;
  const forms = Array.isArray(pageProfile.forms) ? pageProfile.forms.filter(isPlainRecord) : [];
  const hasSubmitButton = forms.some((f) => Boolean(f.submit_selector));
  if (!hasSubmitButton) return null;

  const fieldWrites = interactiveActions.filter((s) => FIELD_WRITE_ACTIONS.has(normLower(s.action)));
  const triggers = interactiveActions.filter((s) => TRIGGER_ACTIONS.has(normLower(s.action)));
  if (triggers.length > 0 || hasMidCaseNavigation) return null;

  const submitForm = forms.find((f) => f.submit_selector);
  const submitSel = cleanText(submitForm?.submit_selector) || 'button[type=submit]';
  if (hasSubmitCoverageClaim(caseObj)) {
    return new EffectiveTestGateError(
      'INCOMPLETE_FORM_WORKFLOW',
      `用例 ${caseId} 声明覆盖提交或动作结果场景，但在表单页（${String(pageProfile.route_pattern)}）未点击提交触发器（如 ${submitSel}）也未发生跳转；请补全「输入 → 提交/触发 → 结果或弹窗核验」完整闭环。`,
      { case_id: caseId, route: pageProfile.route_pattern, submit_selector: submitSel },
    );
  }

  const onlySelectOrToggleWrites = fieldWrites.length > 0
    && fieldWrites.every((w) => ['select', 'check', 'uncheck'].includes(normLower(w.action)));
  const writtenKeys = new Set<string>();
  for (const write of fieldWrites) {
    for (const key of extractStepLocatorKeys(write)) writtenKeys.add(key);
  }
  const hasCrossControlIsolationAssertion = onlySelectOrToggleWrites && allAssertions.some((a) => {
    const kind = normLower(a.assertion);
    if (!['contains', 'equals', 'text', 'not_contains'].includes(kind)) return false;
    if (isBodyOrHtmlTarget(a)) return false;
    const assertKeys = extractStepLocatorKeys(a);
    if (!assertKeys.size) return false;
    return ![...assertKeys].some((k) => writtenKeys.has(k));
  });

  const meaningfulProps = allAssertions.filter(
    (a) => PROPERTY_ASSERTIONS.has(normLower(a.assertion)) && !isSelfEchoPropertyAssertion(a, fieldWrites),
  );
  if (fieldWrites.length > 0 && fieldWrites.length <= 2 && meaningfulProps.length === 0 && !hasCrossControlIsolationAssertion) {
    return new EffectiveTestGateError(
      'INCOMPLETE_FORM_WORKFLOW',
      `用例 ${caseId} 在表单页（${String(pageProfile.route_pattern)}）填写控件后既未点击提交触发器（如 ${submitSel}），也未断言非自回显的业务后态变化；请补全「输入 → 提交/触发 → 结果/弹窗/参数核验」完整闭环。`,
      { case_id: caseId, route: pageProfile.route_pattern, submit_selector: submitSel },
    );
  }
  return null;
}

function checkMultiStepDocumentationDepth(
  caseId: string,
  caseObj: Record<string, unknown>,
  pageProfile: Record<string, unknown>,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveTestGateError | null {
  if (!isInteractiveProfile(pageProfile)) return null;

  const rawSteps = functionalSteps(caseObj);
  const steps = (Array.isArray(rawSteps) ? rawSteps : []).filter(
    (s): s is string => typeof s === 'string' && Boolean(s) && s !== MISSING_STEPS,
  );
  const expectedText = cleanText(functionalExpected(caseObj));

  if (steps.length < 3) {
    return new EffectiveTestGateError(
      'SHALLOW_CASE_STEPS',
      `用例 ${caseId} 目标页（${String(pageProfile.route_pattern)}）为可交互页面，当前业务步骤仅 ${steps.length} 步（步骤过少，未形成有效测试闭环）；请编写并执行至少 3 步完整业务步骤（例如：1. 打开页面核对控件初态 → 2. 输入/选择/切换目标数据 → 3. 触发动作并核验具体后态变化）。`,
      { case_id: caseId, step_count: steps.length, route: pageProfile.route_pattern },
    );
  }
  if (!expectedText) {
    return new EffectiveTestGateError(
      'VAGUE_EXPECTED_OUTCOME',
      `用例 ${caseId} 的预期结果为空，必须写明可观察的具体业务后态（如具体回显文本、控件值、状态变化或跳转路径参数）。`,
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

function hasNonDisplayControls(pageProfile: Record<string, unknown>): boolean {
  const controls = Array.isArray(pageProfile.controls) ? pageProfile.controls.filter(isPlainRecord) : [];
  return controls.some((c) => !c.in_global_nav && normLower(c.control_kind) !== 'display');
}

export function checkReloadOnlyProbe(
  caseId: string,
  caseObj: Record<string, unknown>,
  pageProfile: Record<string, unknown>,
  rawActions: Record<string, unknown>[],
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (hasMidCaseNavigation || interactiveActions.length > 0) return null;
  if (!isInteractiveProfile(pageProfile) || !hasNonDisplayControls(pageProfile)) return null;
  if (isInitialConstraintInspectionCase(caseObj, pageProfile, allAssertions)) return null;

  const actionSteps = rawActions.filter((step) => cleanText(step.action));
  if (!actionSteps.length) return null;
  const navOps = actionSteps.map((step) => normLower(step.action));
  if (!navOps.every((op) => NAV_ONLY_ACTIONS.has(op))) return null;
  if (!navOps.includes('reload') && navOps.length <= 1) return null;

  return new EffectiveTestGateError(
    'RELOAD_ONLY_PROBE',
    `用例 ${caseId} 目标页（${String(pageProfile.route_pattern)}）存在可交互控件，但用例仅执行了刷新/跳转动作（${navOps.join(' → ')}）且零交互动作；请执行真实交互链并断言业务后态变化。`,
    { case_id: caseId, route: pageProfile.route_pattern, actions: navOps },
  );
}

export function checkCountOnlyAssertion(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveTestGateError | null {
  if (!allAssertions.length) return null;
  const isMutating = interactiveActions.some((step) => {
    const op = normLower(step.action);
    return FIELD_WRITE_ACTIONS.has(op) || TRIGGER_ACTIONS.has(op);
  });
  if (!isMutating) return null;
  if (!allAssertions.every((a) => COUNT_ONLY_ASSERTIONS.has(normLower(a.assertion)))) return null;

  return new EffectiveTestGateError(
    'COUNT_ONLY_ASSERTION',
    `用例 ${caseId} 执行了变更/触发动作，但全部断言仅校验了元素数量（count/min_count），缺少 delta、状态变化或文本内容核验；请补充实质性后态断言。`,
    { case_id: caseId, assertion_count: allAssertions.length },
  );
}

export function checkWeakPostconditionAfterClick(
  caseId: string,
  pageProfile: Record<string, unknown> | null,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
  hasMidCaseNavigation: boolean,
): EffectiveTestGateError | null {
  if (hasMidCaseNavigation || !allAssertions.length) return null;
  const hasActionButtonClick = interactiveActions.some((step) => {
    const op = normLower(step.action);
    if (op !== 'click' && op !== 'dblclick') return false;
    const locs = Array.isArray(step.locators) ? step.locators : [];
    const isLink = locs.some(
      (loc) =>
        isPlainRecord(loc)
        && (normLower(loc.role) === 'link' || /^a(?:\b|[#.[])/i.test(cleanText(loc.value))),
    );
    return !isLink;
  });
  if (!hasActionButtonClick) return null;

  const clickedLabels = extractClickedButtonLabels(interactiveActions);
  const clickTargetsTitle = [...clickedLabels].some((lbl) => /title|标题/.test(lbl));
  const rawHeadings = pageProfile && Array.isArray(pageProfile.baseline_headings) ? pageProfile.baseline_headings : [];
  const rawBtnLabels = pageProfile && Array.isArray(pageProfile.baseline_button_labels) ? pageProfile.baseline_button_labels : [];
  const baselinePageTitle = normLower(pageProfile?.title ?? pageProfile?.page_title);
  const headings = new Set(rawHeadings.map(normLower).filter(Boolean));
  if (baselinePageTitle) headings.add(baselinePageTitle);
  const btnLabels = new Set(rawBtnLabels.map(normLower).filter(Boolean));

  const allWeak = allAssertions.every((a) => {
    const kind = normLower(a.assertion);
    if (kind === 'title') {
      const exp = normLower(a.expected ?? a.value ?? a.text);
      if (
        exp
        && !headings.has(exp)
        && !btnLabels.has(exp)
        && !clickedLabels.has(exp)
        && (clickTargetsTitle || Boolean(baselinePageTitle))
      ) {
        return false;
      }
      return true;
    }
    if (WEAK_STATIC_ASSERTIONS.has(kind)) return true;
    if (!TAUTOLOGY_TEXT_ASSERTIONS.has(kind)) return false;
    const exp = normLower(a.expected ?? a.value ?? a.text);
    return Boolean(exp && (headings.has(exp) || btnLabels.has(exp) || clickedLabels.has(exp)));
  });
  if (!allWeak) return null;

  return new EffectiveTestGateError(
    'WEAK_POSTCONDITION_AFTER_CLICK',
    `用例 ${caseId} 点击交互按钮后，仅配对了静态 visible/title 或与状态变化无关的初始基线标题断言；请补充受影响节点的文本/属性/数量 delta 或 URL 变化断言。`,
    { case_id: caseId, assertion_count: allAssertions.length },
  );
}

function isMutatingInteractiveAction(step: Record<string, unknown>): boolean {
  const op = normLower(step.action);
  return FIELD_WRITE_ACTIONS.has(op) || TRIGGER_ACTIONS.has(op);
}

export function isStyleOnlyAssertion(assertObj: Record<string, unknown>): boolean {
  const kind = normLower(assertObj.assertion);
  if (STYLE_ONLY_ASSERTIONS.has(kind)) return true;
  if (kind === 'attribute') {
    const attrName = cleanText(assertObj.attribute ?? assertObj.attr ?? assertObj.name ?? assertObj.property);
    return Boolean(attrName && STYLE_ATTRIBUTE_RE.test(attrName));
  }
  return false;
}

export function checkStyleOnlyAssertion(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveTestGateError | null {
  if (!allAssertions.length || !interactiveActions.some(isMutatingInteractiveAction)) return null;
  if (!allAssertions.every(isStyleOnlyAssertion)) return null;
  const kinds = [...new Set(allAssertions.map((a) => normLower(a.assertion)).filter(Boolean))];
  return new EffectiveTestGateError(
    STYLE_ONLY_ASSERTION,
    `用例 ${caseId} 执行变更/触发动作后，全部断言仅检查视觉/样式属性（${kinds.join(', ')}），缺少功能性 value/text/checked/URL/count-delta 后态校验；请优先补充业务结果断言。`,
    { case_id: caseId, assertion_count: allAssertions.length, assertion_kinds: kinds },
  );
}

function isBodyTargetSelector(raw: unknown): boolean {
  return UNSCOPED_BODY_SELECTOR_RE.test(cleanText(raw));
}

function assertionTargetsBody(assertObj: Record<string, unknown>): boolean {
  if (isBodyTargetSelector(assertObj.target) || isBodyTargetSelector(assertObj.selector)) return true;
  const locs: unknown[] = [];
  if (assertObj.locator !== undefined) locs.push(assertObj.locator);
  if (Array.isArray(assertObj.locators)) locs.push(...assertObj.locators);
  return locs.some((loc) => {
    if (typeof loc === 'string') return isBodyTargetSelector(loc);
    if (!isPlainRecord(loc)) return false;
    const by = normLower(loc.by);
    return (by === 'css' || !by) && isBodyTargetSelector(loc.value);
  });
}

export function checkUnscopedBodyContains(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveUiCaseWarning | null {
  if (!allAssertions.length || !interactiveActions.some(isMutatingInteractiveAction)) return null;
  const hits = allAssertions.filter(
    (a) => normLower(a.assertion) === 'contains' && assertionTargetsBody(a),
  );
  if (!hits.length) return null;
  const samples = hits
    .slice(0, 3)
    .map((a) => cleanText(a.expected ?? a.value ?? a.text))
    .filter(Boolean);
  return {
    code: UNSCOPED_BODY_CONTAINS,
    message: `用例 ${caseId} 在交互动作后使用了未限定作用域的 body contains 断言（${hits.length} 条），建议收敛到目标结果容器或补充节点 count/delta 断言。`,
    details: { case_id: caseId, count: hits.length, samples },
  };
}

const GESTURE_ACTIONS = new Set(['drag', 'drag_to', 'dragto', 'drop', 'hover', 'mouse_move', 'mousemove']);
const PUNCTUATION_ONLY_RE = /^[\s.,;:!?'"`~@#$%^&*()_+\-=[\]{}|\\/<>]+$/;
const XPATH_BODY_OR_HTML_RE = /^(?:xpath\s*=\s*)?\/+(?:html\/)?body$|^\/+html$/i;

function isBodyOrHtmlTarget(assertObj: Record<string, unknown>): boolean {
  if (assertionTargetsBody(assertObj)) return true;
  const locs: unknown[] = [];
  if (assertObj.target !== undefined) locs.push(assertObj.target);
  if (assertObj.selector !== undefined) locs.push(assertObj.selector);
  if (assertObj.locator !== undefined) locs.push(assertObj.locator);
  if (Array.isArray(assertObj.locators)) locs.push(...assertObj.locators);
  return locs.some((loc) => {
    const raw = typeof loc === 'string' ? loc : (isPlainRecord(loc) ? loc.value : '');
    const cleaned = normLower(raw).replace(/^css\s*=\s*/, '').trim();
    if (cleaned === 'body' || cleaned === 'html' || cleaned === 'html>body' || cleaned === ':root' || cleaned === 'document') {
      return true;
    }
    return XPATH_BODY_OR_HTML_RE.test(cleaned);
  });
}

export function checkWeakBodyContainsAfterGesture(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveTestGateError | null {
  if (!allAssertions.length) return null;
  const hasGesture = interactiveActions.some((a) => GESTURE_ACTIONS.has(normLower(a.action)));
  const hasMutation = hasGesture || interactiveActions.some(isMutatingInteractiveAction);
  if (!hasMutation) return null;
  const substantiveAssertions = allAssertions.filter(
    (a) => normLower(a.assertion) !== 'visible',
  );
  const candidates = substantiveAssertions.length > 0 ? substantiveAssertions : allAssertions;
  const allUnscopedBodyContains = candidates.every(
    (a) => normLower(a.assertion) === 'contains' && isBodyOrHtmlTarget(a),
  );
  if (!allUnscopedBodyContains) return null;
  const weakTokens = candidates
    .map((a) => cleanText(a.expected ?? a.value ?? a.text))
    .filter((tok) => tok.length > 0 && (tok.length <= 1 || PUNCTUATION_ONLY_RE.test(tok) || hasGesture));
  if (!hasGesture && !weakTokens.length) return null;
  const samples = candidates
    .slice(0, 3)
    .map((a) => cleanText(a.expected ?? a.value ?? a.text))
    .filter(Boolean);
  return new EffectiveTestGateError(
    UNSCOPED_BODY_CONTAINS,
    `用例 ${caseId} 在 ${hasGesture ? 'drag/hover 手势' : '交互动作'}后仅使用了未限定作用域的 body/html contains 弱断言（${samples.join(', ')}），容易误判初始页面文案；请改为目标容器选择器或补充状态/坐标/数量变化断言。`,
    { case_id: caseId, count: candidates.length, samples, has_gesture: hasGesture },
  );
}

function collectFunctionalWarnings(
  caseId: string,
  interactiveActions: Record<string, unknown>[],
  allAssertions: Record<string, unknown>[],
): EffectiveUiCaseWarning[] {
  const warnings: EffectiveUiCaseWarning[] = [];
  const styleOnlyErr = checkStyleOnlyAssertion(caseId, interactiveActions, allAssertions);
  if (styleOnlyErr) {
    warnings.push({ code: styleOnlyErr.code, message: styleOnlyErr.message, details: styleOnlyErr.details });
  }
  const bodyContainsWarn = checkUnscopedBodyContains(caseId, interactiveActions, allAssertions);
  if (bodyContainsWarn) warnings.push(bodyContainsWarn);
  return warnings;
}

function resolveDiagnosticCaseId(
  caseObj: Record<string, unknown>,
  rawItem: Record<string, unknown> | null,
): string {
  const ext = isPlainRecord(caseObj.extensions) ? caseObj.extensions : null;
  const binding = isPlainRecord(caseObj.design_binding)
    ? caseObj.design_binding
    : (ext && isPlainRecord(ext.design_binding) ? ext.design_binding : null);
  return cleanText(
    caseObj.design_case_id
    || caseObj.plan
    || rawItem?.design_case_id
    || rawItem?.plan
    || binding?.case_id
    || rawItem?.id
    || caseObj.id
    || 'TC-UI',
  );
}

export function evaluateEffectiveUiCase(
  projectId: unknown,
  caseObj: unknown,
  { rawItem = null, pageProfile = undefined, root = workspace() }: EffectiveUiCaseOptions = {},
): EffectiveUiCaseVerdict {
  if (!isPlainRecord(caseObj) || caseObj.kind !== 'ui') return { ok: true };
  if (isLoginPrerequisiteCase(caseObj, rawItem)) return { ok: true, skipped: 'login_prerequisite' };

  const ext = isPlainRecord(caseObj.extensions) ? caseObj.extensions : null;
  const auto = ext && isPlainRecord(ext.automation) ? ext.automation : null;
  if (!auto) return { ok: true };
  const caseId = resolveDiagnosticCaseId(caseObj, isPlainRecord(rawItem) ? rawItem : null);
  const startUrl = cleanText(auto.start_url);
  const { rawActions, interactiveActions, allAssertions, hasMidCaseNavigation } = collectCaseActionsAndAssertions(auto);

  const globalChecks: Array<() => EffectiveTestGateError | null> = [
    () => checkButtonSelfTautology(caseId, interactiveActions, allAssertions, hasMidCaseNavigation),
    () => checkBoilerplateExpected(caseId, caseObj),
    () => checkStartUrlEchoAssertion(caseId, startUrl, allAssertions),
    () => checkGlobalSelfEchoAssertion(caseId, startUrl, interactiveActions, allAssertions, hasMidCaseNavigation),
    () => checkCountOnlyAssertion(caseId, interactiveActions, allAssertions),
    () => checkWeakBodyContainsAfterGesture(caseId, interactiveActions, allAssertions),
  ];
  for (const runCheck of globalChecks) {
    const err = runCheck();
    if (err) return { ok: false, error: err };
  }

  const rawProfile: unknown = pageProfile !== undefined
    ? pageProfile
    : (projectId && startUrl ? getPageInventoryProfile(String(projectId), startUrl, { root }) : null);
  const profile = isPlainRecord(rawProfile) ? rawProfile : null;

  if (profile) {
    const reloadErr = checkReloadOnlyProbe(caseId, caseObj, profile, rawActions, interactiveActions, allAssertions, hasMidCaseNavigation);
    if (reloadErr) return { ok: false, error: reloadErr };
    const zeroActErr = checkInteractivePageActions(caseId, caseObj, profile, interactiveActions, allAssertions, hasMidCaseNavigation);
    if (zeroActErr) return { ok: false, error: zeroActErr };
  }

  const zeroStepErr = checkZeroInteractionStepMismatch(caseId, caseObj, profile, interactiveActions, allAssertions, hasMidCaseNavigation);
  if (zeroStepErr) return { ok: false, error: zeroStepErr };

  const warnings = collectFunctionalWarnings(caseId, interactiveActions, allAssertions);

  if (!profile) {
    const weakErr = checkWeakPostconditionAfterClick(caseId, null, interactiveActions, allAssertions, hasMidCaseNavigation);
    if (weakErr) return { ok: false, error: weakErr };
    return warnings.length ? { ok: true, warnings } : { ok: true };
  }

  const profileChecks: Array<() => EffectiveTestGateError | null> = [
    () => checkBaselineHeadingTautology(caseId, profile, interactiveActions, allAssertions, hasMidCaseNavigation),
    () => checkWeakPostconditionAfterClick(caseId, profile, interactiveActions, allAssertions, hasMidCaseNavigation),
    () => checkFormWorkflowCompletion(caseId, caseObj, profile, interactiveActions, allAssertions, hasMidCaseNavigation),
    () => checkMultiStepDocumentationDepth(caseId, caseObj, profile, interactiveActions, allAssertions),
  ];
  for (const runCheck of profileChecks) {
    const err = runCheck();
    if (err) return { ok: false, error: err };
  }

  return warnings.length
    ? { ok: true, profile: profile.interaction_profile, warnings }
    : { ok: true, profile: profile.interaction_profile };
}

export function assertEffectiveUiCase(
  projectId: unknown,
  caseObj: unknown,
  options: EffectiveUiCaseOptions = {},
): EffectiveUiCaseVerdict {
  const verdict = evaluateEffectiveUiCase(projectId, caseObj, options);
  if (!verdict.ok && verdict.error) {
    throw verdict.error;
  }
  return verdict;
}
