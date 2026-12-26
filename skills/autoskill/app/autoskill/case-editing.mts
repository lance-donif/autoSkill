// Edit complete executable definitions without replacing evidence or starting a run.
import { join } from 'node:path';
import * as caseDocument from './case-document.mts';
import * as store from './core/store.mts';
import { one } from './database.mts';
import * as domain from './domain.mts';
import * as environments from './environments.mts';
import * as executionInputs from './execution-inputs.mts';
import { isRecord, stableJson } from './files.mts';
import { withProjectLock } from './locking.mts';
import * as paging from './paging.mts';
import { SKILL } from './paths.mts';
import { readRequirementRecords } from './project-files.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';

const ACTION_VALUE_FIELDS = new Set(['url', 'value', 'key', 'tab', 'active', 'image', 'image_context', 'files', 'response', 'prompt_text']);
const TARGET_FIELDS = new Set(['locators', 'selector', 'placeholder', 'role', 'context']);
const PROVENANCE_FIELDS = ['oracle', 'functional_design'];
const DOCUMENT_FIELDS = ['preconditions', 'steps', 'expected', 'module', 'priority', 'requirement_ids'];

type JsonRecord = Record<string, unknown>;

interface CaseLike extends JsonRecord {
  id: string;
  kind?: string;
  revision?: number;
  schema_version?: string;
  requirement_ids?: unknown[];
  expected?: unknown;
  extensions?: JsonRecord;
}

interface ResultRow {
  status?: string | null;
  run_id?: string | null;
  reason?: string | null;
  detail?: string | null;
}

export class CaseEditConflictError extends Error {
  content_revision: string;
  revision: unknown;

  constructor(caseObj: unknown) {
    super('用例已被其他任务修改；当前草稿尚未覆盖，请重新读取最新版本后合并');
    this.content_revision = paging.revision(caseObj);
    this.revision = isRecord(caseObj) ? caseObj.revision : undefined;
  }
}

function getActions(caseObj: unknown): Array<[number, JsonRecord]> {
  const extensions = isRecord(caseObj) && isRecord(caseObj.extensions) ? caseObj.extensions : {};
  const automation = isRecord(extensions.automation) ? extensions.automation : {};
  const list: Array<[number, JsonRecord]> = [];
  const actions = Array.isArray(automation.actions) ? automation.actions : [];
  actions.forEach((step, index) => {
    if (isRecord(step) && Object.hasOwn(step, 'action')) list.push([index, step]);
  });
  return list;
}

export function editing(caseObj: CaseLike): {
  actions: Array<{ index: number; id: string; action: unknown }>;
  fixed_action_order: boolean;
  assertions_editable: boolean;
  read_only: string[];
} {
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

export function verification(projectId: string, caseObj: CaseLike): {
  status: string;
  current_status: string | null;
  business_status: string;
  current: boolean;
  last_status: string | null;
  last_run_id: string | null;
  reason: string;
} {
  const result = one(
    'SELECT r.* FROM results r JOIN runs u ON u.id = r.run_id WHERE r.project_id = ? AND r.case_id = ? '
    + "AND r.prerequisite = 0 AND u.trigger != 'login' AND u.family != 'load' ORDER BY r.id DESC LIMIT 1",
    [projectId, caseObj.id],
  ) as ResultRow | null | undefined;
  const current = Boolean(result && executionInputs.resultCurrent(projectId, caseObj as unknown as Parameters<typeof executionInputs.resultCurrent>[1], result as unknown as Parameters<typeof executionInputs.resultCurrent>[2]));
  const parsedDetail = current && result?.detail ? (JSON.parse(result.detail) as JsonRecord) : null;
  const business = typeof parsedDetail?.business_status === 'string' ? parsedDetail.business_status : 'Unverified';
  let status: string | null = current ? (result?.status ?? null) : null;
  if (status === 'Pass' && business !== 'Pass') status = 'Unverified';
  return {
    status: status || 'NotRun',
    current_status: status,
    business_status: business,
    current,
    last_status: result ? (result.status ?? null) : null,
    last_run_id: result ? (result.run_id ?? null) : null,
    reason: current
      ? (result?.reason || '当前输入已有真实执行证据。')
      : '当前版本或依赖输入尚无有效证据，请手动验证；旧结果作为历史保留。',
  };
}

export function get(projectId: string, caseId: string) {
  return withProjectLock(projectId, () => {
    const c = projects.case(projectId, caseId) as CaseLike;
    return {
      case: c,
      content_revision: paging.revision(c),
      editing: editing(c),
      verification: verification(projectId, c),
    };
  });
}

function checkShape(candidate: unknown, current: CaseLike): asserts candidate is CaseLike {
  if (!isRecord(candidate)) throw new Error('case 需要是完整用例对象');
  for (const key of ['id', 'kind', 'schema_version']) {
    if (candidate[key] !== current[key]) throw new Error(`已有用例不能修改 ${key}`);
  }
  if (!isRecord(candidate.extensions)) throw new Error('extensions 需要是对象');
  candidate.revision = current.revision;
}

function cleanAction(step: JsonRecord, previous: JsonRecord): JsonRecord {
  Reflect.deleteProperty(step, '_edit_id');
  if (step.action !== previous.action) {
    const actionKey = typeof step.action === 'string' ? step.action : '';
    const actionMeta = (ir.ACTIONS as unknown as Record<string, [boolean, string[]] | undefined>)[actionKey];
    const [needsTarget, required] = actionMeta ?? [false, []];
    const allowed = new Set([...required, ...(step.action === 'captcha' ? ['image_context'] : []), ...(step.action === 'dialog' ? ['prompt_text'] : [])]);
    for (const key of ACTION_VALUE_FIELDS) {
      if (!allowed.has(key)) Reflect.deleteProperty(step, key);
    }
    if (!needsTarget && step.action !== 'press') {
      for (const key of TARGET_FIELDS) {
        Reflect.deleteProperty(step, key);
      }
    }
  }
  return step;
}

function validateUiActions(candidate: CaseLike, current: CaseLike): void {
  const extensions = candidate.extensions ?? {};
  const automation = extensions.automation;
  if (
    automation === undefined
    && !Object.hasOwn(extensions, 'automation')
    && !Object.hasOwn(current.extensions ?? {}, 'automation')
  ) {
    return;
  }
  if (!isRecord(automation) || !Array.isArray(automation.actions ?? [])) {
    throw new Error('页面用例需要完整的 automation.actions');
  }
  const steps = Array.isArray(automation.actions) ? automation.actions : [];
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
  incoming.forEach(([, step], idx) => {
    const orig = originals[idx];
    if (orig) cleanAction(step, orig);
  });
  ir.validate(automation);
  const assertions = Array.isArray(automation.assertions) ? automation.assertions : [];
  if (assertions.some((step) => isRecord(step) && Object.hasOwn(step, 'action'))) {
    throw new Error('结束断言不能包含动作');
  }
  for (const step of [...steps, ...assertions]) {
    if (isRecord(step)) Reflect.deleteProperty(step, '_edit_id');
  }
}

function documentValue(key: string, value: unknown): unknown {
  return key === 'steps' ? caseDocument.extractSteps(value) : value;
}

function mergeDocument(candidate: CaseLike, current: CaseLike): void {
  const extensions = candidate.extensions ?? {};
  const supplied = extensions.test_case_document;
  if (supplied === null || supplied === undefined) return;
  if (!isRecord(supplied)) throw new Error('功能用例设计需要是对象');
  const previous = caseDocument.document(current) as JsonRecord;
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

function preserveProvenance(candidate: CaseLike, current: CaseLike): void {
  const extensions = candidate.extensions ?? {};
  const previous = current.extensions ?? {};
  for (const key of PROVENANCE_FIELDS) {
    if (Object.hasOwn(previous, key)) extensions[key] = structuredClone(previous[key]);
    else {
      Reflect.deleteProperty(extensions, key);
    }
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

function validateCandidate(candidate: CaseLike, projectId: string): void {
  const schemaPath = join(SKILL, 'references/case.schema.json');
  const errors = store.validateWithSchema(schemaPath, candidate) as Array<{ json_path?: string; message?: string }>;
  const firstError = errors[0];
  if (firstError) throw new Error(`用例 Schema 不符：${firstError.json_path}：${firstError.message}`);
  const requirements = new Set(readRequirementRecords(projects.path(projectId)).map((item) => (isRecord(item) ? item.id : undefined)));
  const reqIds = Array.isArray(candidate.requirement_ids) ? candidate.requirement_ids : [];
  if (!reqIds.every((rid) => typeof rid === 'string' && requirements.has(rid))) {
    throw new Error('用例关联了不存在的需求');
  }
  // Plaintext credentials allowed directly per AGENTS.md rule #4.
  if (candidate.kind === 'api') store.validateSavedApiContract(candidate as unknown as Parameters<typeof store.validateSavedApiContract>[0]);
  const extensions = candidate.extensions ?? {};
  const dependencies = extensions.depends_on ?? [];
  if (
    !Array.isArray(dependencies)
    || dependencies.some((item) => typeof item !== 'string' || !item)
    || new Set(dependencies).size !== dependencies.length
  ) {
    throw new Error('前置用例需要是不重复的用例编号数组');
  }
  const active: Record<string, unknown> = Object.fromEntries(projects.cases(projectId).map((c) => [c.id, c]));
  active[candidate.id] = candidate;
  executionInputs.buildPlan([candidate.id], active as unknown as Parameters<typeof executionInputs.buildPlan>[1]);
}

function normalizeAndCheckUiUrls(draft: CaseLike, current: CaseLike, projectId: string): void {
  const auto = draft.extensions?.automation;
  if (!isRecord(auto)) return;
  const origAuto = isRecord(current.extensions?.automation) ? current.extensions.automation : {};
  const config = projects.config(projectId);
  const baseUrl = typeof config.base_url === 'string' ? config.base_url : '';
  const rebase = ir.rebase_origins(config);
  const envOrigins = environments.environmentList(config).map((item) => item.base_url).filter(Boolean);
  const allRebase = [...new Set([...(rebase ?? []), ...envOrigins])];
  const allowedOrigins = new Set<string>();
  for (const candidate of [
    baseUrl,
    ...allRebase,
    ...(Array.isArray(config.allowed_origins) ? config.allowed_origins : []),
  ]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const origin = ir.origin_of(candidate.trim()).toLowerCase();
      if (origin && !origin.endsWith('://')) allowedOrigins.add(origin);
    } catch {
      // Ignore malformed origin entries already stored on project config.
    }
  }
  const validateNavUrl = (url: string, previousUrl: string): string => {
    const trimmed = url.trim();
    if (!trimmed || trimmed.includes('{{')) return trimmed;
    if (/^https?:\/\//i.test(trimmed) && trimmed !== previousUrl.trim()) {
      const origin = ir.origin_of(trimmed).toLowerCase();
      if (!allowedOrigins.has(origin)) {
        throw new Error(`目标地址 ${origin} 不在项目环境白名单中，请通过「项目设置 → 运行环境」添加或修改环境地址`);
      }
    }
    return ir.normalize_case_url(trimmed, baseUrl, allRebase);
  };
  if (typeof auto.start_url === 'string') {
    auto.start_url = validateNavUrl(auto.start_url, typeof origAuto.start_url === 'string' ? origAuto.start_url : '');
  }
  const origActions = Array.isArray(origAuto.actions) ? origAuto.actions : [];
  if (Array.isArray(auto.actions)) {
    auto.actions.forEach((step, idx) => {
      if (!isRecord(step)) return;
      const origStep = isRecord(origActions[idx]) ? origActions[idx] : {};
      if ((step.action === 'goto' || step.action === 'tab_new') && typeof step.url === 'string') {
        step.url = validateNavUrl(step.url, typeof origStep.url === 'string' ? origStep.url : '');
      }
      if ((step.assertion === 'url' || step.assertion === 'url_contains') && typeof step.expected === 'string') {
        step.expected = ir.normalize_url_assertion(step.expected, baseUrl, allRebase);
      }
    });
  }
  if (Array.isArray(auto.assertions)) {
    for (const step of auto.assertions) {
      if (!isRecord(step)) continue;
      if ((step.assertion === 'url' || step.assertion === 'url_contains') && typeof step.expected === 'string') {
        step.expected = ir.normalize_url_assertion(step.expected, baseUrl, allRebase);
      }
    }
  }
}

export function save(projectId: string, caseId: string, candidate: unknown, expectedContentRevision: unknown) {
  if (typeof expectedContentRevision !== 'string' || !domain.HASH.test(expectedContentRevision)) {
    throw new Error('保存需要完整定义 GET 返回的 expected_content_revision');
  }
  return withProjectLock(projectId, () => {
    const current = projects.case(projectId, caseId) as CaseLike;
    const revision = paging.revision(current);
    if (revision !== expectedContentRevision) throw new CaseEditConflictError(current);
    const draft = structuredClone(candidate);
    checkShape(draft, current);
    if (draft.kind === 'ui') {
      validateUiActions(draft, current);
      normalizeAndCheckUiUrls(draft, current, projectId);
    }
    mergeDocument(draft, current);
    preserveProvenance(draft, current);
    validateCandidate(draft, projectId);
    const changed = stableJson(draft) !== stableJson(current);
    if (changed) {
      draft.revision = (typeof current.revision === 'number' ? current.revision : 0) + 1;
      projects.saveCases(projectId, [draft as unknown as Parameters<typeof projects.saveCases>[1][number]], { expectedHashes: { [caseId]: revision } });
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
