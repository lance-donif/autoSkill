// Export API cases as a Postman Collection v2.1 plus an Environment.
import { textOrEmpty } from '../core/text.mts';
import { randomUUID } from 'node:crypto';
import { SENSITIVE } from './api.mts';
import { variable_references } from './ir.mts';

export const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const ENV_REF = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;

const AT = `const __at = (value, pointer) => {
  if (!pointer) return value;
  for (const encoded of pointer.slice(1).split('/')) {
    const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length) return undefined;
    } else if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
};`;
const FILL = `const __value = (name) => {
  const value = pm.variables.get(name);
  if (value === undefined) throw new Error("缺少变量：" + name);
  const typed = pm.collectionVariables.get("__autoskill_json_" + name);
  if (typed !== undefined && typed !== null) {
    const original = JSON.parse(typed);
    const serialized = (item) => item !== null && typeof item === "object" ? JSON.stringify(item) : String(item);
    if (serialized(original) === serialized(value)) return original;
  }
  return value;
};
const __fill = (value) => {
  if (typeof value === "string") {
    const whole = value.match(/^\\{\\{([A-Za-z_][A-Za-z0-9_]*)\\}\\}$/);
    if (whole) return __value(whole[1]);
    return value.replace(/\\{\\{([A-Za-z_][A-Za-z0-9_]*)\\}\\}/g, (_, name) => String(__value(name)));
  }
  if (Array.isArray(value)) return value.map(__fill);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, __fill(item)]));
  }
  return value;
};`;

interface ApiAssertions {
  status?: number;
  header_contains?: Record<string, unknown>;
  body_contains?: string[];
  body_not_contains?: string[] | string;
  max_ms?: number;
  json_equals?: Record<string, unknown>;
  schema?: unknown;
  [key: string]: unknown;
}

interface ApiCase {
  id: string;
  title?: string;
  kind?: string;
  method?: string;
  path?: string;
  headers?: Record<string, unknown>;
  params?: Record<string, unknown>;
  json?: unknown;
  form?: Record<string, unknown> | null;
  expected?: string;
  assertions: ApiAssertions;
  extensions?: {
    extract?: Record<string, string>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface PostmanRequestBody {
  mode: string;
  raw?: string;
  options?: { raw: { language: string } };
  urlencoded?: Array<{ key: string; value: string }>;
}

interface PostmanRequest {
  method: string;
  header: Array<{ key: string; value: unknown }>;
  url: {
    raw: string;
    host: string[];
    path: string[];
    query: Array<{ key: string; value: string }>;
  };
  description: string;
  body?: PostmanRequestBody;
}

interface PostmanEvent {
  listen: string;
  script: { type: string; exec: string[] };
}

interface PostmanItem {
  id: string;
  name: string;
  request: PostmanRequest;
  protocolProfileBehavior: { followRedirects: boolean };
  event: PostmanEvent[];
}

interface PostmanCollection {
  info: {
    _postman_id: string;
    name: string;
    schema: string;
    description: string;
  };
  item: PostmanItem[];
  variable: Array<{ key: string; value: string }>;
  event?: PostmanEvent[];
}

function js(value: unknown): string {
  return JSON.stringify(value);
}

function convert(value: unknown, secretsSeen: Set<string>): unknown {
  if (typeof value === 'string') {
    for (const match of value.matchAll(ENV_REF)) {
      if (match[1]) secretsSeen.add(match[1]);
    }
    return value.replace(ENV_REF, '{{$1}}');
  }
  if (Array.isArray(value)) return value.map((item) => convert(item, secretsSeen));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = convert(v, secretsSeen);
    }
    return out;
  }
  return value;
}

// Newman validates with the older tuple vocabulary: items:[...] for positions,
// additionalItems for the tail. Only lower a tuple when every schema node is portable.
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependencies', 'dependentSchemas']);
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SCHEMA_CHILDREN = new Set(['items', 'additionalItems', 'additionalProperties', 'propertyNames', 'contains',
  'not', 'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties']);
const TUPLE_PORTABLE = new Set([
  'prefixItems', 'items', 'type', 'enum', 'const', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'properties', 'additionalProperties', 'propertyNames', 'required', 'minProperties', 'maxProperties',
  'minItems', 'maxItems', 'uniqueItems', 'contains', 'minLength', 'maxLength', 'multipleOf',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', '$schema', '$comment', 'title', 'description', 'default',
  'examples', 'deprecated', 'readOnly', 'writeOnly',
]);

function postmanSchema(schema: unknown, caseId: string): unknown {
  let hasTuple = false;
  let unsupported = '';
  const childPath = (path: string, key: string | number): string => path + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');
  function visit(node: unknown, path: string): unknown {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
    const out: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, value]): [string, unknown] => {
      const where = childPath(path, key);
      if (!TUPLE_PORTABLE.has(key)) unsupported ||= where;
      if (key === '$schema') {
        if (typeof value !== 'string' || !['https://json-schema.org/draft/2020-12/schema', 'https://json-schema.org/draft/2020-12/schema#'].includes(value)) unsupported ||= where;
        return [key, 'http://json-schema.org/draft-07/schema#'];
      }
      // Walk schema positions only. Property names, examples and const/enum values are data.
      if (SCHEMA_MAPS.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, sub]): [string, unknown] => [name, visit(sub, childPath(where, name))]))];
      }
      if (SCHEMA_LISTS.has(key) && Array.isArray(value)) return [key, value.map((sub, i) => visit(sub, childPath(where, i)))];
      return [key, SCHEMA_CHILDREN.has(key) ? visit(value, where) : value];
    }));
    if (Object.hasOwn(out, 'prefixItems')) {
      hasTuple = true;
      if (Object.hasOwn(out, 'items')) out.additionalItems = out.items;
      out.items = out.prefixItems;
      Reflect.deleteProperty(out, 'prefixItems');
    }
    return out;
  }
  const converted = visit(schema, '#');
  if (!hasTuple) return schema;
  if (unsupported) throw new Error(`用例 ${caseId}：Postman 无法无损导出含 prefixItems 的响应 Schema（${unsupported}）；请使用原生回放。`);
  return converted;
}

export function testScript(caseObj: ApiCase): string[] {
  const rules = caseObj.assertions;
  const extract = caseObj.extensions?.extract ?? {};
  const lines = [
    FILL,
    `const __expected = __fill(${js(rules.json_equals ?? {})});`,
    `pm.test("状态码为 ${rules.status}", () => pm.response.to.have.status(${rules.status}));`,
  ];
  for (const [name, wanted] of Object.entries(rules.header_contains ?? {})) {
    lines.push(
      `pm.test(${js(`响应头 ${name} 包含 ${String(wanted)}`)}, () => pm.expect((pm.response.headers.get(${js(name)}) || '').toLowerCase()).to.include(String(__fill(${js(wanted)})).toLowerCase()));`,
    );
  }
  for (const wanted of rules.body_contains ?? []) {
    lines.push(
      `pm.test(${js(`响应内容包含 ${wanted.slice(0, 40)}`)}, () => pm.expect(pm.response.text()).to.include(String(__fill(${js(wanted)}))));`,
    );
  }
  const bodyNotContains = Array.isArray(rules.body_not_contains)
    ? rules.body_not_contains
    : (typeof rules.body_not_contains === 'string' && rules.body_not_contains ? [rules.body_not_contains] : []);
  for (const unwanted of bodyNotContains) {
    lines.push(
      `pm.test(${js(`响应内容不包含 ${unwanted.slice(0, 40)}`)}, () => pm.expect(pm.response.text()).to.not.include(String(__fill(${js(unwanted)}))));`,
    );
  }
  if (Object.hasOwn(rules, 'max_ms') && rules.max_ms != null) {
    lines.push(
      `pm.test("响应时间不超过 ${rules.max_ms} ms", () => pm.expect(pm.response.responseTime).to.be.at.most(${rules.max_ms}));`,
    );
  }
  if ((rules.json_equals && Object.keys(rules.json_equals).length)
    || Object.hasOwn(rules, 'schema')
    || Object.keys(extract).length) {
    lines.push(AT, 'let __body;', 'pm.test("响应是 JSON", () => { __body = pm.response.json(); });');
    for (const ptr of Object.keys(rules.json_equals ?? {})) {
      lines.push(
        `pm.test(${js(`字段 ${ptr || '/'}`)}, () => pm.expect(__at(__body, ${js(ptr)})).to.eql(__expected[${js(ptr)}]));`,
      );
    }
    if (Object.hasOwn(rules, 'schema')) {
      const schema = postmanSchema(rules.schema, caseObj.id);
      lines.push(`pm.test("响应结构", () => pm.response.to.have.jsonSchema(JSON.parse(${js(JSON.stringify(schema))})));`);
    }
    for (const [name, ptr] of Object.entries(extract)) {
      lines.push(
        `pm.test(${js(`提取变量 ${name}`)}, () => { const v = __at(__body, ${js(ptr)}); pm.expect(v).to.not.equal(undefined); pm.collectionVariables.set(${js(name)}, v); pm.collectionVariables.set(${js(`__autoskill_json_${name}`)}, JSON.stringify(v)); });`,
      );
    }
  }
  return lines;
}

function encodeQueryPart(text: string): string {
  return encodeURIComponent(text)
    .replaceAll('%7B', '{')
    .replaceAll('%7D', '}');
}

function fields(values: unknown, secretsSeen: Set<string>, { query = false } = {}): Array<{ key: string; value: string }> {
  const converted = convert(values, secretsSeen);
  const out: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries((converted ?? {}) as Record<string, unknown>)) {
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      out.push({
        key,
        value: item === null && query ? 'null' : item == null ? '' : typeof item === 'string' ? item : js(item),
      });
    }
  }
  return out;
}

function templateAssertions(assertions: ApiAssertions): ApiAssertions {
  const result = { ...assertions };
  Reflect.deleteProperty(result, 'schema');
  return result;
}

function buildItem(rawCase: ApiCase, secretsSeen: Set<string>): PostmanItem {
  // In native replay the JSON Schema is literal data, not a set of substitution templates.
  const c = convert({ ...rawCase, assertions: templateAssertions(rawCase.assertions) }, secretsSeen) as ApiCase;
  if (Object.hasOwn(rawCase.assertions, 'schema')) c.assertions.schema = rawCase.assertions.schema;
  const path = textOrEmpty(convert(c.path ?? '', secretsSeen));
  const queryFields = fields(c.params ?? {}, secretsSeen, { query: true });
  const query = queryFields.map(({ key, value }) => ({ key: encodeQueryPart(key), value: encodeQueryPart(value) }));
  const encoded = query.map((q) => `${q.key}=${q.value}`).join('&');
  const raw = `{{base_url}}${path}${query.length ? `?${encoded}` : ''}`;
  const request: PostmanRequest = {
    method: String(c.method ?? 'GET'),
    header: Object.entries((convert(c.headers ?? {}, secretsSeen) ?? {}) as Record<string, unknown>).map(([k, v]) => ({ key: k, value: v })),
    url: {
      raw,
      host: ['{{base_url}}'],
      path: path.replace(/^\//, '').split('/'),
      query,
    },
    description: c.expected ?? '',
  };
  if (Object.hasOwn(c, 'json') && c.json !== undefined) {
    if (!request.header.some((h) => h.key.toLowerCase() === 'content-type')) {
      request.header.push({ key: 'Content-Type', value: 'application/json' });
    }
    const body = JSON.stringify(convert(c.json, secretsSeen), null, 2);
    request.body = { mode: 'raw', raw: body, options: { raw: { language: 'json' } } };
  } else if (Object.hasOwn(c, 'form') && c.form !== null && c.form !== undefined) {
    request.body = { mode: 'urlencoded', urlencoded: fields(c.form, secretsSeen) };
  }

  const prepare = [FILL];
  if (variable_references(c).includes('uuid')) {
    prepare.push("if (![pm.environment, pm.collectionVariables, pm.iterationData, pm.globals].some(scope => scope.has('uuid'))) pm.variables.set('uuid', pm.variables.replaceIn('{{$guid}}'));");
  }
  if (variable_references(queryFields).length) {
    // Newman accepts pre-encoded query parts. Encode again from the original template after variable expansion.
    prepare.push('pm.request.url.query.clear();',
      `for (const field of ${js(queryFields)}) pm.request.url.query.add({ key: encodeURIComponent(field.key), value: encodeURIComponent(String(__fill(field.value))) });`);
  }
  prepare.push(`__fill(${js(c.assertions.json_equals ?? {})});`);
  if (Object.hasOwn(c, 'json') && c.json !== undefined) {
    prepare.push(`pm.request.body.update(JSON.stringify(__fill(${js(c.json)})));`);
  }
  const events: PostmanEvent[] = [
    { listen: 'prerequest', script: { type: 'text/javascript', exec: prepare } },
    { listen: 'test', script: { type: 'text/javascript', exec: testScript(c) } },
  ];
  return {
    id: randomUUID(),
    name: `${c.id} ${c.title ?? ''}`,
    request,
    protocolProfileBehavior: { followRedirects: false },
    event: events,
  };
}

function environmentInputs(
  cases: ApiCase[],
  variables: Record<string, unknown>,
  secretsSeen: Set<string>,
): Array<{ key: string; value: unknown; type: string; enabled: boolean }> {
  const needed = new Set<string>();
  function visit(value: unknown, sensitive = false): void {
    if (typeof value === 'string') {
      for (const name of variable_references(value)) {
        if (name === 'base_url' || !Object.hasOwn(variables, name)) continue;
        if (sensitive || SENSITIVE.test(name)) secretsSeen.add(name);
        else {
          needed.add(name);
        }
      }
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        visit(item, sensitive || SENSITIVE.test(key));
      }
    }
  }
  for (const c of cases.filter((item) => item.kind === 'api')) {
    for (const field of ['path', 'headers', 'params', 'json', 'form']) {
      visit(c[field]);
    }
    visit(templateAssertions(c.assertions));
  }
  return [...needed].filter((key) => !secretsSeen.has(key)).sort().map((key) => ({
    key, value: variables[key], type: 'default', enabled: true,
  }));
}

export function exportPostman(
  name: string,
  cases: ApiCase[],
  baseUrl: string,
  variables: Record<string, unknown> = {},
): [PostmanCollection, { id: string; name: string; values: Array<{ key: string; value: unknown; type: string; enabled: boolean }>; _postman_variable_scope: string }] {
  const secretsSeen = new Set<string>();
  const items = cases.filter((c) => c.kind === 'api').map((c) => buildItem(c, secretsSeen));
  const extractedSet = new Set<string>();
  for (const c of cases) {
    for (const k of Object.keys(c.extensions?.extract ?? {})) {
      extractedSet.add(k);
    }
  }
  const extracted = [...extractedSet].sort();
  const collection: PostmanCollection = {
    info: {
      _postman_id: randomUUID(),
      name,
      schema: SCHEMA,
      description: '由 autoSkill 根据录制的接口流量生成。按顺序运行：前面的请求会为后面的请求提供变量。\n'
        + '观测基线不是独立业务预期。差异：仅包含接口步骤；Cookie、登录续期、失败后续跑及 JSON Schema 方言由 Postman 运行时解释。',
    },
    item: items,
    variable: extracted.map((key) => ({ key, value: '' })),
  };
  const firstItem = items[0];
  if (firstItem) {
    const initialization = [
      `if (pm.info.requestId === ${js(firstItem.id)} || !pm.collectionVariables.get('RAND')) {`,
      "  pm.collectionVariables.set('RAND', pm.variables.replaceIn('{{$guid}}').replace(/-/g, '').slice(0, 12));",
      ...extracted.map((key) => `  pm.collectionVariables.unset(${js(`__autoskill_json_${key}`)});`),
      ...extracted.map((key) => `  pm.collectionVariables.unset(${js(key)}); pm.variables.unset(${js(key)});`),
      '}',
      // Native replay seeds from the environment once, then an extraction supersedes that value.
      ...extracted.map((key) => `if (pm.collectionVariables.has(${js(`__autoskill_json_${key}`)})) pm.variables.set(${js(key)}, pm.collectionVariables.get(${js(key)}));`),
    ];
    collection.event = [{ listen: 'prerequest', script: { type: 'text/javascript', exec: initialization } }];
  }
  const values = [
    { key: 'base_url', value: baseUrl.replace(/\/+$/, ''), type: 'default', enabled: true },
    ...environmentInputs(cases, variables, secretsSeen),
    ...[...secretsSeen].sort().map((key) => ({ key, value: '', type: 'secret', enabled: true })),
  ];
  const environment = {
    id: randomUUID(),
    name: `${name} 环境`,
    values,
    _postman_variable_scope: 'environment',
  };
  return [collection, environment];
}

export { exportPostman as export };
