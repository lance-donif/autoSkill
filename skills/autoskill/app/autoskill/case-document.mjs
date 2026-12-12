// Keep source-backed functional case prose separate from executable browser and HTTP data.
import { isRecord } from './files.mjs';
import * as ir from './replay/ir.mjs';

export const HTTP_STEP = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(?:https?:\/\/|\/)/i;
export const TECHNICAL_TITLE = /^(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)|查询|提交|修改|删除)\s+(?:https?:\/\/|\/)/i;
export const NUMBERED = /^\d+\.\s+/;
export const MISSING_STEPS = '【待确认：功能测试步骤尚未提供】；自动化动作和接口请求保留在执行明细。';
export const MISSING_EXPECTED = '【待确认：有来源支持的预期结果】；技术断言不是已编写的功能测试预期。';
export const LOCAL_PRIORITIES = Object.freeze({ 高: 'P0', 中: 'P1', 低: 'P2' });

export function document(caseObj) {
  const value = caseObj?.extensions?.test_case_document;
  return isRecord(value) ? value : {};
}

export function extractSteps(value) {
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    if (!lines.some((line) => NUMBERED.test(line))) {
      return value.trim() ? lines : [];
    }
    const result = [];
    for (const line of lines) {
      if (NUMBERED.test(line) || !result.length) result.push(line);
      else result[result.length - 1] += '\n' + line;
    }
    return result;
  }
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return [...value];
  }
  return [];
}

export function proseText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return value.join('\n');
  }
  return null;
}

export function comparableDocument(caseObj) {
  const value = structuredClone(document(caseObj));
  for (const field of ['steps', 'expected']) {
    const normalized = proseText(value[field]);
    if (normalized !== null) value[field] = normalized;
  }
  return value;
}

export function technicalSteps(caseObj, steps) {
  const lines = steps.map((step) => step.replace(NUMBERED, '').trim());
  if (lines.length && lines.every((line) => HTTP_STEP.test(line))) return true;
  const automation = caseObj?.extensions?.automation;
  if (isRecord(automation) && Object.keys(automation).length) {
    const generated = [
      `打开 ${String(automation.start_url ?? '')}`,
      ...(automation.actions ?? []).map((step) => step.name || ir.describe(step)),
    ];
    if (lines.length === generated.length && lines.every((l, i) => l === generated[i])) return true;
  }
  return false;
}

export function functionalSteps(caseObj) {
  const declared = extractSteps(document(caseObj).steps);
  if (declared.length) return declared;
  const legacy = extractSteps(caseObj?.steps);
  if (legacy.length && !technicalSteps(caseObj, legacy)) return legacy;
  return [MISSING_STEPS];
}

export function functionalExpected(caseObj) {
  let declared = document(caseObj).expected;
  if (Array.isArray(declared)) declared = extractSteps(declared).join('\n');
  if (typeof declared === 'string' && declared.trim()) return declared;
  let legacy = caseObj?.expected;
  if (Array.isArray(legacy)) legacy = extractSteps(legacy).join('\n');
  if (typeof legacy !== 'string' || !legacy.trim()) return null;
  if (caseObj?.kind === 'api' && /^HTTP\s+\d{3}(?:，并满足录制到的字段与结构)?$/.test(legacy)) return null;
  const automation = caseObj?.extensions?.automation ?? {};
  const generated = (automation.assertions ?? []).map((step) => step.name || ir.describe(step)).join('；');
  if (generated && legacy === generated) return null;
  return legacy;
}

// Expand each setup stage (e.g. a shared navigation path) into human-readable steps shown before the case's own steps.
export function setupSteps(caseObj, findCase = () => null) {
  const stages = caseObj?.extensions?.automation?.setup_cases;
  if (!Array.isArray(stages)) return [];
  return stages.filter(isRecord).map((stage) => {
    const caseId = String(stage.case_id ?? '');
    const found = caseId ? findCase(caseId) : null;
    if (isRecord(found)) {
      return { case_id: caseId, title: String(found.title ?? caseId), steps: functionalSteps(found), expected: functionalExpected(found) };
    }
    const actions = Array.isArray(stage.automation?.actions) ? stage.automation.actions : [];
    const steps = actions
      .filter((step) => isRecord(step) && Object.hasOwn(step, 'action'))
      .map((step) => step.name || ir.describe(step));
    return { case_id: caseId, title: caseId, steps, expected: null };
  });
}

export function functionalDescription(caseObj) {
  const declared = document(caseObj).description;
  if (typeof declared === 'string' && declared.trim()) return declared;
  const title = caseObj?.title;
  return typeof title === 'string' && title.trim() && !TECHNICAL_TITLE.test(title)
    ? title
    : '【待确认：具体功能测试目标】';
}

// The account a login case signs in with: the first field it fills that is not a password or a captcha.
const NOT_ACCOUNT_FIELD = /pass|pwd|密码|口令|验证码|captcha|verif/i;

export function loginAccount(caseObj) {
  const fills = (caseObj?.extensions?.automation?.actions ?? [])
    .filter((step) => step?.action === 'fill' && typeof step.value === 'string' && step.value.trim() && !step.value.includes('${'));
  const named = fills.find((step) => !NOT_ACCOUNT_FIELD.test(JSON.stringify([step.name ?? '', step.target ?? '', step.locators ?? ''])));
  return String((named ?? (fills.length > 1 ? fills[0] : null))?.value ?? '').trim();
}

export function functionalPreconditions(caseObj) {
  const declared = document(caseObj).preconditions;
  if (typeof declared === 'string' && declared.trim()) return declared;
  return caseObj?.preconditions || '【待确认：必要前置条件】';
}

export function missingFunctionalFields(c) {
  const fields = {
    module: [c.module], preconditions: [functionalPreconditions(c)],
    steps: functionalSteps(c), expected: [functionalExpected(c)],
  };
  return Object.keys(fields).filter(key => !fields[key].length || fields[key].some(value =>
    typeof value !== 'string' || !value.trim() || /待确认|^未分组$|^TBD$/i.test(value.trim())));
}

export function apply(caseObj, value) {
  if (value === null || value === undefined) return caseObj;
  if (!isRecord(value)) throw new Error('功能用例设计必须是对象');
  const documentCopy = structuredClone(value);
  for (const field of ['description', 'preconditions']) {
    if (Object.hasOwn(value, field) && (typeof value[field] !== 'string' || !value[field].trim())) {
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

export const _steps = extractSteps;
export const prose_text = proseText;
export const comparable_document = comparableDocument;
export const technical_steps = technicalSteps;
export const functional_steps = functionalSteps;
export const functional_expected = functionalExpected;
export const functional_description = functionalDescription;
export const functional_preconditions = functionalPreconditions;
