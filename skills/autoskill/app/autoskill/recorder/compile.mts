// Compile a finished recording into one UI case and the API cases behind it.
import { textOrEmpty } from '../core/text.mts';
import * as builder from '../builder.mts';
import * as candidatePublication from '../candidate-publication.mts';
import { isPositiveLoginFlow } from '../case-key.mts';
import * as environments from '../environments.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as platformAccounts from '../platform-accounts.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as secrets from '../secrets.mts';
import * as harlib from './har.mts';
import * as traffic from './traffic.mts';

type JsonRecord = Record<string, unknown>;
type PoolHit = [number, string, string];

interface HarEntryLike extends JsonRecord {
  method: string;
  path: string;
  status: number;
  mime?: string;
  business?: boolean;
  headers: Record<string, string>;
  params?: Record<string, unknown>;
  json?: unknown;
  form?: Record<string, unknown> | null;
  response?: unknown;
  cookies?: Record<string, string>;
  body_note?: string;
}

interface RecordingStep extends JsonRecord {
  action?: string;
  url?: string;
  tabs?: { opened?: Array<{ url?: string }> };
  assertion?: unknown;
  expect?: unknown;
  recording_result?: { passed?: boolean; [key: string]: unknown };
}

interface SetupStage {
  case_id?: string;
  automation: { actions?: RecordingStep[] };
}

interface RecordingLike {
  session_id?: string;
  started_at?: string;
  start_url?: string;
  rand?: string;
  secrets?: string[];
  used_login?: boolean;
  as_login?: boolean;
  steps: RecordingStep[];
  setup_cases?: SetupStage[];
  prefix_actions?: unknown[];
  prefix_start_url?: string;
  nav_prefix?: {
    prefix_actions?: unknown[];
    entry_url?: string;
    route?: string;
    frame_selector?: string;
  };
  verification_screenshots?: unknown;
  plan_case_id?: string;
  planned_case?: string;
  planned_covers?: string[];
  login_landing_path?: string;
  workflow_binding?: Record<string, unknown>;
  operations?: unknown[];
  test_case_document?: unknown;
}

interface BrowserStateLike {
  origins?: Array<{
    localStorage?: Array<{ name: string; value: string }>;
  }>;
}

interface AuthConfig {
  ui_case?: string;
  api_case?: string;
  api_check_case?: string;
  state_variables?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ApiCaseLike extends JsonRecord {
  id: string;
  kind: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  params?: unknown;
  json?: unknown;
  form?: unknown;
  preconditions: string;
  revision: number;
  requirement_ids?: string[];
  module?: string;
  assertions: {
    status: number;
    json_equals?: Record<string, unknown>;
    schema?: JsonRecord;
    header_contains?: Record<string, string>;
    [key: string]: unknown;
  };
  extensions: {
    extract?: Record<string, string>;
    depends_on?: string[];
    execution?: JsonRecord;
    technical_capture_label?: string;
    oracle?: JsonRecord;
    verification?: string;
    recording_result?: JsonRecord;
    verification_screenshots?: unknown;
    design_binding?: JsonRecord;
    nav_prefix?: JsonRecord;
    login_landing_path?: string;
    covers?: string[];
    workflow?: JsonRecord;
    operation_ids?: unknown[];
    [key: string]: unknown;
  };
}

interface HarLike {
  log?: {
    entries?: JsonRecord[];
  };
}

export const DROP_HEADERS = /^(user-agent|accept.*|referer|origin|host|connection|content-length|cookie|pragma|cache-control|sec-.*|upgrade-insecure-requests|if-.*|priority|dnt|te)$/i;
export const SCHEME = /^(Bearer|Basic|Token)\s+(.+)$/i;
export const LOGIN_PATH = /(login|signin|sign-in|auth|token|session)/i;
export const NON_AUTH_COOKIE = /^(acw_tc|cdn_sec_tc|acw_sc__v\d+|__cf_bm|cf_clearance|_cfuvid|__cfruid|_ga(?:_.*)?|_gid|_gat.*|_fbp|_ym_.*|hm_lvt_.*|hm_lpvt_.*|aliyungf_tc|SERVERID|BIGipServer.*|AWSALB(?:CORS)?)$/i;
export const CHANGING = new Set(['fill', 'type', 'click', 'dblclick', 'press', 'check', 'uncheck', 'select']);
export const CONTAINERS = new Set(['data', 'result', 'response', 'items', 'records', 'rows', 'list', 'payload', 'body', 'attributes']);
export const PATH_ACTIONS = new Set(['create', 'update', 'delete', 'list', 'detail', 'search', 'new', 'get']);

const isRecord = (v: unknown): v is JsonRecord => v !== null && typeof v === 'object' && !Array.isArray(v);

export function splitSteps(steps: RecordingStep[]): [RecordingStep[], RecordingStep[]] {
  let cut = steps.length;
  while (cut > 0) {
    const prev = steps[cut - 1];
    if (!prev || !Object.hasOwn(prev, 'assertion')) break;
    cut -= 1;
  }
  return [steps.slice(0, cut), steps.slice(cut)];
}

export function uiRisk(actions: RecordingStep[]): 'write' | 'read' {
  return actions.some((step) => typeof step.action === 'string' && CHANGING.has(step.action)) ? 'write' : 'read';
}

function identifier(text: string): string {
  const name = text.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'value';
  return /^\d/.test(name) ? `v_${name}` : name;
}

export function varName(key: string, path: string, taken: Set<string>): string {
  let base = identifier(key);
  if (base.toLowerCase() === 'id') {
    const noun = path.split('/').reverse().find((s) => s && !s.startsWith('{{') && !/^\d/.test(s)) || 'item';
    base = `${identifier(noun).replace(/s+$/, '')}_id`;
  }
  let name = base;
  let n = 2;
  while (taken.has(name)) {
    name = `${base}_${n}`;
    n += 1;
  }
  return name;
}

function fieldName(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

function resource(value: string): string {
  const name = fieldName(value);
  if (name.endsWith('ies')) return `${name.slice(0, -3)}y`;
  if (name.endsWith('s') && !name.endsWith('ss') && !name.endsWith('us')) return name.slice(0, -1);
  return name;
}

function idResource(key: string): string {
  const parts = fieldName(key).split('_');
  const last = parts.at(-1) ?? '';
  return ['id', 'ids'].includes(last) ? resource(parts.slice(0, -1).join('_')) : '';
}

function pathResource(path: string, value = ''): string {
  const parts = path.split('/').filter(
    (part) => part && part !== value && !/^\d+$/.test(part) && !part.startsWith('{{') && !PATH_ACTIONS.has(fieldName(part)),
  );
  const last = parts.at(-1);
  return last ? resource(last) : '';
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const rec = value as JsonRecord;
    return Object.fromEntries(Object.keys(rec).sort().map((k) => [k, sortDeep(rec[k])]));
  }
  return value;
}

export class Compiler {
  pid: string;
  rec: RecordingLike;
  auth: AuthConfig;
  loginUiCase: string | null;
  state: BrowserStateLike;
  cases: ApiCaseLike[];
  pool: Map<string, PoolHit[]>;
  names: Map<string, string>;
  cookieSources: Map<string, string>;
  cookieLogins: Set<string>;
  notes: string[];
  uncompiled: JsonRecord[];
  stateVariables: Record<string, unknown>;
  configuredCredentials: Set<string>;
  secretNames: Map<string, string>;
  credentialSources: JsonRecord[];
  unresolved: Set<string>;
  nextNumber: number;
  rand: string;
  authProvider: string | null;

  constructor(projectId: string, rec: RecordingLike, browserState: BrowserStateLike | null | undefined, loginUiCase: string | null) {
    this.pid = projectId;
    this.rec = rec;
    this.auth = { ...(projects.auth(projectId) as AuthConfig) };
    this.loginUiCase = loginUiCase;
    this.state = browserState ?? {};
    this.cases = [];
    this.pool = new Map();
    this.names = new Map();
    this.cookieSources = new Map();
    this.cookieLogins = new Set();
    this.notes = [];
    this.uncompiled = [];
    this.stateVariables = { ...this.auth.state_variables };
    const wanted = new Set<string>([...secrets.names(), ...(rec.secrets ?? [])]);
    const unresolvedSet = candidatePublication.unresolvedCredentials();
    this.configuredCredentials = new Set([...wanted].filter((n) => !unresolvedSet.has(n)));
    this.secretNames = new Map();
    for (const n of [...wanted].sort()) {
      const val = secrets.getSecret(n);
      if (typeof val === 'string' && val) this.secretNames.set(val, n);
    }
    this.credentialSources = [];
    this.unresolved = new Set();
    this.nextNumber = Number.parseInt(candidatePublication.nextCaseId(projectId, 'api').slice('TC-API-'.length), 10);
    this.rand = rec.rand || '';
    this.authProvider = null;
  }

  template(value: unknown): unknown {
    return this.rand && typeof value === 'string' ? value.replaceAll(this.rand, ir.RAND) : value;
  }

  _sourceResource(hit: PoolHit, value: string): string {
    const [index, ptr, key] = hit;
    const named = idResource(key);
    if (named) return named;
    const parents = ptr.split('/').slice(1, -1)
      .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
      .filter((part) => !/^\d+$/.test(part) && !CONTAINERS.has(fieldName(part)));
    const last = parents.at(-1);
    const caseObj = this.cases[index];
    return last ? resource(last) : pathResource(caseObj?.path ?? '', value);
  }

  _variableSource(value: string, key: string | null, res: string): PoolHit | null {
    let hits = this.pool.get(value) ?? [];
    if (!hits.length) return null;
    const sensitiveKey = Boolean(key && harlib.SENSITIVE.test(key));
    const wanted = idResource(key || '') || (sensitiveKey ? '' : resource(res));
    let matching = hits.filter((hit) => wanted && this._sourceResource(hit, value) === wanted);
    if (wanted && !matching.length) {
      this.notes.push(`请求字段 ${key || res} 的资源与已捕获来源不匹配，已保留录制值`);
      return null;
    }
    hits = matching.length ? matching : hits;
    matching = key !== null && key !== undefined
      ? hits.filter((hit) => fieldName(hit[2]) === fieldName(key))
      : hits.filter((hit) => harlib.STRICT_ID.test(hit[2]));
    hits = matching.length ? matching : hits;
    const distinctSources = new Set(hits.map((hit) => this._sourceResource(hit, value)));
    if (hits.length === 1 || distinctSources.size === 1) return hits[0] ?? null;
    if (sensitiveKey) {
      const sensitive = hits.filter((hit) => harlib.SENSITIVE.test(hit[2]));
      if (sensitive.length) return sensitive[0] ?? null;
    }
    this.notes.push(`请求字段 ${key || res || '路径参数'} 的值对应多个资源，无法唯一关联，已保留录制值`);
    return null;
  }

  _extract(hit: PoolHit): [string, string] {
    const [index, ptr, key] = hit;
    const source = this.cases[index]!;
    const mapKey = `${index}\0${ptr}`;
    let name = this.names.get(mapKey);
    if (!name) {
      const taken = new Set([...this.names.values(), ...Object.keys(this.stateVariables)]);
      name = varName(key, source.path, taken);
      this.names.set(mapKey, name);
      if (!source.extensions.extract) source.extensions.extract = {};
      source.extensions.extract[name] = ptr;
    }
    return [name, source.id];
  }

  variable(value: string, key: string | null = null, res = ''): [string, string] | null {
    if (value.length < 4 && key !== null && !(harlib.STRICT_ID.test(key) || idResource(key))) {
      return null;
    }
    const hit = this._variableSource(value, key, res);
    return hit ? this._extract(hit) : null;
  }

  scrub(value: unknown, key: string, deps: Set<string>, res = ''): unknown {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const out: JsonRecord = {};
      for (const [k, v] of Object.entries(value as JsonRecord)) {
        const childRes = v !== null && typeof v === 'object' && !CONTAINERS.has(fieldName(k)) ? resource(k) : res;
        out[k] = this.scrub(v, k, deps, childRes);
      }
      return out;
    }
    if (Array.isArray(value)) return value.map((v) => this.scrub(v, key, deps, res));
    if (typeof value === 'boolean' || value === null || value === undefined || value === '') return value;
    if (typeof value === 'string') {
      const credName = this.secretNames.get(value);
      if (credName && this.configuredCredentials.has(credName)) {
        this.credentialSources.push({ source: 'configured_credential', name: credName });
        return `\${ENV:${credName}}`;
      }
    }
    const found = this.variable(String(value), key, res);
    if (found) {
      deps.add(found[1]);
      if (harlib.SENSITIVE.test(key)) {
        this.credentialSources.push({ source: 'api_extract', case_id: found[1], variable: found[0] });
      }
      return `{{${found[0]}}}`;
    }
    return this.template(value);
  }

  credential(token: string, _header: string, deps: Set<string>): string {
    const found = this.variable(token, 'token');
    if (found) {
      deps.add(found[1]);
      this.authProvider = found[1];
      this.credentialSources.push({ source: 'api_extract', case_id: found[1], variable: found[0] });
      return `{{${found[0]}}}`;
    }
    const known = this.secretNames.get(token);
    if (known && this.configuredCredentials.has(known)) {
      this.credentialSources.push({ source: 'configured_credential', name: known });
      return `\${ENV:${known}}`;
    }
    const login = (projects.cases(this.pid) as ApiCaseLike[]).find((c) => c.id === this.auth.api_case);
    const provided = login ? Object.keys(login.extensions?.extract ?? {}) : [];
    if (login && provided.length) {
      deps.add(login.id);
      const variableName = provided.find((n) => n.toLowerCase().includes('token')) ?? provided[0] ?? '';
      this.credentialSources.push({ source: 'api_extract', case_id: login.id, variable: variableName });
      return `{{${variableName}}}`;
    }
    for (const origin of this.state.origins ?? []) {
      for (const item of origin.localStorage ?? []) {
        if (item.value === token && this.loginUiCase) {
          const name = identifier(item.name);
          this.stateVariables[name] = { from: 'localStorage', name: item.name };
          deps.add(this.loginUiCase);
          this.credentialSources.push({ source: 'browser_state', case_id: this.loginUiCase, variable: name });
          return `{{${name}}}`;
        }
      }
    }
    return String(this.template(token));
  }

  signature(c: ApiCaseLike): string {
    let contentType: string | null = null;
    for (const [name, val] of Object.entries(c.headers ?? {})) {
      if (name.toLowerCase() === 'content-type') {
        contentType = val;
        break;
      }
    }
    if (contentType === null) {
      contentType = Object.hasOwn(c, 'json')
        ? 'application/json'
        : Object.hasOwn(c, 'form')
          ? 'application/x-www-form-urlencoded'
          : '';
    }
    const parts = [c.method, c.path, c.params ?? {}, c.json ?? null, c.form ?? null, String(contentType).toLowerCase().trim()];
    return JSON.stringify(sortDeep(parts));
  }

  _requestCookies(value: string, deps: Set<string>): string {
    const explicit: string[] = [];
    const parsed = harlib.cookies(value);
    if (value.trim() && !Object.keys(parsed).length) {
      return String(this.template(value));
    }
    const nonLogin = !this.rec.used_login && !this.rec.as_login;
    for (const [name, token] of Object.entries(parsed)) {
      if (nonLogin && NON_AUTH_COOKIE.test(name)) continue;
      const cookieKey = `${name}\0${token}`;
      const provider = this.cookieSources.get(cookieKey);
      if (provider) {
        deps.add(provider);
        continue;
      }
      let hits = this.pool.get(token) ?? [];
      const matching = hits.filter((hit) => fieldName(hit[2]) === fieldName(name));
      hits = matching.length ? matching : hits;
      let reference: string;
      const firstHit = hits[0];
      const cred = this.secretNames.get(token);
      if (hits.length === 1 && firstHit) {
        const [variableName, prov] = this._extract(firstHit);
        deps.add(prov);
        this.authProvider = prov;
        this.credentialSources.push({ source: 'api_extract', case_id: prov, variable: variableName });
        reference = `{{${variableName}}}`;
      } else if (cred && this.configuredCredentials.has(cred)) {
        this.credentialSources.push({ source: 'configured_credential', name: cred });
        reference = `\${ENV:${cred}}`;
      } else {
        reference = String(this.template(token));
      }
      explicit.push(`${name}=${reference}`);
    }
    return explicit.join('; ');
  }

  _businessHeaders(entry: HarEntryLike, deps: Set<string>): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(entry.headers ?? {})) {
      if (name.toLowerCase() === 'cookie') {
        const cks = this._requestCookies(value, deps);
        if (cks) headers.Cookie = cks;
        continue;
      }
      if (name.startsWith(':') || DROP_HEADERS.test(name)) continue;
      const shown = name.split('-').map((p) => (p ? (p[0]?.toUpperCase() ?? '') + p.slice(1).toLowerCase() : '')).join('-');
      if (name.toLowerCase() === 'authorization') {
        const schemeMatch = SCHEME.exec(value);
        headers[shown] = (schemeMatch ? `${schemeMatch[1] ?? ''} ` : '')
          + this.credential(schemeMatch ? (schemeMatch[2] ?? '') : value, shown, deps);
      } else {
        headers[shown] = String(this.scrub(value, name, deps));
      }
    }
    return headers;
  }

  static isLogin(entry: HarEntryLike): boolean {
    return entry.method === 'POST' && LOGIN_PATH.test(entry.path) && entry.status < 400;
  }

  rememberCookies(entry: HarEntryLike, provider: string): void {
    for (const [name, value] of Object.entries(entry.cookies ?? {})) {
      this.cookieSources.set(`${name}\0${value}`, provider);
    }
    if (Object.keys(entry.cookies ?? {}).length && Compiler.isLogin(entry)) {
      this.cookieLogins.add(provider);
    }
  }

  _loginDependencies(entry: HarEntryLike, deps: Set<string>): void {
    const rawCookies = harlib.cookies(entry.headers?.cookie ?? '');
    for (const [name, val] of Object.entries(rawCookies)) {
      const prov = this.cookieSources.get(`${name}\0${val}`);
      if (prov) deps.add(prov);
    }
    const nonLogin = !this.rec.used_login && !this.rec.as_login;
    const authCookies = Object.keys(rawCookies).some((name) => !(nonLogin && NON_AUTH_COOKIE.test(name)));
    const signedIn = Object.hasOwn(entry.headers ?? {}, 'authorization') || authCookies;
    const loginIds = new Set([this.auth.api_case, this.loginUiCase, this.authProvider].filter(Boolean));
    const hasLoginDep = [...deps].some((d) => loginIds.has(d) || this.cookieLogins.has(d));
    if (signedIn && !hasLoginDep && !this.rec.as_login) {
      const fallback = this.auth.api_case || this.loginUiCase;
      if (fallback) deps.add(fallback);
    }
  }

  _observedRules(entry: HarEntryLike): JsonRecord {
    const rules: JsonRecord = { status: entry.status };
    if (entry.mime === 'text/event-stream') {
      this.notes.push(
        `${entry.method} ${entry.path}：流式正文已保存为来源证据；此接口用例仅检查传输，请用 conversation build 配置多轮关联和独立答案预期`,
      );
    }
    if (entry.response !== null && entry.response !== undefined) {
      const fields = harlib.stableFields(entry.response, [entry.json, entry.params, entry.form]);
      if (Object.keys(fields).length) {
        rules.json_equals = Object.fromEntries(
          Object.entries(fields).map(([ptr, val]) => [ptr, this.template(val)]),
        );
      }
      const schema = harlib.inferSchema(entry.response) as { required?: unknown[]; minProperties?: number; type?: string };
      if (schema.required?.length || schema.minProperties || schema.type === 'array') {
        rules.schema = schema;
      }
    }
    if (Object.keys(rules).length === 1 && entry.status < 300 && entry.status !== 204 && entry.status !== 205 && entry.mime) {
      rules.header_contains = { 'content-type': entry.mime };
    }
    return rules;
  }

  addBusiness(entry: HarEntryLike, moduleName: string, existing: Map<string, ApiCaseLike> | Record<string, ApiCaseLike> | null = null): 'new' | 'reused' | null {
    if (entry.body_note) {
      this.notes.push(`${entry.method} ${entry.path}：${entry.body_note}，未生成接口用例`);
      this.uncompiled.push({ protocol: 'http', method: entry.method, path: entry.path, reason: entry.body_note });
      if (this.rec.as_login && this.loginUiCase && Compiler.isLogin(entry)) {
        this.rememberCookies(entry, this.loginUiCase);
      }
      return null;
    }
    this.credentialSources = [];
    this.unresolved = new Set();
    const deps = new Set<string>();
    const pathParts = entry.path.split('/');
    const segments = pathParts.map((segment, index) => {
      const prev = index > 0 ? (pathParts[index - 1] ?? '') : '';
      const found = segment ? this.variable(segment, null, prev) : null;
      if (found) {
        deps.add(found[1]);
        return `{{${found[0]}}}`;
      }
      return String(this.template(segment));
    });
    const headers = this._businessHeaders(entry, deps);
    const res = pathResource(segments.join('/'));
    const params = this.scrub(entry.params, '', deps, res);
    const body = entry.json !== null && entry.json !== undefined ? this.scrub(entry.json, '', deps, res) : null;
    const form = entry.form ? this.scrub(entry.form, '', deps, res) : null;
    this._loginDependencies(entry, deps);
    const rules = this._observedRules(entry);
    const verbMap: Record<string, string> = { GET: '查询', POST: '提交', PUT: '修改', PATCH: '修改', DELETE: '删除' };
    const verb = verbMap[entry.method] ?? entry.method;
    const technicalLabel = `${verb} ${segments.join('/')}${entry.status >= 400 ? `（返回 ${entry.status}）` : ''}`;
    const schema = rules.schema as { required?: unknown[] } | undefined;
    if (!Object.hasOwn(rules, 'json_equals') && !(schema?.required?.length)) {
      this.notes.push(`${entry.method} ${entry.path}：响应里没有适合自动断言的稳定字段，只校验了状态码和大致结构；需要更强的校验请人工补充`);
    }
    let caseObj = builder.api_case(
      `TC-API-${String(this.nextNumber).padStart(3, '0')}`,
      '【待确认：接口功能目标】',
      entry.method,
      segments.join('/'),
      rules,
      {
        module: moduleName,
        headers,
        params,
        json: body,
        form,
        depends_on: [...deps].sort(),
        traffic: 'business',
      } as unknown as Parameters<typeof builder.api_case>[5],
    ) as unknown as ApiCaseLike;
    caseObj.extensions.technical_capture_label = technicalLabel;
    caseObj.extensions.oracle = {
      source: 'observation',
      verification: 'unverified',
      note: '规则来自录制响应，只能作为回归基线；业务预期需与需求或独立数据核对',
    };
    const sig = this.signature(caseObj);
    const repeated = this.cases.find((c) => this.signature(c) === sig);
    if (repeated) {
      this.rememberCookies(entry, repeated.id);
      return null;
    }
    const match = existing instanceof Map
      ? existing.get(sig)
      : (existing && Object.hasOwn(existing, sig) ? existing[sig] : undefined);
    let outcome: 'new' | 'reused';
    if (match && match.assertions.status === entry.status) {
      caseObj = structuredClone(match);
      outcome = 'reused';
      if (deps.size) {
        caseObj.extensions.depends_on = [...new Set([...projects.dependsOn(caseObj), ...deps])].sort();
        if (caseObj.preconditions === '无' || caseObj.preconditions.startsWith('前置用例：')) {
          caseObj.preconditions = `前置用例：${caseObj.extensions.depends_on.join('、')}`;
        }
      }
    } else {
      this.nextNumber += 1;
      outcome = 'new';
    }
    if (!caseObj.extensions.execution) caseObj.extensions.execution = {};
    const execution = caseObj.extensions.execution;
    if (Object.hasOwn(headers, 'Cookie')) execution.merge_cookies = true;
    execution.credential_sources = [...this.credentialSources];
    const usedRefs = secrets.references(caseObj);
    const unresolvedList = [...this.unresolved].filter((n) => usedRefs.has(n)).sort();
    if (unresolvedList.length) execution.unresolved_recorded_credentials = unresolvedList;
    this.cases.push(caseObj);
    this.rememberCookies(entry, caseObj.id);
    for (const [ptr, key, value] of harlib.correlatable(entry.response)) {
      const valStr = String(value);
      let list = this.pool.get(valStr);
      if (!list) {
        list = [];
        this.pool.set(valStr, list);
      }
      list.push([this.cases.length - 1, ptr, key]);
    }
    return outcome;
  }

  markLogin(): void {
    for (let index = 0; index < this.cases.length; index += 1) {
      const c = this.cases[index]!;
      if (c.method === 'POST' && LOGIN_PATH.test(c.path) && c.assertions.status < 400) {
        const tokens: PoolHit[] = [];
        for (const hits of this.pool.values()) {
          for (const hit of hits) {
            if (hit[0] === index && harlib.SENSITIVE.test(hit[2])) tokens.push(hit);
          }
        }
        if (tokens.length || this.cookieLogins.has(c.id)) {
          if (tokens[0]) this._extract(tokens[0]);
          this.auth.api_case = c.id;
          const probe = this.cases.slice(index + 1).find(
            (cand) => cand.method === 'GET' && projects.dependsOn(cand).includes(c.id) && cand.assertions.status === 200,
          );
          if (probe) this.auth.api_check_case = probe.id;
          return;
        }
      }
    }
  }
}

function protocolObservations(entriesList: JsonRecord[]): JsonRecord[] {
  const observations: JsonRecord[] = [];
  for (const entry of entriesList) {
    if (traffic.protocol(entry) === 'websocket') {
      observations.push({
        protocol: 'websocket',
        reason: '握手和帧已保存为来源证据；当前编译器不把 WebSocket 转成 REST 用例',
      });
    } else if (traffic.category(entry) === 'unclassified_beacon') {
      observations.push({
        protocol: 'http',
        reason: '浏览器 beacon 尚未关联独立业务目标，仅保留来源观察，不自动生成业务接口用例',
      });
    }
  }
  return observations;
}

function candidateVersions(projectId: string, candidates: ApiCaseLike[]): void {
  const currentMap = new Map(
    (projects.cases(projectId, { activeOnly: false }) as ApiCaseLike[]).map((c) => [c.id, c]),
  );
  for (const c of candidates) {
    if (c.kind === 'api') {
      if (!c.extensions.execution) c.extensions.execution = {};
      c.extensions.execution.api_only = true;
    }
    const existing = currentMap.get(c.id);
    if (existing && JSON.stringify(sortDeep(c)) !== JSON.stringify(sortDeep(existing))) {
      c.revision = existing.revision + 1;
    }
  }
}

function cleanLeadingActions(startUrl: string, actions: RecordingStep[], { hasSetup }: { hasSetup: boolean }): [string, RecordingStep[]] {
  const cleaned = [...actions];
  const first = cleaned[0];
  if (first && first.action === 'tab_sync') {
    const opened = first.tabs?.opened ?? [];
    if (opened.length && opened.every((item) => item.url === '' || item.url === 'about:blank')) {
      cleaned.shift();
    }
  }
  let resolvedStart = startUrl;
  const nextFirst = cleaned[0];
  if (!hasSetup && nextFirst && nextFirst.action === 'goto' && nextFirst.url) {
    resolvedStart = cleaned.shift()?.url ?? resolvedStart;
  }
  return [resolvedStart, cleaned];
}

function sanitizePrefixStep(step: unknown): RecordingStep | null {
  if (!isRecord(step) || typeof step.action !== 'string' || Object.hasOwn(step, 'assertion')) return null;
  const { mode: _mode, recording_result: _rr, ...clean } = step;
  return structuredClone(clean) as RecordingStep;
}

function stepPrefixSignature(step: unknown): string {
  if (!isRecord(step)) return '';
  return JSON.stringify({
    action: step.action || '',
    url: step.url || '',
    locators: step.locators || null,
    context: step.context || null,
    frame_url: step.frame_url || '',
    value: step.value ?? null,
    key: step.key ?? null,
  });
}

export function applySharedPrefix(
  startUrl: string,
  actions: RecordingStep[],
  rec: RecordingLike | null | undefined,
  setup: SetupStage[] = [],
): [string, RecordingStep[], number] {
  const rawPrefix = Array.isArray(rec?.prefix_actions)
    ? rec.prefix_actions
    : (Array.isArray(rec?.nav_prefix?.prefix_actions) ? rec.nav_prefix.prefix_actions : []);
  const prefix = rawPrefix.map(sanitizePrefixStep).filter((s): s is RecordingStep => s !== null);
  if (!prefix.length || (Array.isArray(setup) && setup.length > 0)) {
    return [startUrl, actions, 0];
  }
  const alreadyPrepended = actions.length >= prefix.length
    && prefix.every((step, idx) => stepPrefixSignature(step) === stepPrefixSignature(actions[idx]));
  const merged = alreadyPrepended ? actions : [...prefix, ...actions];
  const prefixStart = String(rec?.prefix_start_url || rec?.nav_prefix?.entry_url || '').trim();
  const effectiveStart = prefixStart || startUrl;
  return [effectiveStart, merged, alreadyPrepended ? 0 : prefix.length];
}

function filterSupersededAssertionSteps(assertionSteps: RecordingStep[]): { effective: RecordingStep[]; superseded: number } {
  let lastPassIdx = -1;
  for (let i = 0; i < assertionSteps.length; i += 1) {
    const s = assertionSteps[i];
    if (!isRecord(s?.recording_result) || s.recording_result.passed !== false) {
      lastPassIdx = i;
    }
  }
  const effective: RecordingStep[] = [];
  let superseded = 0;
  for (let i = 0; i < assertionSteps.length; i += 1) {
    const s = assertionSteps[i];
    if (!s) continue;
    if (isRecord(s.recording_result) && s.recording_result.passed === false && i < lastPassIdx) {
      superseded += 1;
      continue;
    }
    effective.push(s);
  }
  return { effective, superseded };
}

export function buildReplayEvidenceDetail(
  cleanedActions: RecordingStep[],
  checks: RecordingStep[],
  { coldReplay = true } = {},
): JsonRecord & {
  actions_total: number;
  actions_verified: number;
  assertions_total: number;
  assertions_passed: number;
  cold_replay: boolean;
  evidence_complete: boolean;
} {
  const businessActions = cleanedActions.filter((s) => isRecord(s) && !Object.hasOwn(s, 'assertion'));
  const inlineExpects = businessActions.filter((s) => isRecord(s.expect));
  const inlineAssertions = cleanedActions.filter((s) => isRecord(s) && Object.hasOwn(s, 'assertion'));
  const { effective: allAssertionSteps } = filterSupersededAssertionSteps([...inlineAssertions, ...checks]);
  const passedExplicit = allAssertionSteps.filter(
    (s) => !isRecord(s.recording_result) || s.recording_result.passed !== false,
  ).length;
  const actions_total = businessActions.length;
  const actions_verified = actions_total;
  const assertions_total = allAssertionSteps.length + inlineExpects.length;
  const assertions_passed = passedExplicit + inlineExpects.length;
  const evidence_complete = assertions_total > 0
    && assertions_passed === assertions_total
    && actions_verified === actions_total;

  return {
    actions_total,
    actions_verified,
    assertions_total,
    assertions_passed,
    cold_replay: Boolean(coldReplay),
    evidence_complete,
  };
}

function recordingVerification(rec: RecordingLike, cleanedActions: RecordingStep[], checks: RecordingStep[]) {
  const inlineAssertions = cleanedActions.filter((s) => isRecord(s) && Object.hasOwn(s, 'assertion'));
  const survivingAssertionSteps = [...inlineAssertions, ...checks];
  const { effective: effectiveSteps, superseded } = filterSupersededAssertionSteps(survivingAssertionSteps);
  const observations = effectiveSteps
    .filter((s) => Object.hasOwn(s, 'recording_result'))
    .map((s) => s.recording_result);
  const hasAssertion = survivingAssertionSteps.length > 0
    || cleanedActions.some((s) => isRecord(s?.expect))
    || rec.steps.some((s) => Object.hasOwn(s, 'assertion') || isRecord(s?.expect));
  const verification = hasAssertion ? 'verified' : 'unverified';
  const detail = buildReplayEvidenceDetail(cleanedActions, checks, { coldReplay: true });
  const extensions: JsonRecord = { verification };
  if (observations.length || hasAssertion) {
    extensions.recording_result = {
      status: observations.some((row) => row?.passed === false) ? 'Fail' : 'Pass',
      assertions: observations,
      ...(superseded > 0 ? { superseded_failures: superseded } : {}),
      ...detail,
      detail,
    };
  }
  if (rec.verification_screenshots) {
    extensions.verification_screenshots = rec.verification_screenshots;
  }
  const boundCaseId = rec.plan_case_id || rec.planned_case || null;
  if (boundCaseId) {
    extensions.design_binding = {
      design_id: boundCaseId,
      verified: true,
    };
  }
  return { extensions, detail };
}

const TEMPLATE_VALUE_RE = /^(?:\{\{[A-Za-z_][A-Za-z0-9_:]*\}\}|\$\{ENV:[A-Za-z_][A-Za-z0-9_]*\})$/;

function normalizeStepUrls(steps: RecordingStep[], baseUrl: string, rebase: unknown): RecordingStep[] {
  return steps.map((step) => {
    const next: RecordingStep = { ...step };
    if ((next.action === 'goto' || next.action === 'tab_new') && typeof next.url === 'string') {
      next.url = ir.normalize_case_url(next.url, baseUrl, rebase);
    }
    if ((next.assertion === 'url' || next.assertion === 'url_contains') && typeof next.expected === 'string') {
      next.expected = ir.normalize_url_assertion(next.expected, baseUrl, rebase);
    }
    return next;
  });
}

function sanitizeEnvAccountId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '').slice(0, 48);
  return clean || 'acc-default';
}

function parameterizeCompiledLogin(
  projectId: string,
  projectCfg: JsonRecord,
  actions: RecordingStep[],
  {
    asLogin,
    usedLogin,
    title,
    startUrl,
    assertions,
  }: {
    asLogin: boolean;
    usedLogin: boolean;
    title: string;
    startUrl: string;
    assertions: RecordingStep[];
  },
): string[] {
  const isStandalonePositiveLogin = !asLogin && !usedLogin && isPositiveLoginFlow({
    kind: 'ui',
    title,
    start_url: startUrl,
    actions,
    assertions,
  });
  const shouldParameterize = asLogin || isStandalonePositiveLogin;
  const { fills, user, pass } = ir.locate_login_credential_steps(actions, { allowPositionalFallback: asLogin });
  if (!user && !pass) return [];
  const isLiteral = (val: string): boolean => Boolean(val) && !TEMPLATE_VALUE_RE.test(val);
  const userLiteral = user && isLiteral(user.value) ? user.value : '';
  const passLiteral = pass && isLiteral(pass.value) ? pass.value : '';
  if (!shouldParameterize) {
    return passLiteral && !usedLogin
      ? ['检测到非正向登录用例包含硬编码密码字段（已保留原值，避免破坏负例或业务表单）。']
      : [];
  }
  if (!asLogin && (!userLiteral || !passLiteral)) return [];
  if (!userLiteral && !passLiteral) return [];

  if (userLiteral && user) {
    for (const entry of fills) {
      const target = actions[entry.index];
      if (target && entry !== pass && entry.locText === user.locText && isLiteral(entry.value)) {
        target.value = '{{username}}';
      }
    }
  }
  if (passLiteral && pass) {
    for (const entry of fills) {
      const target = actions[entry.index];
      if (target && entry.locText === pass.locText && isLiteral(entry.value)) {
        target.value = '{{password}}';
      }
    }
  }

  const list = environments.environmentList(projectCfg).map((item) => structuredClone(item));
  const targetEnv = environments.environmentOf(projectCfg)
    ?? list[0]
    ?? {
      id: 'default',
      name: '默认环境',
      base_url: textOrEmpty(projectCfg.base_url),
      variables: {},
      is_default: true,
    };
  if (!list.some((item) => item.id === targetEnv.id)) list.push(targetEnv);
  const existingAccount = environments.accountOf(projectCfg, targetEnv, null, { includePassword: true });
  const hasUsableCreds = Boolean(existingAccount && (existingAccount.username || existingAccount.password));
  if (hasUsableCreds) {
    return ['登录步骤已参数化为 {{username}} / {{password}}，并保留当前环境已配置的账号凭据。'];
  }

  const accountId = sanitizeEnvAccountId(`acc-${projectId}-${targetEnv.id}`);
  platformAccounts.upsertAccount(accountId, {
    environment_key: targetEnv.id,
    environment_name: targetEnv.name,
    label: userLiteral || targetEnv.name || '默认账号',
    username: userLiteral,
    password: passLiteral,
  });
  const updatedEnvs = list.map((item) => {
    if (item.id !== targetEnv.id) return item;
    const ids = [...new Set([...(Array.isArray(item.account_ids) ? item.account_ids : []), accountId])];
    return {
      ...item,
      login_required: true,
      auth_mode: 'account_password',
      account_ids: ids,
      default_account_id: item.default_account_id || accountId,
    };
  });
  projects.updateProject(projectId, {
    environments: updatedEnvs,
    active_environment_id: targetEnv.id,
  });
  return ['已将登录账号密码提取至当前环境账号（步骤已参数化为 {{username}} / {{password}}），切换环境时只需修改对应环境账号即可回放。'];
}

export function build(
  projectId: string,
  rec: RecordingLike,
  har: HarLike | null | undefined,
  state: BrowserStateLike | null | undefined,
  title: string,
  moduleName = '',
  category = '',
): JsonRecord {
  const auth = projects.auth(projectId) as AuthConfig;
  const [actions, checks] = splitSteps(rec.steps);
  const setup = rec.setup_cases ?? [];
  const [baseStartUrl, baseCleanedActions] = cleanLeadingActions(rec.start_url ?? '', actions, { hasSetup: Boolean(setup.length) });
  const [rawStartUrl, cleanedActions, prependedPrefixCount] = applySharedPrefix(baseStartUrl, baseCleanedActions, rec, setup);
  const projectCfg = projects.config(projectId);
  const baseUrl = textOrEmpty(projectCfg.base_url);
  const rebase = ir.rebase_origins(projectCfg);
  const envOrigins = environments.environmentList(projectCfg).map((e) => e.base_url).filter(Boolean);
  const allRebase = [...new Set([...(rebase ?? []), ...envOrigins])];
  const startUrl = ir.normalize_case_url(rawStartUrl, baseUrl, allRebase);
  const normalizedActions = normalizeStepUrls(cleanedActions, baseUrl, allRebase);
  const normalizedChecks = normalizeStepUrls(checks, baseUrl, allRebase);
  const loginNotes = parameterizeCompiledLogin(projectId, projectCfg, normalizedActions, {
    asLogin: Boolean(rec.as_login),
    usedLogin: Boolean(rec.used_login),
    title,
    startUrl,
    assertions: normalizedChecks,
  });
  const uiId = candidatePublication.nextCaseId(projectId, 'ui');
  const loginUi = rec.as_login ? uiId : (rec.used_login ? (auth.ui_case ?? null) : null);
  const automation: JsonRecord = { start_url: startUrl, actions: normalizedActions, assertions: normalizedChecks };
  if (setup.length) automation.setup_cases = setup;
  const preparation = setup.flatMap((stage) => stage.automation.actions ?? []);
  const uiCase = builder.ui_case(uiId, title, automation, {
    module: moduleName || (rec.as_login ? '登录' : ''),
    category: category || (rec.as_login ? '登录' : ''),
    risk: uiRisk([...preparation, ...normalizedActions]),
    depends_on: loginUi && loginUi !== uiId ? [loginUi] : null,
    test_case_document: rec.test_case_document,
  } as unknown as Parameters<typeof builder.ui_case>[3]) as unknown as ApiCaseLike;
  if (moduleName) uiCase.module = moduleName;
  const { extensions: recExt, detail: evidenceDetail } = recordingVerification(rec, normalizedActions, normalizedChecks);
  Object.assign(uiCase.extensions, recExt);
  if (prependedPrefixCount > 0) {
    uiCase.extensions.nav_prefix = {
      ...(isRecord(rec.nav_prefix) ? { route: rec.nav_prefix.route || '', frame_selector: rec.nav_prefix.frame_selector || '' } : {}),
      prefix_length: prependedPrefixCount,
      self_contained: true,
    };
  }
  if (rec.as_login && rec.login_landing_path) uiCase.extensions.login_landing_path = rec.login_landing_path;
  if (Array.isArray(rec.planned_covers) && rec.planned_covers.length) {
    uiCase.extensions.covers = [...rec.planned_covers];
  }
  if (rec.workflow_binding) {
    uiCase.extensions.workflow = Object.fromEntries(
      Object.entries(rec.workflow_binding).filter(([k]) => k !== 'lease_token'),
    );
    uiCase.extensions.operation_ids = rec.operations ?? [];
  }

  const compiler = new Compiler(projectId, rec, state, loginUi);
  compiler.notes.push(...loginNotes);
  const base = projects.config(projectId).base_url;
  const [capturedRaw, notes] = harlib.entries(har, textOrEmpty(base));
  const captured = capturedRaw as unknown as HarEntryLike[];
  compiler.notes.push(...notes);
  const existing = new Map(
    (projects.cases(projectId) as ApiCaseLike[]).filter((c) => c.kind === 'api').map((c) => [compiler.signature(c), c]),
  );
  const business = harlib.dropTypeahead(
    captured.filter((e) => e.business) as unknown as Parameters<typeof harlib.dropTypeahead>[0],
  ) as unknown as HarEntryLike[];
  const counts = { new: 0, reused: 0 };
  const selectedSet = new Set(business);
  for (const entry of captured) {
    if (!selectedSet.has(entry)) {
      if (rec.as_login && Compiler.isLogin(entry)) compiler.rememberCookies(entry, uiId);
      continue;
    }
    if (rec.used_login && !rec.as_login && !Object.hasOwn(entry.headers, 'cookie')) {
      entry.headers.cookie = '';
    }
    const outcome = compiler.addBusiness(entry, moduleName || '接口', existing);
    if (outcome) counts[outcome] += 1;
  }
  compiler.uncompiled.push(...protocolObservations(har?.log?.entries ?? []));
  if (compiler.uncompiled.length) {
    compiler.notes.push('部分业务通信仅保存来源证据，尚未生成可执行接口用例；详见 api_uncompiled');
  }
  if (rec.as_login) {
    compiler.auth.ui_case = uiId;
    compiler.markLogin();
  }
  if (Object.keys(compiler.stateVariables).length) {
    compiler.auth.state_variables = compiler.stateVariables;
  }
  if (!rec.steps.some((step) => Object.hasOwn(step, 'assertion') || isRecord(step?.expect))) {
    compiler.notes.push('没有记录断言：这条 UI 用例只验证动作可以完成；建议用 autoskill check 补充期望');
  }
  const candidates = [uiCase];
  const candidateAuth: AuthConfig = { ...auth, ...(rec.as_login ? { ui_case: uiId } : {}) };
  if (compiler.cases.length) compiler.notes.push('已保留接口观察记录，未自动重发或入库。请先确认业务预期及副作用。');
  candidateVersions(projectId, candidates);
  const source: JsonRecord = {
    kind: 'recording',
    session_id: rec.session_id,
    started_at: rec.started_at,
    rand: rec.rand,
    steps_hash: executionInputs.contentHash(rec.steps),
  };
  if (setup.length) source.setup_hash = executionInputs.contentHash(setup);
  const [, scope] = traffic.selected(har?.log?.entries ?? []);
  return {
    candidate_id: candidatePublication.identity(projectId, source),
    candidates,
    candidate_auth: candidateAuth,
    observed_api: compiler.cases,
    candidate_source: source,
    published_ids: [],
    detail: evidenceDetail,
    ui_case: {
      id: uiId,
      title,
      steps: rec.steps.filter((s) => Object.hasOwn(s, 'action')).length + 1,
      assertions: evidenceDetail.assertions_total,
      ...(setup.length ? { setup_cases: setup.map((stage) => stage.case_id) } : {}),
      verification: uiCase.extensions.verification,
      recording_status: uiCase.extensions.recording_result?.status ?? 'Unverified',
      depends_on: projects.dependsOn(uiCase),
      ...evidenceDetail,
    },
    api_cases: [],
    api_traffic: compiler.cases.length ? 'business' : 'none',
    api_new: counts.new,
    api_reused: counts.reused,
    api_uncompiled: compiler.uncompiled,
    api_compile_scope: {
      ...scope,
      business_candidates: business.length,
      generated_api_cases: compiler.cases.length,
    },
    login: Object.fromEntries(['ui_case', 'api_case'].filter((k) => candidateAuth[k]).map((k) => [k, candidateAuth[k]])),
    secrets: [...secrets.references(candidates)].sort(),
    notes: [...new Set(compiler.notes)],
  };
}
