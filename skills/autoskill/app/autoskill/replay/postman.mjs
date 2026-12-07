// Export API cases as a Postman Collection v2.1 plus an Environment.
import { randomUUID } from 'node:crypto';

export const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const ENV_REF = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;

const AT = "const __at = (o, p) => p === '' ? o : p.slice(1).split('/').reduce((v, k) => v == null ? undefined : v[k.replace(/~1/g, '/').replace(/~0/g, '~')], o);";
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

function js(value) {
  return JSON.stringify(value);
}

function convert(value, secretsSeen) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(ENV_REF)) {
      secretsSeen.add(match[1]);
    }
    return value.replace(ENV_REF, '{{$1}}');
  }
  if (Array.isArray(value)) return value.map((item) => convert(item, secretsSeen));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = convert(v, secretsSeen);
    }
    return out;
  }
  return value;
}

export function testScript(caseObj) {
  const rules = caseObj.assertions;
  const extract = caseObj.extensions?.extract ?? {};
  const lines = [
    FILL,
    `const __expected = __fill(${js(rules.json_equals ?? {})});`,
    `pm.test("状态码为 ${rules.status}", () => pm.response.to.have.status(${rules.status}));`,
  ];
  for (const [name, wanted] of Object.entries(rules.header_contains ?? {})) {
    lines.push(
      `pm.test(${js(`响应头 ${name} 包含 ${String(wanted)}`)}, () => pm.expect((pm.response.headers.get(${js(name)}) || '').toLowerCase()).to.include(${js(String(wanted).toLowerCase())}));`,
    );
  }
  for (const wanted of rules.body_contains ?? []) {
    lines.push(
      `pm.test(${js(`响应内容包含 ${wanted.slice(0, 40)}`)}, () => pm.expect(pm.response.text()).to.include(${js(wanted)}));`,
    );
  }
  if (Object.hasOwn(rules, 'max_ms')) {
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
      lines.push(`pm.test("响应结构", () => pm.response.to.have.jsonSchema(${js(rules.schema)}));`);
    }
    for (const [name, ptr] of Object.entries(extract)) {
      lines.push(
        `pm.test(${js(`提取变量 ${name}`)}, () => { const v = __at(__body, ${js(ptr)}); pm.expect(v).to.not.equal(undefined); pm.collectionVariables.set(${js(name)}, v); pm.collectionVariables.set(${js(`__autoskill_json_${name}`)}, JSON.stringify(v)); });`,
      );
    }
  }
  return lines;
}

function encodeQueryPart(text) {
  return encodeURIComponent(text)
    .replaceAll('%7B', '{')
    .replaceAll('%7D', '}');
}

function fields(values, secretsSeen) {
  const converted = convert(values, secretsSeen);
  const out = [];
  for (const [key, value] of Object.entries(converted ?? {})) {
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      out.push({
        key,
        value: item === null || item === undefined ? '' : typeof item === 'string' ? item : js(item),
      });
    }
  }
  return out;
}

function buildItem(rawCase, secretsSeen) {
  const c = convert(rawCase, secretsSeen);
  const path = convert(c.path, secretsSeen);
  const query = fields(c.params ?? {}, secretsSeen);
  const encoded = query.map((q) => `${encodeQueryPart(q.key)}=${encodeQueryPart(q.value)}`).join('&');
  const raw = `{{base_url}}${path}${query.length ? `?${encoded}` : ''}`;
  const request = {
    method: c.method,
    header: Object.entries(convert(c.headers ?? {}, secretsSeen)).map(([k, v]) => ({ key: k, value: v })),
    url: {
      raw,
      host: ['{{base_url}}'],
      path: path.split('/').filter(Boolean),
      query,
    },
    description: c.expected ?? '',
  };
  if (Object.hasOwn(c, 'json') && c.json !== null && c.json !== undefined) {
    if (!request.header.some((h) => h.key.toLowerCase() === 'content-type')) {
      request.header.push({ key: 'Content-Type', value: 'application/json' });
    }
    const body = JSON.stringify(convert(c.json, secretsSeen), null, 2);
    request.body = { mode: 'raw', raw: body, options: { raw: { language: 'json' } } };
  } else if (Object.hasOwn(c, 'form') && c.form !== null && c.form !== undefined) {
    request.body = { mode: 'urlencoded', urlencoded: fields(c.form, secretsSeen) };
  }

  const prepare = [FILL, `__fill(${js(c.assertions.json_equals ?? {})});`];
  if (Object.hasOwn(c, 'json') && c.json !== null && c.json !== undefined) {
    prepare.push(`pm.request.body.update(JSON.stringify(__fill(${js(c.json)})));`);
  }
  const events = [
    { listen: 'prerequest', script: { type: 'text/javascript', exec: prepare } },
    { listen: 'test', script: { type: 'text/javascript', exec: testScript(c) } },
  ];
  return {
    id: randomUUID(),
    name: `${c.id} ${c.title}`,
    request,
    event: events,
  };
}

export function exportPostman(name, cases, baseUrl) {
  const secretsSeen = new Set();
  const items = cases.filter((c) => c.kind === 'api').map((c) => buildItem(c, secretsSeen));
  const extractedSet = new Set();
  for (const c of cases) {
    for (const k of Object.keys(c.extensions?.extract ?? {})) {
      extractedSet.add(k);
    }
  }
  const extracted = [...extractedSet].sort();
  const collection = {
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
  if (items.length) {
    const initialization = [
      `if (pm.info.requestId === ${js(items[0].id)} || !pm.collectionVariables.get('RAND')) {`,
      "  pm.collectionVariables.set('RAND', pm.variables.replaceIn('{{$guid}}').replace(/-/g, '').slice(0, 12));",
      ...extracted.map((key) => `  pm.collectionVariables.unset(${js(`__autoskill_json_${key}`)});`),
      ...extracted.map((key) => `  pm.collectionVariables.unset(${js(key)});`),
      '}',
    ];
    collection.event = [{ listen: 'prerequest', script: { type: 'text/javascript', exec: initialization } }];
  }
  const values = [
    { key: 'base_url', value: baseUrl.replace(/\/+$/, ''), type: 'default', enabled: true },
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

export const test_script = testScript;
export { exportPostman as export };
