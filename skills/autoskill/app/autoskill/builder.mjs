import { randomUUID } from 'node:crypto';

import { describe, validate } from './replay/ir.mjs';

// Matches core/store.py and the saved case schema.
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
const PRIORITIES = { 高: 'P0', 中: 'P1', 低: 'P2' };

class ValueError extends Error { name = 'ValueError'; }

const strip = (value) => value.replace(TRIM, '');
const hasText = (value) => typeof value === 'string' && strip(value).length > 0;
const textList = (value) => Array.isArray(value) && value.length > 0 && value.every(hasText);

function hasValue(value) {
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value) || Number.isNaN(value);
}

function proseSteps(value) {
  if (typeof value !== 'string') return textList(value) ? [...value] : [];
  if (!hasText(value)) return [];
  const lines = value.split(LINE_BREAK);
  if (lines.at(-1) === '') lines.pop();
  if (!lines.some((line) => NUMBERED.test(line))) return lines;
  const steps = [];
  for (const line of lines) {
    if (NUMBERED.test(line) || steps.length === 0) steps.push(line);
    else steps[steps.length - 1] += '\n' + line;
  }
  return steps;
}

function technicalSteps(automation, steps) {
  const lines = steps.map((step) => strip(step.replace(NUMBERED, '')));
  if (lines.length > 0 && lines.every((line) => HTTP_STEP.test(line))) return true;
  if (!automation) return false;
  const generated = ['打开 ' + automation.start_url, ...(automation.actions ?? []).map((step) => hasValue(step.name) ? step.name : describe(step))];
  return lines.length === generated.length && lines.every((line, index) => line === generated[index]);
}

function applyDocument(caseObject, document) {
  if (document == null) return caseObject;
  if (typeof document !== 'object' || Array.isArray(document)) throw new ValueError('功能用例设计必须是对象');
  const copy = structuredClone(document);
  for (const field of ['description', 'preconditions']) {
    if (Object.hasOwn(document, field) && !hasText(document[field])) {
      throw new ValueError(`功能用例设计的 ${field} 必须是非空文字`);
    }
  }
  const expected = textList(document.expected) ? document.expected.join('\n') : document.expected;
  if (Object.hasOwn(document, 'expected') && !hasText(expected)) {
    throw new ValueError('功能用例设计的 expected 必须是非空文字或文字数组');
  }
  const steps = proseSteps(document.steps);
  if (Object.hasOwn(document, 'steps') && steps.length === 0) {
    throw new ValueError('功能用例设计的 steps 必须是非空文字或文字数组');
  }
  if (steps.length > 0 && technicalSteps(caseObject.extensions.automation, steps)) {
    throw new ValueError('功能测试步骤需要描述具体业务操作，不能只保存 HTTP 路径或浏览器指令');
  }
  caseObject.extensions.test_case_document = copy;
  for (const field of ['preconditions', 'module', 'requirement_ids']) {
    if (Object.hasOwn(document, field)) caseObject[field] = structuredClone(document[field]);
  }
  if (Object.hasOwn(document, 'expected')) caseObject.expected = expected;
  if (Object.hasOwn(document, 'priority')) {
    const priority = document.priority;
    const local = typeof priority === 'string' ? strip(priority) : '';
    caseObject.priority = Object.hasOwn(PRIORITIES, local) ? PRIORITIES[local] : structuredClone(priority);
  }
  if (Object.hasOwn(document, 'steps')) caseObject.steps = steps;
  return caseObject;
}

function common(id, kind, title, { module, risk, source, depends_on, category, tags }) {
  const extensions = { internal_id: 'uid-' + randomUUID().replaceAll('-', '') };
  if (hasValue(depends_on)) extensions.depends_on = [...depends_on];
  if (hasValue(category)) extensions.category = category;
  return {
    schema_version: SCHEMA_VERSION, id, kind, revision: 1, lifecycle: 'active', requirement_ids: ['REQ-RECORDED'],
    module: hasValue(module) ? module : '未分组',
    title: hasText(title) && !TECHNICAL_TITLE.test(title) ? title : '【待确认：具体功能测试目标】',
    priority: 'P1', preconditions: '【待确认：必要的功能前置条件】', steps: [MISSING_STEPS],
    test_data: `仅合成数据；凭据以 \${ENV:名称} 引用`, expected: '1. ' + MISSING_EXPECTED, source, risk,
    tags: hasValue(tags) ? [...tags] : [], extensions,
  };
}

/** Map trailing keyword options onto the case object with matching field names. */
export function ui_case(case_id, title, automation, {
  module = '', risk = 'write', depends_on = null, category = '', source = 'autoskill record', tags = null, test_case_document = null,
} = {}) {
  validate(automation);
  const caseObject = common(case_id, 'ui', title, { module, risk, source, depends_on, category, tags });
  caseObject.extensions.automation = automation;
  return applyDocument(caseObject, test_case_document);
}

export function api_case(case_id, title, method, path, assertions, {
  module = '', headers = null, params = null, json = null, hasJson = json !== null, form = null, extract = null, depends_on = null,
  category = '', source = 'autoskill record', api_source = 'browser', risk = null, tags = null, traffic = 'business', test_case_document = null,
} = {}) {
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
