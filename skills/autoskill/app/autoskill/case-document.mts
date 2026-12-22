// Keep source-backed functional case prose separate from executable browser and HTTP data.
import { textOrEmpty } from './core/text.mts';
import { isRecord } from './files.mts';
import * as ir from './replay/ir.mts';

export const HTTP_STEP = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)/i;
export const TECHNICAL_TITLE = /^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)|查询|提交|修改|删除)\s+(?:https?:\/\/|\/)/i;
export const NUMBERED = /^\d+\.\s+/;
export const MISSING_STEPS = '【待确认：功能测试步骤尚未提供】；自动化动作和接口请求保留在执行明细。';
export const MISSING_EXPECTED = '【待确认：有来源支持的预期结果】；技术断言不是已编写的功能测试预期。';
type JsonRecord = Record<string, unknown>;
type StepLike = JsonRecord & { name?: unknown; action?: unknown; value?: unknown; target?: unknown; locators?: unknown };
type AutomationLike = JsonRecord & { start_url?: unknown; actions?: StepLike[]; assertions?: StepLike[]; setup_cases?: unknown[] };
type CaseLike = JsonRecord & {
  title?: unknown;
  kind?: unknown;
  module?: unknown;
  preconditions?: unknown;
  steps?: unknown;
  expected?: unknown;
  priority?: unknown;
  extensions?: JsonRecord & {
    test_case_document?: JsonRecord;
    automation?: AutomationLike;
  };
};

export const LOCAL_PRIORITIES: Readonly<Record<string, string>> = Object.freeze({ 高: 'P0', 中: 'P1', 低: 'P2' });

export function document(caseObj: unknown): JsonRecord {
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const value = rec?.extensions?.test_case_document;
  return isRecord(value) ? value : {};
}

export function extractSteps(value: unknown): string[] {
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.some((line) => NUMBERED.test(line))) {
      return value.trim() ? lines : [];
    }
    const result: string[] = [];
    for (const line of lines) {
      if (NUMBERED.test(line) || !result.length) result.push(line);
      else {
        result[result.length - 1] = `${result[result.length - 1] ?? ''}\n${line}`;
      }
    }
    return result;
  }
  if (Array.isArray(value) && value.length && value.every((item): item is string => typeof item === 'string' && item.trim().length > 0)) {
    return [...value];
  }
  return [];
}

export function proseText(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length && value.every((item): item is string => typeof item === 'string' && item.trim().length > 0)) {
    return value.join('\n');
  }
  return null;
}

export function comparableDocument(caseObj: unknown): JsonRecord {
  const value = structuredClone(document(caseObj));
  for (const field of ['steps', 'expected']) {
    const normalized = proseText(value[field]);
    if (normalized !== null) value[field] = normalized;
  }
  return value;
}

export function technicalSteps(caseObj: unknown, steps: string[]): boolean {
  const lines = steps.map((step) => step.replace(NUMBERED, '').trim());
  if (lines.length && lines.every((line) => HTTP_STEP.test(line))) return true;
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const automation = rec?.extensions?.automation;
  if (isRecord(automation) && Object.keys(automation).length) {
    const actions = Array.isArray(automation.actions) ? automation.actions : [];
    const generated = [
      `打开 ${textOrEmpty(automation.start_url)}`,
      ...actions.map((step) => String(step.name || ir.describe(step))),
    ];
    if (lines.length === generated.length && lines.every((l, i) => l === generated[i])) return true;
  }
  return false;
}

export function functionalSteps(caseObj: unknown): string[] {
  const declared = extractSteps(document(caseObj).steps);
  if (declared.length) return declared;
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const legacy = extractSteps(rec?.steps);
  if (legacy.length && !technicalSteps(caseObj, legacy)) return legacy;
  return [MISSING_STEPS];
}

export function functionalExpected(caseObj: unknown): string | null {
  let declared: unknown = document(caseObj).expected;
  if (Array.isArray(declared)) declared = extractSteps(declared).join('\n');
  if (typeof declared === 'string' && declared.trim()) return declared;
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  let legacy: unknown = rec?.expected;
  if (Array.isArray(legacy)) legacy = extractSteps(legacy).join('\n');
  if (typeof legacy !== 'string' || !legacy.trim()) return null;
  if (rec?.kind === 'api' && /^HTTP\s+\d{3}(?:，并满足录制到的字段与结构)?$/.test(legacy)) return null;
  const automation = isRecord(rec?.extensions?.automation) ? rec.extensions.automation : {};
  const assertions = Array.isArray(automation.assertions) ? automation.assertions : [];
  const generated = assertions.map((step) => String(step.name || ir.describe(step))).join('；');
  if (generated && legacy === generated) return null;
  return legacy;
}

// Expand each setup stage (e.g. a shared navigation path) into human-readable steps shown before the case's own steps.
export function setupSteps(caseObj: unknown, findCase: (caseId: string) => unknown = () => null) {
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const stages = rec?.extensions?.automation?.setup_cases;
  if (!Array.isArray(stages)) return [];
  return stages.filter(isRecord).map((stage) => {
    const caseId = textOrEmpty(stage.case_id);
    const found = caseId ? findCase(caseId) : null;
    if (isRecord(found)) {
      return { case_id: caseId, title: String(found.title ?? caseId), steps: functionalSteps(found), expected: functionalExpected(found) };
    }
    const stageAuto = isRecord(stage.automation) ? stage.automation : null;
    const actions = Array.isArray(stageAuto?.actions) ? stageAuto.actions : [];
    const steps = actions
      .filter((step): step is StepLike => isRecord(step) && Object.hasOwn(step, 'action'))
      .map((step) => String(step.name || ir.describe(step)));
    return { case_id: caseId, title: caseId, steps, expected: null };
  });
}

export function functionalDescription(caseObj: unknown): string {
  const declared = document(caseObj).description;
  if (typeof declared === 'string' && declared.trim()) return declared;
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const title = rec?.title;
  return typeof title === 'string' && title.trim() && !TECHNICAL_TITLE.test(title)
    ? title
    : '【待确认：具体功能测试目标】';
}

// The account a login case signs in with: the first field it fills that is not a password or a captcha.
const NOT_ACCOUNT_FIELD = /pass|pwd|密码|口令|验证码|captcha|verif/i;

export function loginAccount(caseObj: unknown): string {
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  const actions = Array.isArray(rec?.extensions?.automation?.actions) ? rec.extensions.automation.actions : [];
  const fills = actions
    .filter((step): step is StepLike => Boolean(step) && step.action === 'fill' && typeof step.value === 'string' && step.value.trim().length > 0 && !step.value.includes('${'));
  const named = fills.find((step) => !NOT_ACCOUNT_FIELD.test(JSON.stringify([step.name ?? '', step.target ?? '', step.locators ?? ''])));
  return textOrEmpty((named ?? (fills.length > 1 ? fills[0] : null))?.value).trim();
}

export function functionalPreconditions(caseObj: unknown): string {
  const declared = document(caseObj).preconditions;
  if (typeof declared === 'string' && declared.trim()) return declared;
  const rec = isRecord(caseObj) ? caseObj as CaseLike : null;
  return typeof rec?.preconditions === 'string' && rec.preconditions ? rec.preconditions : '【待确认：必要前置条件】';
}

const LEADING_LIST_PREFIX_RE = /^(?:(?:\(\d+\)|（\d+）|\d+\s*[.、)）])|[-*•])\s*/;
const TRAILING_PUNCT_RE = /[。；;.,，!！\s]+$/;
const CLAUSE_SPLIT_RE = /(?:并且|且|并|[，,；;])+/;
const HEX_COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const CSS_ID_SCAN_RE = /(?<![A-Za-z0-9_/:.?=&-])#([a-zA-Z][\w-]*)/g;
const LOCATOR_REF_RE = /(?<![A-Za-z0-9._%+-])@e\d+(?![A-Za-z0-9._-])/i;
const TAG_ATTR_SELECTOR_RE = /\b(?:input|select|textarea|button|form|a|div|span|label|li|ul|table|tr|td|th|img|iframe|option|p|h[1-6])\[[a-zA-Z_][\w-]*(?:[*^$|~]?=[^\]]*)?\]/i;
const TECH_LEAK_RE = /(?:(?<!:)\/\/[a-zA-Z*][\w[\]@='"-]{2,}|\[(?:type|name|placeholder|data-testid|data-test|data-cy|aria-label|role|href|value|for|id|class)[*^$|~]?=|\b(?:css|xpath|testid|placeholder|role)=|\b(?:qa_val_[a-z0-9_]+|EQUIVALENCE\.[A-Z_]+|BOUNDARY\.[A-Z_]+|url_contains|url_equals|min_count|not_contains|text_contains|frame_enter|frame_exit|wait_visible|wait_hidden|tab_switch|document\.querySelector(?:All)?|window\.alert|shadowRoot|innerHTML|outerHTML|getByRole\(|getByTestId\(|page\.locator\()\b)/i;
const RAW_CMD_STEP_RE = /^(?:\d+\.\s*)?(?:open|goto|fill|click|dblclick|check|uncheck|select|press|hover|snapshot|dialog)\s+(?:https?:\/\/|\/|#|@e\d+|\[)/i;
const CONCRETE_QUOTE_RE = /[「『“"'`][^「」『』“”"'`]+[」』”"'`]/;
const CONCRETE_VALUE_RE = /(?:https?:\/\/|[\w.%+-]+@[\w.-]+\.[a-zA-Z]{2,}|\d+\s*(?:条|个|项|元|%|px|秒|分|页|次|件))/i;
const CONCRETE_DOMAIN_RE = /输入框|下拉框|复选框|单选框|弹窗|提示框|按钮|列表|表格|标题|金额|数量|状态|跳转|登录|注册|提交|搜索|删除|新增|保存/;

const EXPECTED_BOILERPLATE_SET = new Set([
  '页面正常加载且初始状态渲染完整',
  '核心交互操作生效且无未预期异常',
  '后态断言与页面实际表现一致',
  '后态断言通过',
  '交互动作生效',
  '核心交互操作生效',
  '交互操作生效',
  '操作生效',
  '交互生效',
  '符合业务预期',
  '符合预期',
  '结果符合预期',
  '结果符合业务预期',
  '页面显示正常',
  '页面正常',
  '页面正常加载',
  '页面正常渲染',
  '初始状态渲染完整',
  '正常显示',
  '正常渲染',
  '渲染完整',
  '无报错',
  '无异常',
  '无未预期异常',
  '无明显异常',
  '无页面报错',
  '无控制台报错',
  '没有报错',
  '没有异常',
  '功能正常',
  '闭环通过',
  '校验通过',
  '执行成功',
  '断言通过',
  '页面表现一致',
  '与页面实际表现一致',
  '状态正常',
  '结果正常',
  '运行正常',
  '页面展示正确',
  '验证功能正常',
  '确认无异常',
  '元素存在',
]);

const STEPS_BOILERPLATE_SET = new Set([
  '打开目标页面并确认初始渲染完成',
  '在目标交互控件执行核心业务操作',
  '核对操作后的页面结果并验证后态断言',
  '执行核心交互操作',
  '打开目标页面',
  '进入目标页面',
  '访问目标页面',
  '打开测试页面',
  '确认初始渲染完成',
  '确认页面渲染完成',
  '确认页面加载完成',
  '执行核心业务操作',
  '执行业务操作',
  '执行目标操作',
  '在目标控件执行操作',
  '在目标交互控件执行操作',
  '完成核心操作',
  '执行相关操作',
  '执行页面操作',
  '核对操作后的页面结果',
  '核对页面结果',
  '检查页面结果',
  '验证后态断言',
  '验证页面结果',
  '验证结果符合预期',
  '确认页面正常',
  '观察页面变化',
  '执行测试步骤',
  '检查元素存在',
  '验证功能正常',
]);

function normalizeProseLines(input: unknown): string[] {
  const rawList = Array.isArray(input)
    ? input.flatMap((item) => String(item ?? '').split(/\r?\n/))
    : textOrEmpty(input).split(/\r?\n/);
  return rawList
    .map((line) => line.trim().replace(LEADING_LIST_PREFIX_RE, '').trim())
    .filter(Boolean);
}

const BOILERPLATE_STEP_LINE_RE = /^(?:(?:打开|进入|访问)目标页面(?:并(?:确认|检查|核验)(?:页面|初始)?(?:状态|渲染|加载)+(?:完整|完成|正常))?|(?:在目标(?:交互)?控件)?执行(?:页面)?(?:核心|目标|业务|相关)?(?:交互|业务)?操作|(?:核对|核验|检查|验证)(?:操作后的)?(?:页面)?(?:结果|后态断言)(?:并?(?:验证|与)?(?:页面)?(?:后态断言|实际表现一致|符合预期))?)$/;
const BOILERPLATE_EXPECTED_LINE_RE = /^(?:页面正常(?:加载|渲染|显示)(?:且初始状态渲染完整)?|(?:核心)?交互(?:动作|操作)?生效(?:且无未预期异常)?|(?:页面)?后态断言(?:通过|与(?:页面)?实际表现一致)|(?:结果)?符合(?:业务)?预期|无(?:未预期|明显|页面|控制台)?(?:异常|报错))$/;

function matchesBoilerplateClause(clause: string, phraseSet: Set<string>, pattern: RegExp | null): boolean {
  return phraseSet.has(clause) || (pattern ? pattern.test(clause) : false);
}

function isBoilerplateLine(line: string, phraseSet: Set<string>, pattern: RegExp | null = null): boolean {
  const clean = line.replace(TRAILING_PUNCT_RE, '').trim();
  if (!clean) return false;
  if (matchesBoilerplateClause(clean, phraseSet, pattern)) return true;
  const clauses = clean.split(CLAUSE_SPLIT_RE).map((part) => part.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every((part) => matchesBoilerplateClause(part, phraseSet, pattern));
}

function hasConcreteBusinessDetail(line: string): boolean {
  if (CONCRETE_QUOTE_RE.test(line) || CONCRETE_VALUE_RE.test(line)) return true;
  return line.length >= 8 && CONCRETE_DOMAIN_RE.test(line);
}

function isBoilerplateLines(input: unknown, phraseSet: Set<string>, pattern: RegExp | null = null): boolean {
  const lines = normalizeProseLines(input);
  if (!lines.length) return false;
  const nonBoilerplate = lines.filter((line) => !isBoilerplateLine(line, phraseSet, pattern));
  if (nonBoilerplate.length === 0) return true;
  const boilerplateRatio = (lines.length - nonBoilerplate.length) / lines.length;
  return boilerplateRatio >= 0.6 && !nonBoilerplate.some(hasConcreteBusinessDetail);
}

function hasCssIdLeak(text: string): boolean {
  for (const match of text.matchAll(CSS_ID_SCAN_RE)) {
    if (!HEX_COLOR_RE.test(match[1] ?? '')) return true;
  }
  return false;
}

function hasTechLeak(text: string): boolean {
  return TECH_LEAK_RE.test(text)
    || TAG_ATTR_SELECTOR_RE.test(text)
    || LOCATOR_REF_RE.test(text)
    || RAW_CMD_STEP_RE.test(text)
    || hasCssIdLeak(text);
}

export function isBoilerplateExpectedText(expected: unknown): boolean {
  return isBoilerplateLines(expected, EXPECTED_BOILERPLATE_SET, BOILERPLATE_EXPECTED_LINE_RE);
}

export function isBoilerplateStepsText(steps: unknown): boolean {
  return isBoilerplateLines(steps, STEPS_BOILERPLATE_SET, BOILERPLATE_STEP_LINE_RE);
}

export function findReadabilityIssues({
  title = '',
  preconditions = '',
  steps = [],
  expected = '',
}: {
  title?: unknown;
  preconditions?: unknown;
  steps?: unknown;
  expected?: unknown;
} = {}): string[] {
  const issues: string[] = [];
  const stepList = Array.isArray(steps) ? steps : extractSteps(steps);
  const expText = Array.isArray(expected) ? (proseText(expected) ?? '') : textOrEmpty(expected);
  const fields: Array<[string, string]> = [
    ['用例标题', textOrEmpty(title)],
    ['前置条件', textOrEmpty(preconditions)],
    ['预期结果', expText],
    ...stepList.map((s, idx): [string, string] => [`第 ${idx + 1} 步`, String(s ?? '')]),
  ];
  for (const [label, text] of fields) {
    const trimmed = text.trim();
    if (trimmed && hasTechLeak(trimmed)) {
      issues.push(`${label}包含选择器/自动化指令或内部编码（请改用人类可读的业务语言，如“在用户名输入框输入正确账号”）：${trimmed.slice(0, 60)}`);
    }
  }
  if (isBoilerplateStepsText(stepList)) {
    issues.push('测试步骤为空泛模板，需写明具体控件与输入值');
  }
  if (isBoilerplateExpectedText(expected)) {
    issues.push('预期结果为空泛套话，需写明具体可观察的页面/数据变化');
  }
  return issues;
}

export function missingFunctionalFields(c: CaseLike): string[] {
  const fields: Record<string, unknown[]> = {
    module: [c.module],
    preconditions: [functionalPreconditions(c)],
    steps: functionalSteps(c),
    expected: [functionalExpected(c)],
  };
  return Object.keys(fields).filter((key) => {
    const values = fields[key] ?? [];
    return !values.length || values.some((value) => (
      typeof value !== 'string' || !value.trim() || /待确认|^未分组$|^TBD$/i.test(value.trim())
    ));
  });
}

export function apply(caseObj: CaseLike, value: unknown): CaseLike {
  if (value === null || value === undefined) return caseObj;
  if (!isRecord(value)) throw new Error('功能用例设计必须是对象');
  const documentCopy = structuredClone(value);
  for (const field of ['description', 'preconditions']) {
    const fieldVal = value[field];
    if (Object.hasOwn(value, field) && (typeof fieldVal !== 'string' || !fieldVal.trim())) {
      throw new Error(`功能用例设计的 ${field} 必须是非空文字`);
    }
  }
  if (Object.hasOwn(value, 'expected') && !(proseText(value.expected) || '').trim()) {
    throw new Error('功能用例设计的 expected 必须是非空文字或文字数组');
  }
  if (Object.hasOwn(value, 'steps') && !extractSteps(value.steps).length) {
    throw new Error('功能用例设计的 steps 必须是非空文字或文字数组');
  }
  if (Object.hasOwn(value, 'steps') && technicalSteps(caseObj, extractSteps(value.steps))) {
    throw new Error('功能测试步骤需要描述具体业务操作，不能只保存 HTTP 路径或浏览器指令');
  }
  const readabilityIssues = findReadabilityIssues({
    title: caseObj?.title,
    preconditions: Object.hasOwn(value, 'preconditions') ? value.preconditions : caseObj?.preconditions,
    steps: Object.hasOwn(value, 'steps') ? value.steps : caseObj?.steps,
    expected: Object.hasOwn(value, 'expected') ? proseText(value.expected) : caseObj?.expected,
  });
  if (readabilityIssues.length) {
    throw new Error(`功能用例可读性门禁未通过：${readabilityIssues[0]}`);
  }
  if (!isRecord(caseObj.extensions)) caseObj.extensions = {};
  caseObj.extensions.test_case_document = documentCopy;
  for (const field of ['preconditions', 'expected', 'module', 'requirement_ids']) {
    if (Object.hasOwn(value, field)) {
      caseObj[field] = field === 'expected' ? proseText(value[field]) : structuredClone(value[field]);
    }
  }
  if (Object.hasOwn(value, 'priority')) {
    const priority = value.priority;
    caseObj.priority = typeof priority === 'string'
      ? (LOCAL_PRIORITIES[priority.trim()] ?? priority)
      : structuredClone(priority);
  }
  if (Object.hasOwn(value, 'steps')) caseObj.steps = extractSteps(value.steps);
  return caseObj;
}

