// Edit complete executable definitions without replacing evidence or starting a run.
import { join } from 'node:path';
import * as caseDocument from './case-document.mjs';
import * as store from './core/store.mjs';
import { one } from './database.mjs';
import * as domain from './domain.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isRecord, stableJson } from './files.mjs';
import { withProjectLock } from './locking.mjs';
import * as paging from './paging.mjs';
import { SKILL } from './paths.mjs';
import { readRequirementRecords } from './project-files.mjs';
import * as projects from './projects.mjs';
import * as ir from './replay/ir.mjs';

const ACTION_VALUE_FIELDS = new Set(['url', 'value', 'key', 'tab', 'active', 'image', 'image_context', 'files', 'response', 'prompt_text']);
const TARGET_FIELDS = new Set(['locators', 'selector', 'placeholder', 'role', 'context']);
const PROVENANCE_FIELDS = ['oracle', 'functional_design'];
const DOCUMENT_FIELDS = ['preconditions', 'steps', 'expected', 'module', 'priority', 'requirement_ids'];

export class CaseEditConflictError extends Error {
  constructor(caseObj) {
    super('用例已被其他任务修改；当前草稿尚未覆盖，请重新读取最新版本后合并');
    this.content_revision = paging.revision(caseObj);
    this.revision = caseObj.revision;
  }
}

function getActions(caseObj) {
  const automation = caseObj?.extensions?.automation ?? {};
  const list = [];
  (automation.actions ?? []).forEach((step, index) => {
    if (isRecord(step) && Object.hasOwn(step, 'action')) list.push([index, step]);
  });
  return list;
}

export function editing(caseObj) {
  const revision = paging.revision(caseObj);
  const actions = caseObj.kind === 'ui'
    ? getActions(caseObj).map(([index, step]) => ({
        index,
        id: `action-${paging.revision([caseObj.id, revision, index]).slice(0, 24)}`,
        action: step.action,
      }))
    : [];
  return {
    actions,
    fixed_action_order: true,
    assertions_editable: true,
    read_only: ['id', 'kind', 'schema_version', 'revision', 'extensions.oracle', 'extensions.functional_design'],
  };
}

export function verification(projectId, caseObj) {
  const result = one(
    'SELECT r.* FROM results r JOIN runs u ON u.id = r.run_id WHERE r.project_id = ? AND r.case_id = ? '
    + "AND r.prerequisite = 0 AND u.trigger != 'login' AND u.family != 'load' ORDER BY r.id DESC LIMIT 1",
    [projectId, caseObj.id],
  );
  const current = Boolean(result && executionInputs.resultCurrent(projectId, caseObj, result));
  const business = current ? (JSON.parse(result.detail).business_status ?? 'Unverified') : 'Unverified';
  let status = current ? result.status : null;
  if (status === 'Pass' && business !== 'Pass') status = 'Unverified';
  return {
    status: status || 'NotRun',
    current_status: status,
    business_status: business,
    current,
    last_status: result ? result.status : null,
    last_run_id: result ? result.run_id : null,
    reason: current
      ? (result.reason || '当前输入已有真实执行证据。')
      : '当前版本或依赖输入尚无有效证据，请手动验证；旧结果作为历史保留。',
  };
}

export function get(projectId, caseId) {
  return withProjectLock(projectId, () => {
    const c = projects.case(projectId, caseId);
    return {
      case: c,
      content_revision: paging.revision(c),
      editing: editing(c),
      verification: verification(projectId, c),
    };
  });
}

function checkShape(candidate, current) {
  if (!isRecord(candidate)) throw new Error('case 需要是完整用例对象');
  for (const key of ['id', 'kind', 'schema_version']) {
    if (candidate[key] !== current[key]) throw new Error(`已有用例不能修改 ${key}`);
  }
  if (!isRecord(candidate.extensions)) throw new Error('extensions 需要是对象');
  candidate.revision = current.revision;
}

function cleanAction(step, previous) {
  Reflect.deleteProperty(step, '_edit_id');
  if (step.action !== previous.action) {
    const [needsTarget, required] = ir.ACTIONS[step.action] ?? [false, []];
    const allowed = new Set([...required, ...(step.action === 'captcha' ? ['image_context'] : []), ...(step.action === 'dialog' ? ['prompt_text'] : [])]);
    for (const key of ACTION_VALUE_FIELDS) {
      if (!allowed.has(key)) Reflect.deleteProperty(step, key);
    }
    if (!needsTarget && step.action !== 'press') {
      for (const key of TARGET_FIELDS) Reflect.deleteProperty(step, key);
    }
  }
  return step;
}

function validateUiActions(candidate, current) {
  const automation = candidate.extensions.automation;
  if (
    automation === undefined
    && !Object.hasOwn(candidate.extensions, 'automation')
    && !Object.hasOwn(current.extensions ?? {}, 'automation')
  ) {
    return;
  }
  if (!isRecord(automation) || !Array.isArray(automation.actions ?? [])) {
    throw new Error('页面用例需要完整的 automation.actions');
  }
  const steps = automation.actions ?? [];
  if (steps.some((step) => !isRecord(step) || Object.hasOwn(step, 'action') === Object.hasOwn(step, 'assertion'))) {
    throw new Error('每个回放步骤只能是一个动作或一条断言');
  }
  const incoming = getActions(candidate);
  const expected = editing(current).actions;
  if (
    incoming.length !== expected.length
    || stableJson(incoming.map(([, s]) => s._edit_id ?? null)) !== stableJson(expected.map((item) => item.id))
  ) {
    throw new Error('既有动作不能新增、删除、复制或排序；请保留各动作的编辑身份');
  }
  const originals = getActions(current).map(([, s]) => s);
  incoming.forEach(([, step], idx) => { cleanAction(step, originals[idx]); });
  ir.validate(automation);
  if ((automation.assertions ?? []).some((step) => Object.hasOwn(step, 'action'))) {
    throw new Error('结束断言不能包含动作');
  }
  for (const step of [...steps, ...(automation.assertions ?? [])]) {
    if (isRecord(step)) Reflect.deleteProperty(step, '_edit_id');
  }
}

function documentValue(key, value) {
  return key === 'steps' ? caseDocument.extractSteps(value) : value;
}

function mergeDocument(candidate, current) {
  const supplied = candidate.extensions.test_case_document;
  if (supplied === null || supplied === undefined) return;
  if (!isRecord(supplied)) throw new Error('功能用例设计需要是对象');
  const previous = caseDocument.document(current);
  for (const key of DOCUMENT_FIELDS) {
    const rootChanged = stableJson(candidate[key] ?? null) !== stableJson(current[key] ?? null);
    const docChanged = stableJson(supplied[key] ?? null) !== stableJson(previous[key] ?? null);
    if (
      rootChanged
      && docChanged
      && Object.hasOwn(supplied, key)
      && stableJson(documentValue(key, supplied[key])) !== stableJson(candidate[key])
    ) {
      throw new Error(`功能设计与用例的 ${key} 不一致，请保留同一份手工设计`);
    }
    if (rootChanged && !docChanged && (Object.keys(previous).length || Object.hasOwn(supplied, key))) {
      supplied[key] = structuredClone(candidate[key]);
    }
  }
  for (const key of ['description', 'author', 'remarks', 'prefix']) {
    if (Object.hasOwn(supplied, key) && typeof supplied[key] !== 'string') {
      throw new Error(`功能设计的 ${key} 需要是文字`);
    }
  }
  if (Object.hasOwn(supplied, 'source') && typeof supplied.source !== 'string' && !isRecord(supplied.source) && !Array.isArray(supplied.source)) {
    throw new Error('功能设计来源需要是文字、对象或数组');
  }
  const businessPath = supplied.business_path;
  if (
    businessPath !== undefined && businessPath !== null
    && (!Array.isArray(businessPath) || !businessPath.length || businessPath.some((p) => typeof p !== 'string' || !p.trim()))
  ) {
    throw new Error('业务层级需要是非空文字数组');
  }
  if (stableJson(supplied) !== stableJson(previous)) {
    caseDocument.apply(candidate, supplied);
  }
}

function preserveProvenance(candidate, current) {
  const extensions = candidate.extensions;
  const previous = current.extensions ?? {};
  for (const key of PROVENANCE_FIELDS) {
    if (Object.hasOwn(previous, key)) extensions[key] = structuredClone(previous[key]);
    else Reflect.deleteProperty(extensions, key);
  }
  if (
    candidate.expected !== current.expected
    || stableJson(caseDocument.document(candidate).expected ?? null) !== stableJson(caseDocument.document(current).expected ?? null)
  ) {
    extensions.functional_design = {
      state: 'unmapped',
      reason: '业务预期已手工修改；既有技术断言是否覆盖新预期尚未确认',
    };
  }
}

function validateCandidate(candidate, projectId) {
  const schemaPath = join(SKILL, 'references/case.schema.json');
  const errors = store.validateWithSchema(schemaPath, candidate);
  if (errors.length) throw new Error(`用例 Schema 不符：${errors[0].json_path}：${errors[0].message}`);
  const requirements = new Set(readRequirementRecords(projects.path(projectId)).map((item) => item.id));
  if (!candidate.requirement_ids.every((rid) => requirements.has(rid))) {
    throw new Error('用例关联了不存在的需求');
  }
  // Plaintext credentials allowed directly per AGENTS.md rule #4.
  if (candidate.kind === 'api') store.validateSavedApiContract(candidate);
  const dependencies = candidate.extensions.depends_on ?? [];
  if (
    !Array.isArray(dependencies)
    || dependencies.some((item) => typeof item !== 'string' || !item)
    || new Set(dependencies).size !== dependencies.length
  ) {
    throw new Error('前置用例需要是不重复的用例编号数组');
  }
  const active = Object.fromEntries(projects.cases(projectId).map((c) => [c.id, c]));
  active[candidate.id] = candidate;
  executionInputs.buildPlan([candidate.id], active);
}

export function save(projectId, caseId, candidate, expectedContentRevision) {
  if (typeof expectedContentRevision !== 'string' || !domain.HASH.test(expectedContentRevision)) {
    throw new Error('保存需要完整定义 GET 返回的 expected_content_revision');
  }
  return withProjectLock(projectId, () => {
    const current = projects.case(projectId, caseId);
    const revision = paging.revision(current);
    if (revision !== expectedContentRevision) throw new CaseEditConflictError(current);
    const draft = structuredClone(candidate);
    checkShape(draft, current);
    if (draft.kind === 'ui') validateUiActions(draft, current);
    mergeDocument(draft, current);
    preserveProvenance(draft, current);
    validateCandidate(draft, projectId);
    const changed = stableJson(draft) !== stableJson(current);
    if (changed) {
      draft.revision = current.revision + 1;
      projects.saveCases(projectId, [draft], { expectedHashes: { [caseId]: revision } });
    }
    return {
      case: draft,
      content_revision: paging.revision(draft),
      editing: editing(draft),
      changed,
      previous_revision: current.revision,
      verification: {
        status: changed ? 'NotRun' : 'unchanged',
        business_status: changed ? 'Unverified' : null,
        current: changed ? false : verification(projectId, draft).current,
        reason: changed ? '新版本尚无实际验证，请手动运行；历史证据保留。' : '用例内容未变化；未创建新版本或启动执行。',
      },
    };
  });
}
