import { textOrEmpty } from './core/text.mts';
import { hexId } from './files.mts';

import { describe, validate } from './replay/ir.mts';

// Matches core/store.mts and the saved case schema.
const SCHEMA_VERSION = '1.1.0';
const MISSING_STEPS = '【待确认：功能测试步骤尚未提供】；自动化动作和接口请求保留在执行明细。';
const MISSING_EXPECTED = '【待确认：有来源支持的预期结果】；技术断言不是已编写的功能测试预期。';
const HTTP_METHOD = '(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPT[Iİı]ONS)';
const SPACE = '[\\p{White_Space}\\u001c-\\u001f]';
const DESTINATION = `${SPACE}+(?:https?://|/)`;
const HTTP_STEP = new RegExp(`^${HTTP_METHOD}${DESTINATION}`, 'iu');
const TECHNICAL_TITLE = new RegExp(`^(?:${HTTP_METHOD}|查询|提交|修改|删除)${DESTINATION}`, 'iu');
const NUMBERED = new RegExp(`^\\p{Nd}+\\.${SPACE}+`, 'u');
const TRIM = new RegExp(`^${SPACE}+|${SPACE}+$`, 'gu');
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
const LINE_BREAK = /\r\n|[\n\r\v\f\u001c-\u001e\x85\u2028\u2029]/u;
const PRIORITIES: Record<string, string> = { 高: 'P0', 中: 'P1', 低: 'P2' };

type JsonRecord = Record<string, unknown>;

interface AutomationLike {
  start_url?: unknown;
  actions?: Array<JsonRecord>;
}

interface CaseObject extends JsonRecord {
  schema_version: string;
  id: string;
  kind: string;
  revision: number;
  lifecycle: string;
  requirement_ids: string[];
  module: unknown;
  title: string;
  priority: unknown;
  preconditions: unknown;
  steps: unknown[];
  test_data: string;
  expected: unknown;
  source: unknown;
  risk: unknown;
  tags: unknown[];
  extensions: JsonRecord;
}

class ValueError extends Error { override name = 'ValueError'; }

const strip = (value: string): string => value.replace(TRIM, '');
const hasText = (value: unknown): value is string => typeof value === 'string' && strip(value).length > 0;
const textList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(hasText);

function hasValue(value: unknown): boolean {
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value) || Number.isNaN(value);
}

function proseSteps(value: unknown): string[] {
  if (typeof value !== 'string') return textList(value) ? [...value] : [];
  if (!hasText(value)) return [];
  const lines = value.split(LINE_BREAK);
  if (lines.at(-1) === '') lines.pop();
  if (!lines.some((line) => NUMBERED.test(line))) return lines;
  const steps: string[] = [];
  for (const line of lines) {
    if (NUMBERED.test(line) || steps.length === 0) steps.push(line);
    else {
      steps[steps.length - 1] += '\n' + line;
    }
  }
  return steps;
}

function technicalSteps(automation: unknown, steps: string[]): boolean {
  const lines = steps.map((step) => strip(step.replace(NUMBERED, '')));
  if (lines.length > 0 && lines.every((line) => HTTP_STEP.test(line))) return true;
  if (!automation || typeof automation !== 'object') return false;
  const auto = automation as AutomationLike;
  const actions = Array.isArray(auto.actions) ? auto.actions : [];
  const generated = [
    '打开 ' + textOrEmpty(auto.start_url),
    ...actions.map((step) => (hasValue(step.name) ? String(step.name) : describe(step))),
  ];
  return lines.length === generated.length && lines.every((line, index) => line === generated[index]);
}

function applyDocument(caseObject: CaseObject, document: unknown): CaseObject {
  if (document == null) return caseObject;
  if (typeof document !== 'object' || Array.isArray(document)) throw new ValueError('功能用例设计必须是对象');
  const doc = document as JsonRecord;
  const copy = structuredClone(doc);
  for (const field of ['description', 'preconditions']) {
    if (Object.hasOwn(doc, field) && !hasText(doc[field])) {
      throw new ValueError(`功能用例设计的 ${field} 必须是非空文字`);
    }
  }
  const expected = textList(doc.expected) ? doc.expected.join('\n') : doc.expected;
  if (Object.hasOwn(doc, 'expected') && !hasText(expected)) {
    throw new ValueError('功能用例设计的 expected 必须是非空文字或文字数组');
  }
  const steps = proseSteps(doc.steps);
  if (Object.hasOwn(doc, 'steps') && steps.length === 0) {
    throw new ValueError('功能用例设计的 steps 必须是非空文字或文字数组');
  }
  if (steps.length > 0 && technicalSteps(caseObject.extensions.automation, steps)) {
    throw new ValueError('功能测试步骤需要描述具体业务操作，不能只保存 HTTP 路径或浏览器指令');
  }
  caseObject.extensions.test_case_document = copy;
  for (const field of ['preconditions', 'module']) {
    if (Object.hasOwn(doc, field)) caseObject[field] = structuredClone(doc[field]);
  }
  if (Object.hasOwn(doc, 'requirement_ids')) {
    caseObject.requirement_ids = Array.isArray(doc.requirement_ids)
      ? doc.requirement_ids.filter(hasText).map(strip)
      : [];
  }
  if (Object.hasOwn(doc, 'expected')) caseObject.expected = expected;
  if (Object.hasOwn(doc, 'priority')) {
    const priority = doc.priority;
    const local = typeof priority === 'string' ? strip(priority) : '';
    caseObject.priority = Object.hasOwn(PRIORITIES, local) ? PRIORITIES[local] : structuredClone(priority);
  }
  if (Object.hasOwn(doc, 'steps')) caseObject.steps = steps;
  return caseObject;
}

interface CommonOptions {
  module?: unknown;
  risk?: unknown;
  source?: unknown;
  depends_on?: unknown[] | null;
  category?: unknown;
  tags?: unknown[] | null;
}

function common(id: string, kind: string, title: unknown, { module, risk, source, depends_on, category, tags }: CommonOptions): CaseObject {
  const extensions: JsonRecord = { internal_id: 'uid-' + hexId() };
  if (Array.isArray(depends_on) && depends_on.length > 0) extensions.depends_on = [...depends_on];
  if (hasValue(category)) extensions.category = category;
  return {
    schema_version: SCHEMA_VERSION, id, kind, revision: 1, lifecycle: 'active', requirement_ids: [],
    module: hasValue(module) ? module : '未分组',
    title: hasText(title) && !TECHNICAL_TITLE.test(title) ? title : '【待确认：具体功能测试目标】',
    priority: 'P1', preconditions: '【待确认：必要的功能前置条件】', steps: [MISSING_STEPS],
    test_data: `仅合成数据；凭据以 \${ENV:名称} 引用`, expected: '1. ' + MISSING_EXPECTED, source, risk,
    tags: Array.isArray(tags) && tags.length > 0 ? [...tags] : [], extensions,
  };
}

export interface UiCaseOptions extends CommonOptions {
  test_case_document?: unknown;
}

/** Map trailing keyword options onto the case object with matching field names. */
export function ui_case(case_id: string, title: unknown, automation: unknown, {
  module = '', risk = 'write', depends_on = null, category = '', source = 'autoskill record', tags = null, test_case_document = null,
}: UiCaseOptions = {}): CaseObject {
  validate(automation);
  const caseObject = common(case_id, 'ui', title, { module, risk, source, depends_on, category, tags });
  caseObject.extensions.automation = automation;
  return applyDocument(caseObject, test_case_document);
}

export interface ApiCaseOptions extends CommonOptions {
  headers?: unknown;
  params?: unknown;
  json?: unknown;
  hasJson?: boolean;
  form?: unknown;
  extract?: unknown;
  api_source?: string;
  traffic?: string;
  test_case_document?: unknown;
}

export function api_case(case_id: string, title: unknown, method: string, path: string, assertions: unknown, {
  module = '', headers = null, params = null, json = null, hasJson = json !== null, form = null, extract = null, depends_on = null,
  category = '', source = 'autoskill record', api_source = 'browser', risk = null, tags = null, traffic = 'business', test_case_document = null,
}: ApiCaseOptions = {}): CaseObject {
  const defaultRisk = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'read' : method === 'DELETE' ? 'delete' : 'write';
  const caseObject = common(case_id, 'api', title, { module, risk: risk ?? defaultRisk, source, depends_on, category, tags });
  Object.assign(caseObject, { api_source, source_ref: source, method, path, assertions });
  if (hasValue(headers)) caseObject.headers = headers;
  if (hasValue(params)) caseObject.params = params;
  if (hasJson) caseObject.json = json;
  if (hasValue(form)) caseObject.form = form;
  if (hasValue(extract)) caseObject.extensions.extract = extract;
  caseObject.extensions.traffic = traffic;
  return applyDocument(caseObject, test_case_document);
}
