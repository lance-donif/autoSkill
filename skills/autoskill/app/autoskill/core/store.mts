// QA canonical store, independent API executor and export adapters.
import { textOrEmpty } from './text.mts';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { isFile, isRecord, stableJson } from '../files.mts';
import { SKILL } from '../paths.mts';

export type CaseKind = 'ui' | 'api';
export type CaseState = 'Pass' | 'Fail' | 'Blocked' | 'Not Run';

export interface SchemaValidationError {
  json_path: string;
  validator: string;
  message: string;
}

export interface CompiledValidator {
  (data: unknown): boolean;
  errors?: ReadonlyArray<{ instancePath: string; keyword: string; message?: string }> | null;
}

export interface CaseAssertions {
  status: number;
  json_equals?: Record<string, unknown>;
  body_contains?: unknown[];
  header_contains?: Record<string, unknown>;
  schema?: unknown;
  max_ms?: number;
  [key: string]: unknown;
}

export interface CaseRecord {
  schema_version?: string;
  id: string;
  kind: CaseKind;
  revision: number;
  lifecycle: string;
  requirement_ids: string[];
  title?: string;
  assertions?: CaseAssertions;
  extensions?: {
    depends_on?: string[];
    postconditions?: unknown[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface ResultAssertionCheck {
  name?: string;
  passed: boolean;
  [key: string]: unknown;
}

export interface ResultRecord {
  case_id: string;
  case_revision?: number;
  case_content_sha256?: string;
  status: CaseState;
  actual?: string;
  reason?: string;
  evidence?: string[];
  assertions?: ResultAssertionCheck[];
  [key: string]: unknown;
}

export interface CoverageRow {
  requirement_id: string;
  module: string;
  title: string;
  case_ids: string[];
  covered: boolean;
}

export interface CoverageReport {
  requirements: number;
  covered: number;
  ratio: number | null;
  rows: CoverageRow[];
}

export interface ValidateOptions {
  checkResults?: boolean;
}

export interface PrepareCasesOptions {
  preserveRevisions?: boolean;
}

export interface SaveCasesOptions {
  preserveRevisions?: boolean;
  requirements?: Array<Record<string, unknown>> | null;
}

export interface SyncSkillsOptions {
  documents?:
    | [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
    | { metadata: Record<string, unknown>; config: Record<string, unknown>; auth: Record<string, unknown> }
    | null;
  definitions?: CaseRecord[] | null;
}

export interface OpenApiInventoryEntry {
  method: string;
  path: string;
  api_source: 'openapi';
  source_ref: string;
  operation: unknown;
  path_parameters: unknown;
  document_security: unknown;
  servers: unknown;
  unresolved_refs_possible: boolean;
}

export const ROOT: string = SKILL;
export const VERSION = '1.1.0';
export const SUPPORTED_VERSIONS: ReadonlyArray<string> = Object.freeze(['1.0.0', '1.1.0']);
export const STATES: ReadonlyArray<CaseState> = Object.freeze(['Pass', 'Fail', 'Blocked', 'Not Run']);
export const FILES: Readonly<Record<CaseKind, string>> = Object.freeze({
  ui: 'functional-cases.json',
  api: 'api-cases.json',
});

export const COMMON: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['schema_version', '格式版本'],
  ['id', '用例编号'],
  ['kind', '用例类型'],
  ['revision', '用例修订'],
  ['lifecycle', '生命周期'],
  ['module', '所属模块'],
  ['requirement_ids', '关联需求'],
  ['title', '用例标题'],
  ['priority', '优先级'],
  ['preconditions', '前置条件'],
  ['steps', '测试步骤'],
  ['test_data', '测试数据'],
  ['expected', '预期结果'],
  ['source', '来源'],
  ['risk', '执行风险'],
  ['tags', '标签'],
  ['extensions', '扩展字段'],
]);

export const API_COLS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['api_source', '接口来源'],
  ['source_ref', '来源定位'],
  ['method', '请求方式'],
  ['path', '接口地址'],
  ['headers', 'Headers'],
  ['params', 'Query 参数'],
  ['json', '请求体'],
  ['assertions', '预期断言'],
]);

export const RESULT_COLS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['status', '测试状态'],
  ['actual', '实际结果'],
  ['reason', '失败或阻塞原因'],
  ['evidence', '证据'],
  ['run_id', '运行编号'],
  ['case_revision', '执行用例修订'],
  ['started_at', '执行时间'],
  ['actual_assertions', '实际断言'],
]);

const STARTER_KNOWLEDGE: Readonly<Record<string, string>> = {
  'index.md': '# 知识库\n\n- [业务流与上下游依赖](flows.md)\n- [名词词典](glossary.md)\n- [页面路径](routes.md)\n- [系统坑点](quirks.md)\n',
  'flows.md': '# 业务流与上下游依赖\n\n- 模块入口与核心页面：\n- 上游造数 -> 下游消费链与前置用例（TC-*）：\n- 跨项目依赖与环境/账号约定：\n',
  'glossary.md': '# 名词词典\n',
  'routes.md': '# 页面路径\n',
  'quirks.md': '# 系统坑点\n',
};

interface AjvInstance {
  compile: (schema: Record<string, unknown> | boolean) => unknown;
  validateSchema: (schema: Record<string, unknown> | boolean) => boolean;
  errors?: ReadonlyArray<unknown> | null;
}

const isObj = (value: unknown): value is Record<string, unknown> => isRecord(value);

const ajv = new (Ajv2020 as unknown as new (options: { allErrors: boolean; strict: boolean }) => AjvInstance)({
  allErrors: true,
  strict: false,
});
const compiledValidators = new Map<string, CompiledValidator>();

export function now(): string {
  return new Date().toISOString().replace(/Z$/, '+00:00');
}

export function read(file: string | URL): unknown {
  return JSON.parse(readFileSync(String(file), 'utf8').replace(/^\uFEFF/, ''));
}

export function jsonBytes(obj: unknown, { sortKeys = false }: { sortKeys?: boolean } = {}): Buffer {
  const payload = sortKeys ? JSON.parse(stableJson(obj)) : obj;
  return Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

export function writeBytes(file: string | URL, raw: Buffer | Uint8Array | string): void {
  const p = String(file);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${randomUUID().replaceAll('-', '')}.tmp`;
  writeFileSync(tmp, raw);
  renameSync(tmp, p);
}

export function write(file: string | URL, obj: unknown): void {
  writeBytes(file, jsonBytes(obj));
}

export function loadCases(projectDir: string | URL): CaseRecord[] {
  const out: CaseRecord[] = [];
  for (const filename of Object.values(FILES)) {
    out.push(...(read(join(String(projectDir), 'testcases', filename)) as CaseRecord[]));
  }
  return out;
}

export function loadResults(projectDir: string | URL): ResultRecord[] {
  const out: ResultRecord[] = [];
  for (const kind of Object.keys(FILES)) {
    out.push(...(read(join(String(projectDir), 'execution', `${kind}-results.json`)) as ResultRecord[]));
  }
  return out;
}

export function safeFile(projectDir: string | URL, rel: unknown): string {
  if (typeof rel !== 'string' || isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw new Error('证据必须使用无 .. 的相对路径');
  }
  const base = resolve(String(projectDir));
  const dest = resolve(base, rel);
  const relBack = relative(base, dest);
  if (relBack === '..' || relBack.startsWith(`..${sep}`) || isAbsolute(relBack)) {
    throw new Error('证据路径越界');
  }
  return dest;
}

const SCHEMA_CONSTRAINTS: ReadonlyArray<string> = [
  'enum', 'required', 'minProperties', 'maxProperties',
  'minItems', 'maxItems', 'contains', 'minLength', 'maxLength',
  'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'not',
];

export function meaningfulSchema(value: unknown): boolean {
  if (value === false) return true;
  if (!isObj(value) || Object.keys(value).length === 0) return false;
  for (const key of ['anyOf', 'oneOf']) {
    if (Object.hasOwn(value, key)) {
      const branch = value[key];
      if (!Array.isArray(branch) || branch.length === 0 || !branch.every((v) => meaningfulSchema(v))) {
        return false;
      }
    }
  }
  // const matches one exact JSON value, including an empty array or object.
  if (Object.hasOwn(value, 'const')) return true;
  for (const key of SCHEMA_CONSTRAINTS) {
    if (Object.hasOwn(value, key)) {
      const v = value[key];
      if (!(Array.isArray(v) && v.length === 0) && !(isObj(v) && Object.keys(v).length === 0)) {
        return true;
      }
    }
  }
  if (value.additionalProperties === false) return true;
  if (Object.hasOwn(value, 'type')) {
    const t = value.type;
    if (t !== 'object' && !(Array.isArray(t) && t.length === 1 && t[0] === 'object')) {
      return true;
    }
  }
  if (Array.isArray(value.allOf) && value.allOf.some((v) => meaningfulSchema(v))) return true;
  return Object.hasOwn(value, 'anyOf') || Object.hasOwn(value, 'oneOf');
}

export function externalSchemaRefs(value: unknown): string[] {
  const refs: string[] = [];
  if (isObj(value)) {
    for (const [key, item] of Object.entries(value)) {
      if ((key === '$ref' || key === '$dynamicRef') && typeof item === 'string' && !item.startsWith('#')) {
        refs.push(item);
      }
      refs.push(...externalSchemaRefs(item));
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      refs.push(...externalSchemaRefs(item));
    }
  }
  return refs;
}

export function validPointer(ptr: unknown): ptr is string {
  return typeof ptr === 'string' && (ptr === '' || (ptr.startsWith('/') && !/~(?![01])/.test(ptr)));
}

export const SAFE_CREDENTIAL = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Za-z_][A-Za-z0-9_]*\}\})$/;
const COOKIE_PAIR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+=(?:\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\}|\{\{[A-Za-z_][A-Za-z0-9_]*\}\})$/;

function isCredentialReference(value: unknown, normalized: string, path: ReadonlyArray<string | number>): boolean {
  if (typeof value !== 'string') return false;
  if (SAFE_CREDENTIAL.test(value)) return true;
  if (normalized !== 'cookie' || path.length !== 1 || path[0] !== 'headers') return false;
  return value.split(';').every((item) => COOKIE_PAIR.test(item.trim()));
}

export function hasRealAssertion(a: CaseAssertions): boolean {
  if (a.status === 204 || a.status === 205 || (a.status >= 300 && a.status < 400)) return true;
  return Boolean(a.json_equals && Object.keys(a.json_equals).length)
    || Boolean(a.body_contains?.length)
    || Boolean(a.header_contains && Object.keys(a.header_contains).length)
    || meaningfulSchema(a.schema);
}

const SENSITIVE_FIELD_NAMES = new Set<string>([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie',
  'password', 'passwd', 'secret', 'clientsecret', 'apikey',
  'accesstoken', 'refreshtoken', 'token', 'credential',
]);
const SENSITIVE_SUFFIXES: ReadonlyArray<string> = ['token', 'secret', 'apikey', 'password', 'cookie'];

export function credentialErrors(
  value: unknown,
  location: string = 'data',
  _path: ReadonlyArray<string | number> = [],
): string[] {
  const errors: string[] = [];
  if (isObj(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (_path.length === 1 && _path[0] === 'assertions' && key === 'schema') continue;
      if (key === 'extract' && isObj(item) && Object.values(item).every((v) => validPointer(v))) continue;
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      const target = `${location}.${key}`;
      const isSensitive = SENSITIVE_FIELD_NAMES.has(normalized) || SENSITIVE_SUFFIXES.some((s) => normalized.endsWith(s));
      if (isSensitive && item !== '' && item !== null && item !== undefined && !isCredentialReference(item, normalized, _path)) {
        errors.push(`${target}: 敏感字段只能写成 \${ENV:名称} 或 {{变量}} 引用，不能写入真实值`);
      }
      errors.push(...credentialErrors(item, target, [..._path, key]));
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => {
      errors.push(...credentialErrors(item, `${location}[${index}]`, [..._path, index]));
    });
  }
  return errors;
}

export function formatAjvPath(instancePath: string): string {
  if (!instancePath) return '$';
  return '$' + instancePath.replaceAll('/', '.');
}

export function getSchemaValidator(schemaPathOrObj: string | Record<string, unknown> | boolean): CompiledValidator {
  const key = typeof schemaPathOrObj === 'string' ? schemaPathOrObj : stableJson(schemaPathOrObj);
  const cached = compiledValidators.get(key);
  if (cached) return cached;
  const schema = typeof schemaPathOrObj === 'string'
    ? (read(schemaPathOrObj) as Record<string, unknown> | boolean)
    : schemaPathOrObj;
  const validateFn = ajv.compile(schema) as unknown as CompiledValidator;
  compiledValidators.set(key, validateFn);
  return validateFn;
}

export function validateWithSchema(
  schemaPathOrObj: string | Record<string, unknown> | boolean,
  data: unknown,
): SchemaValidationError[] {
  const validateFn = getSchemaValidator(schemaPathOrObj);
  if (validateFn(data)) return [];
  return (validateFn.errors ?? []).map((err) => ({
    json_path: formatAjvPath(err.instancePath),
    validator: err.keyword,
    message: err.message || 'schema validation failed',
  }));
}

export function checkSchemaValid(schema: unknown): boolean {
  try {
    ajv.validateSchema(schema as Record<string, unknown> | boolean);
    if (ajv.errors?.length) {
      return false;
    }
    // Compiling ensures draft-2020-12 structural validity (e.g., invalid regex or $schema).
    ajv.compile(schema as Record<string, unknown> | boolean);
    return true;
  } catch {
    return false;
  }
}

function validateProjectCollections(
  project: unknown,
  reqs: unknown,
  caseLists: Record<string, unknown>,
  resultLists: Record<string, unknown>,
  errors: string[],
): void {
  if (!isObj(project)) {
    errors.push('project.json 必须是对象');
  } else if (!SUPPORTED_VERSIONS.includes(String(project.schema_version))) {
    errors.push('不支持的项目 schema_version');
  }
  const collections: Array<[string, unknown]> = [
    ['requirements', reqs],
    ...Object.entries(caseLists),
    ...Object.entries(resultLists).map(([k, v]): [string, unknown] => [`${k} results`, v]),
  ];
  for (const [label, items] of collections) {
    if (!Array.isArray(items)) {
      errors.push(`${label}: 必须是数组`);
    } else if (items.some((item) => !isObj(item))) {
      errors.push(`${label}: 数组元素必须是对象`);
    }
  }
}

export function validationRequirementIds(
  reqs: ReadonlyArray<Record<string, unknown>>,
  errors: string[],
): Set<string> {
  const reqIds = new Set<string>();
  for (const r of reqs) {
    if (!['id', 'module', 'title', 'source'].every((x) => typeof r[x] === 'string' && (r[x] as string).trim())) {
      errors.push('需求必填字段缺失');
      continue;
    }
    const id = r.id as string;
    if (reqIds.has(id)) errors.push('需求 ID 重复');
    reqIds.add(id);
  }
  return reqIds;
}

function validateApiContract(c: CaseRecord, cid: string, errors: string[]): void {
  const a = c.assertions;
  if (!a) return;
  if (Object.hasOwn(a, 'schema')) {
    if (!checkSchemaValid(a.schema)) errors.push(`${cid}: 响应 schema 非法`);
    if (!meaningfulSchema(a.schema)) errors.push(`${cid}: 响应 schema 没有有效约束`);
    if (externalSchemaRefs(a.schema).length) errors.push(`${cid}: 响应Schema必须先显式解析外部引用，禁止运行时自动访问`);
  }
  for (const ptr of Object.keys(a.json_equals ?? {})) {
    if (!validPointer(ptr)) errors.push(`${cid}: 非法 JSON Pointer`);
  }
}

function validateBusinessAssertions(byid: Record<string, CaseRecord>, errors: string[]): void {
  for (const item of Object.values(byid)) {
    if (item.kind !== 'api') continue;
    const assertions = item.assertions;
    if (!assertions) continue;
    if (assertions.status < 400 && !(hasRealAssertion(assertions) || item.extensions?.postconditions?.length)) {
      errors.push(`${item.id}: 仅校验响应状态码，缺少业务断言`);
    }
  }
}

function validateCaseCatalog(
  caseLists: Record<string, CaseRecord[]>,
  reqIds: ReadonlySet<string>,
  schemaPath: string,
  errors: string[],
): Record<string, CaseRecord> {
  const byid: Record<string, CaseRecord> = {};
  for (const [kind, items] of Object.entries(caseLists)) {
    for (const c of items) {
      const schemaErrors = validateWithSchema(schemaPath, c);
      if (schemaErrors.length) {
        for (const e of schemaErrors) {
          errors.push(`用例结构错误: ${e.json_path} / ${e.validator}`);
        }
        continue;
      }
      const cid = c.id;
      if (c.kind !== kind) errors.push(`${cid}: 存储文件与 kind 不匹配`);
      if (Object.hasOwn(byid, cid)) errors.push(`${cid}: 用例 ID 重复`);
      byid[cid] = c;
      for (const rid of c.requirement_ids) {
        if (!reqIds.has(rid)) errors.push(`${cid}: 未知需求 ${rid}`);
      }
      if (kind === 'api') validateApiContract(c, cid, errors);
    }
  }
  return byid;
}

function validateResultEvidence(
  p: string,
  r: ResultRecord,
  c: CaseRecord,
  cid: string,
  status: 'Pass' | 'Fail',
  errors: string[],
): void {
  if (r.case_content_sha256 !== caseFingerprint(c)) {
    errors.push(`${cid}: 用例内容已变化或缺少内容哈希，旧结果不能复用`);
  }
  const checks = r.assertions;
  if (!r.actual || !r.evidence?.length || !checks?.length) {
    errors.push(`${cid}: 缺少实际结果、断言或证据`);
  } else if (status === 'Pass' && !checks.every((a) => a.passed)) {
    errors.push(`${cid}: Pass 包含失败断言`);
  } else if (status === 'Fail' && checks.every((a) => a.passed)) {
    errors.push(`${cid}: Fail 没有失败断言`);
  }
  for (const rel of r.evidence ?? []) {
    try {
      if (!isFile(safeFile(p, rel))) errors.push(`${cid}: 证据不存在`);
    } catch {
      errors.push(`${cid}: 非法证据路径`);
    }
  }
}

function validateResultCatalog(
  p: string,
  resultLists: Record<string, ResultRecord[]>,
  resultSchemaPath: string,
  byid: Record<string, CaseRecord>,
  errors: string[],
  seen: Set<string>,
): void {
  for (const [kind, items] of Object.entries(resultLists)) {
    for (const r of items) {
      const schemaErrors = validateWithSchema(resultSchemaPath, r);
      if (schemaErrors.length) {
        for (const e of schemaErrors) {
          errors.push(`结果结构错误: ${e.json_path} / ${e.validator}`);
        }
        continue;
      }
      const cid = r.case_id;
      const c = byid[cid];
      if (!c) {
        errors.push(`${cid}: 结果关联未知用例`);
        continue;
      }
      if (c.kind !== kind) errors.push(`${cid}: 结果通道不匹配`);
      if (seen.has(cid)) errors.push(`${cid}: 重复当前结果`);
      seen.add(cid);
      if (r.case_revision !== c.revision) errors.push(`${cid}: 旧版本结果，先归档后再执行`);
      const status = r.status;
      if (status === 'Pass' || status === 'Fail') {
        validateResultEvidence(p, r, c, cid, status, errors);
      }
      if (status === 'Blocked' && !r.reason) errors.push(`${cid}: Blocked 缺少原因`);
    }
  }
}

export function validate(projectDir: string | URL, { checkResults = true }: ValidateOptions = {}): string[] {
  const p = String(projectDir);
  const errors: string[] = [];
  let project: unknown;
  let reqs: unknown;
  let caseLists: Record<string, unknown>;
  let resultLists: Record<string, unknown>;
  try {
    project = read(join(p, 'project.json'));
    reqs = read(join(p, 'analysis/requirements.json'));
    caseLists = Object.fromEntries(Object.entries(FILES).map(([kind, filename]) => [kind, read(join(p, 'testcases', filename))]));
    resultLists = checkResults
      ? Object.fromEntries(Object.keys(FILES).map((kind) => [kind, read(join(p, 'execution', `${kind}-results.json`))]))
      : {};
  } catch (error) {
    const errName = error instanceof Error ? error.name : 'Error';
    return [`项目 JSON 文件无法读取: ${errName || 'Error'}`];
  }
  validateProjectCollections(project, reqs, caseLists, resultLists, errors);
  if (errors.length) return errors;
  const reqIds = validationRequirementIds(reqs as Array<Record<string, unknown>>, errors);
  const byid = validateCaseCatalog(caseLists as Record<string, CaseRecord[]>, reqIds, join(ROOT, 'references/case.schema.json'), errors);
  if (checkResults) validateBusinessAssertions(byid, errors);
  const seen = new Set<string>();
  validateResultCatalog(p, resultLists as Record<string, ResultRecord[]>, join(ROOT, 'references/result.schema.json'), byid, errors, seen);
  return errors;
}

export function requireValid(projectDir: string | URL, { checkResults = true }: ValidateOptions = {}): void {
  const errors = validate(projectDir, { checkResults });
  if (errors.length) throw new Error(errors.join('\n'));
}

export function init(projectDir: string | URL): void {
  const p = String(projectDir);
  if (statSync(p, { throwIfNoEntry: false })) {
    throw new Error('目标已存在，拒绝覆盖；请选择新项目目录');
  }
  for (const sub of [
    'input', 'analysis', 'testcases', 'testcase-skill', 'knowledge',
    'execution/screenshots', 'execution/logs', 'execution/history',
    'output', 'versions', 'staging',
  ]) {
    mkdirSync(join(p, sub), { recursive: true });
  }
  write(join(p, 'project.json'), { id: `PRJ-${randomUUID().replaceAll('-', '').slice(0, 12)}`, schema_version: VERSION, created_at: now() });
  write(join(p, 'qa-config.json'), {
    mode: 'review',
    execution_authorized: false,
    base_url: '',
    allowed_origins: [],
    approvals: [],
    timeout_seconds: 20,
    cleanup_status: '未执行；未创建数据',
  });
  for (const sub of [
    'analysis/requirements.json', 'analysis/api-inventory.json',
    'testcases/functional-cases.json', 'testcases/api-cases.json',
    'execution/ui-results.json', 'execution/api-results.json',
  ]) {
    write(join(p, sub), []);
  }
  writeFileSync(
    join(p, 'testcase-skill/SKILL.md'),
    '# 项目测试规范\n\n待需求分析后补充业务规则、适用场景、来源及待确认项。主控须主动读取。\n',
    'utf8',
  );
  mkdirSync(join(p, 'knowledge/raw'), { recursive: true });
  for (const [name, content] of Object.entries(STARTER_KNOWLEDGE)) {
    writeFileSync(join(p, 'knowledge', name), content, 'utf8');
  }
}

export function coverage(projectDir: string | URL): CoverageReport {
  const p = String(projectDir);
  const cases = loadCases(p).filter((c) => c.lifecycle === 'active');
  const rows: CoverageRow[] = [];
  for (const r of read(join(p, 'analysis/requirements.json')) as Array<Record<string, unknown>>) {
    const id = textOrEmpty(r.id ?? r.req_id ?? r.requirement_id).trim();
    if (!id) continue;
    const ids = cases.filter((c) => c.requirement_ids.includes(id)).map((c) => c.id);
    rows.push({
      requirement_id: id,
      module: String(r.module),
      title: String(r.title),
      case_ids: ids,
      covered: Boolean(ids.length),
    });
  }
  const coveredCount = rows.filter((r) => r.covered).length;
  const obj: CoverageReport = {
    requirements: rows.length,
    covered: coveredCount,
    ratio: rows.length ? coveredCount / rows.length : null,
    rows,
  };
  write(join(p, 'analysis/coverage.json'), obj);
  return obj;
}

export function resolved(v: unknown): unknown {
  if (typeof v === 'string') {
    const match = /^\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(v);
    if (match) {
      const envKey = match[1];
      if (!envKey || !Object.hasOwn(process.env, envKey)) throw new Error(`缺少凭据环境变量 ${envKey ?? ''}`);
      return process.env[envKey];
    }
    if (v.includes('${ENV:')) throw new Error('环境变量引用必须是完整字符串');
  }
  if (Array.isArray(v)) return v.map((x) => resolved(x));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolved(x)]));
  return v;
}

export function pointer(v: unknown, ptr: string): unknown {
  if (!validPointer(ptr)) throw new Error('非法 JSON Pointer');
  if (ptr === '') return v;
  let cur: unknown = v;
  for (const encodedToken of ptr.slice(1).split('/')) {
    const token = encodedToken.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(cur)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) throw new Error(`KeyError: ${token}`);
      const idx = Number(token);
      if (idx >= cur.length) throw new Error(`IndexError: ${token}`);
      cur = cur[idx];
    } else if (isObj(cur)) {
      if (!Object.hasOwn(cur, token)) throw new Error(`KeyError: ${token}`);
      cur = cur[token];
    } else {
      throw new Error(`KeyError: ${token}`);
    }
  }
  return cur;
}

export function requestUrl(
  config: { base_url: string; [key: string]: unknown },
  caseObj: { path: string; [key: string]: unknown },
): string {
  const base = config.base_url;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error('base_url 必须是 HTTP(S) origin');
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol)
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || !['', '/'].includes(parsed.pathname)
    || parsed.search
    || parsed.hash
  ) {
    throw new Error('base_url 必须是 HTTP(S) origin');
  }
  const origin = `${parsed.protocol}//${parsed.host}`;
  const path = caseObj.path;
  let decoded = path;
  for (let i = 0; i < 3; i += 1) {
    try { decoded = decodeURIComponent(decoded); } catch { break; }
  }
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path);
  if (
    !path.startsWith('/')
    || decoded.startsWith('//')
    || decoded.includes('\\')
    || decoded.split('/').some((x) => x === '.' || x === '..')
    || hasScheme
    || path.includes('?')
    || path.includes('#')
  ) {
    throw new Error('拒绝不安全或含 query 的接口路径；query 请用 params');
  }
  return origin + path;
}

export function archiveChannel(projectDir: string | URL, kind: string): void {
  const p = String(projectDir);
  const old = read(join(p, 'execution', `${kind}-results.json`)) as ResultRecord[];
  if (!old.length) return;
  const target = join(p, 'execution/history', `ARCHIVE-${randomUUID().replaceAll('-', '')}`);
  mkdirSync(target, { recursive: true });
  for (const r of old) {
    for (const rel of r.evidence ?? []) {
      const src = safeFile(p, rel);
      if (isFile(src)) {
        const dest = join(target, rel);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(src, dest);
      }
    }
  }
  write(join(target, `${kind}-results.json`), old);
}

export function caseFingerprint(caseObj: unknown): string {
  return createHash('sha256').update(stableJson(caseObj), 'utf8').digest('hex');
}

export function merged(projectDir: string | URL): Array<CaseRecord & Record<string, unknown>> {
  const p = String(projectDir);
  const stored: Record<string, ResultRecord> = Object.fromEntries(loadResults(p).map((r) => [r.case_id, r]));
  const rows: Array<CaseRecord & Record<string, unknown>> = [];
  for (const c of loadCases(p)) {
    let result: Partial<ResultRecord> = stored[c.id] ?? { status: 'Not Run' };
    if (
      (result.status === 'Pass' || result.status === 'Fail')
      && (result.case_revision !== c.revision || result.case_content_sha256 !== caseFingerprint(c))
    ) {
      result = { status: 'Not Run', reason: '旧执行结果与当前用例版本或内容不一致' };
    }
    const extra = Object.fromEntries(Object.entries(result).filter(([k]) => !Object.hasOwn(c, k)));
    rows.push({ ...c, actual_assertions: result.assertions ?? [], ...extra });
  }
  return rows;
}

export function summary(rows: ReadonlyArray<{ lifecycle?: string; status?: unknown }>): Record<CaseState, number> {
  const out = {} as Record<CaseState, number>;
  for (const s of STATES) {
    out[s] = rows.filter((c) => c.lifecycle === 'active' && (c.status ?? 'Not Run') === s).length;
  }
  return out;
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (isRecord(v)) s = JSON.stringify(v);
  else if (Array.isArray(v)) s = v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n');
  else {
    s = String(v);
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return s.length > 32000 ? `${s.slice(0, 32000)}\n[内容过长，请查看权威源 JSON]` : s;
}

export function syncSkills(
  projectDir: string | URL,
  { documents = null, definitions = null }: SyncSkillsOptions = {},
): void {
  const p = String(projectDir);
  let docs = documents;
  if (!docs) {
    requireValid(p, { checkResults: false });
    docs = [
      read(join(p, 'project.json')) as Record<string, unknown>,
      read(join(p, 'qa-config.json')) as Record<string, unknown>,
      isFile(join(p, 'auth.json')) ? (read(join(p, 'auth.json')) as Record<string, unknown>) : {},
    ];
  }
  const [project, config, auth] = Array.isArray(docs) ? docs : [docs.metadata, docs.config, docs.auth];
  const pid = String(project.id);
  const name = String(project.name || pid);
  const slug = pid.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
  const allCases = definitions === null ? loadCases(p) : definitions;
  const active = allCases.filter((c) => c.lifecycle === 'active');
  const uiCount = active.filter((c) => c.kind === 'ui').length;
  const login = ['ui_case', 'api_case'].map((k) => auth[k]).filter(Boolean);
  const lines = [
    '---',
    `name: ${slug}-cases`,
    `description: 「${name}」的回放用例（${uiCount} 条页面用例、${active.length - uiCount} 条接口用例）。对这个系统做回归测试、查看或补充它的用例时使用；需要 autoSkill 技能。`,
    '---',
    `# ${name}`,
    '',
    `- 被测地址：${config.base_url || '（未设置）'}`,
    '- 用例定义：`testcases/functional-cases.json`（页面）、`testcases/api-cases.json`（接口）',
    '- 业务知识：`knowledge/`（业务规则、角色、测试数据；确认过的事实可以写回这里）',
    '- 登录：' + (login.length ? `用例 ${login.join('、')}，回放和录制时自动执行，不需要手动登录` : '未定义登录用例'),
    '',
    '## 怎么用',
    '',
    '```',
    `autoskill context ${pid}          # 登录方式、分页用例与知识索引`,
    `autoskill cases ${pid} --limit 50 # 按 next_cursor 继续读取；--case <编号> 读取完整定义`,
    `autoskill knowledge list ${pid}   # 先看索引，再按需 knowledge read`,
    `autoskill run ${pid}              # 回放全部用例；前置用例自动先执行`,
    `autoskill run ${pid} --case <编号>`,
    `autoskill record start ${pid} --plan <用例编号> # 先设计后执行，结束时 autoskill record stop --wait`,
    '```',
    '',
    '## 用例',
    '',
    '| 编号 | 类型 | 标题 | 前置 |',
    '| --- | --- | --- | --- |',
  ];
  for (const c of active.slice(0, 20)) {
    const depends = (c.extensions?.depends_on ?? []).join('、');
    const title = String(c.title).replaceAll('|', '\\|');
    lines.push(`| ${c.id} | ${c.kind === 'ui' ? '页面' : '接口'} | ${title} | ${depends} |`);
  }
  if (active.length > 20) {
    lines.push('', `这里只预览前 20 条，共 ${active.length} 条。用 \`autoskill cases ${pid}\` 按返回的 next_cursor 继续读取，或明确加 \`--all\`。`);
  }
  writeFileSync(join(p, 'SKILL.md'), lines.join('\n') + '\n', 'utf8');
  rmSync(join(p, 'case-skills'), { recursive: true, force: true });
}

export function validateSavedApiContract(c: CaseRecord): void {
  const a = c.assertions;
  if (!a) return;
  const location = `${c.id}.assertions`;
  if (Object.hasOwn(a, 'schema')) {
    if (!checkSchemaValid(a.schema)) throw new Error(`${location}.schema: 响应Schema格式错误`);
    if (externalSchemaRefs(a.schema).length) throw new Error(`${location}.schema: 响应Schema禁止未解析的外部引用`);
  }
  if (Object.hasOwn(a, 'schema') && !meaningfulSchema(a.schema)) {
    throw new Error(`${location}: 接口用例缺少有效断言；请按原业务预期补充字段、响应内容、响应头或有约束的响应Schema`);
  }
  for (const ptr of Object.keys(a.json_equals ?? {})) {
    if (!validPointer(ptr)) throw new Error(`${location}.json_equals: 非法 JSON Pointer`);
  }
}

function savedCaseRevision(
  caseObj: CaseRecord,
  previous: CaseRecord | undefined,
  preserveRevisions: boolean,
): void {
  if (previous && previous.kind !== caseObj.kind) throw new Error('已有用例不能更改类型');
  if (preserveRevisions) return;
  caseObj.schema_version = VERSION;
  if (previous) {
    const left = Object.fromEntries(Object.entries(caseObj).filter(([k]) => k !== 'revision'));
    const right = Object.fromEntries(Object.entries(previous).filter(([k]) => k !== 'revision'));
    caseObj.revision = previous.revision + (stableJson(left) !== stableJson(right) ? 1 : 0);
  } else {
    caseObj.revision = 1;
  }
}

export function prepareCases(
  old: ReadonlyArray<CaseRecord>,
  incoming: unknown,
  requirements: ReadonlyArray<Record<string, unknown>>,
  { preserveRevisions = false }: PrepareCasesOptions = {},
): CaseRecord[] {
  if (!Array.isArray(incoming) || incoming.some((c) => !isRecord(c))) {
    throw new Error('用例输入必须是对象数组');
  }
  const schemaPath = join(ROOT, 'references/case.schema.json');
  const byid: Record<string, CaseRecord> = Object.fromEntries(old.map((c) => [c.id, c]));
  const proposed: CaseRecord[] = [];
  const seen = new Set<string>();
  const reqErrors: string[] = [];
  const reqIds = validationRequirementIds(requirements, reqErrors);
  if (reqErrors.length) throw new Error(reqErrors.join('；'));

  for (const raw of incoming) {
    const c = structuredClone(raw) as CaseRecord;
    const schemaErrors = validateWithSchema(schemaPath, c);
    if (schemaErrors.length) {
      throw new Error('用例Schema不符: ' + schemaErrors.map((e) => e.json_path).join(', '));
    }
    if (seen.has(c.id)) throw new Error('重复用例ID');
    if (!c.requirement_ids.every((rid) => reqIds.has(rid))) throw new Error('用例关联未知需求');
    seen.add(c.id);
    savedCaseRevision(c, byid[c.id], preserveRevisions);
    if (c.kind === 'api') validateSavedApiContract(c);
    proposed.push(c);
  }
  for (const c of old) {
    if (!seen.has(c.id)) {
      const archived = structuredClone(c);
      if (archived.lifecycle !== 'archived') {
        archived.lifecycle = 'archived';
        archived.revision = c.revision + 1;
      }
      proposed.push(archived);
    }
  }
  return proposed;
}

export function saveCases(
  projectDir: string | URL,
  incoming: unknown,
  { preserveRevisions = false, requirements = null }: SaveCasesOptions = {},
): CaseRecord[] {
  const p = String(projectDir);
  requireValid(p, { checkResults: false });
  const currentReqs = read(join(p, 'analysis/requirements.json')) as Array<Record<string, unknown>>;
  const reqs = requirements === null ? currentReqs : requirements;
  const proposed = prepareCases(loadCases(p), incoming, reqs, { preserveRevisions });
  const snapshot = join(p, 'versions', `SNAPSHOT-${randomUUID().replaceAll('-', '')}`);
  for (const rel of ['project.json', 'analysis/requirements.json', ...Object.values(FILES).map((f) => `testcases/${f}`)]) {
    const dest = join(snapshot, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(p, rel), dest);
  }
  if (requirements !== null && stableJson(requirements) !== stableJson(currentReqs)) {
    write(join(p, 'analysis/requirements.json'), requirements);
  }
  for (const [kind, filename] of Object.entries(FILES)) {
    write(join(p, 'testcases', filename), proposed.filter((c) => c.kind === kind));
  }
  syncSkills(p);
  return proposed;
}

export function importOpenapi(projectDir: string | URL, file: string | URL): OpenApiInventoryEntry[] {
  const p = String(projectDir);
  const f = String(file);
  const doc = read(f) as Record<string, unknown>;
  if (!(Object.hasOwn(doc, 'openapi') || doc.swagger === '2.0')) throw new Error('不是 OpenAPI/Swagger 文档');
  const hash = createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 12);
  const source = join(p, 'input', `openapi-${hash}.json`);
  if (resolve(source) !== resolve(f)) {
    mkdirSync(dirname(source), { recursive: true });
    copyFileSync(f, source);
  }
  const inv: OpenApiInventoryEntry[] = [];
  const paths = isObj(doc.paths) ? doc.paths : {};
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = isObj(rawItem) ? rawItem : {};
    for (const [method, op] of Object.entries(item)) {
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) continue;
      inv.push({
        method: method.toUpperCase(),
        path,
        api_source: 'openapi',
        source_ref: `${relative(p, source).replaceAll('\\', '/')}#/paths/${path.replaceAll('~', '~0').replaceAll('/', '~1')}/${method}`,
        operation: op,
        path_parameters: item.parameters ?? [],
        document_security: doc.security ?? [],
        servers: doc.servers ?? [],
        unresolved_refs_possible: true,
      });
    }
  }
  write(join(p, 'analysis/api-inventory.json'), inv);
  return inv;
}

export function searchKnowledgeFiles(projectDir: string | URL, query: unknown): string[] {
  const p = String(projectDir);
  const kbRoot = join(p, 'knowledge');
  const matches: string[] = [];
  const fold = String(query).toLowerCase();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && ['.md', '.json', '.csv', '.txt'].some((ext) => entry.name.toLowerCase().endsWith(ext))) {
        const lines = readFileSync(full, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(fold)) {
            matches.push(`${relative(p, full).replaceAll('\\', '/')}:${idx + 1}: ${line}`);
          }
        });
      }
    }
  };
  visit(kbRoot);
  return matches;
}
