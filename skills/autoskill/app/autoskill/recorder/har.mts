// Normalize captured traffic into candidate API requests; immutable source evidence is archived separately.
import * as ir from '../replay/ir.mts';
import * as traffic from './traffic.mts';

export const SENSITIVE = /(authorization|cookie|token|secret|password|passwd|api[-_]?key|credential|session|csrf|signature)/i;
export const ID_KEY = /(id|token|key|code|uuid|no|sn)$/i;
export const STRICT_ID = /(^|_)id$|[a-z]Id$|(^|_)ID$/;
export const ENUM_KEY = /^(code|status|state|type|role|result|success|ok|errno|error|priority|level)$/i;
export const MAX_DEPTH = 4;
export const SCHEMA_DEPTH = 2;
export const WIDE = 12;
export const SAMPLE = 50;

export interface SchemaNode {
  type?: string;
  items?: SchemaNode;
  required?: string[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: SchemaNode;
  minProperties?: number;
}

export interface NormalizedEntry {
  method: string;
  path: string;
  params: Record<string, string | string[]>;
  headers: Record<string, string>;
  json: unknown;
  form: Record<string, string | string[]> | null;
  body_note: string;
  status: number;
  mime: string;
  response: unknown;
  text: string;
  cookies: Record<string, string>;
  business: boolean;
  resource: boolean;
}

interface RawHeader {
  name?: string;
  value?: string;
}

interface RawHarResponse {
  status?: number;
  cookies?: Array<{ name?: string; value?: string }>;
  headers?: RawHeader[];
  content?: { mimeType?: string; text?: string };
}

interface RawHarEntry {
  request?: {
    method?: string;
    url?: string;
    headers?: RawHeader[] | Record<string, string>;
    postData?: { text?: string; mimeType?: string };
  };
  response?: RawHarResponse;
  _has_post_data?: boolean;
  [key: string]: unknown;
}

interface RawHar {
  log?: { entries?: RawHarEntry[] };
}

type LeafValue = string | number | boolean;

function parameters(text: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  if (!text) return result;
  const parsed = new URLSearchParams(text.startsWith('?') ? text.slice(1) : text);
  for (const [key, value] of parsed.entries()) {
    const existing = result[key];
    if (existing === undefined) {
      result[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[key] = [existing, value];
    }
  }
  return result;
}

export function cookies(text: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text || typeof text !== 'string') return out;
  for (const part of text.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (!name || /[\s()<>@,;:\\"/[\]?={}]/.test(name)) continue;
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (['path', 'domain', 'expires', 'max-age', 'samesite', 'secure', 'httponly'].includes(name.toLowerCase())) {
      continue;
    }
    out[name] = value;
  }
  return out;
}

function responseCookies(response: RawHarResponse): Record<string, string> {
  const found: Record<string, string> = {};
  for (const item of response.cookies ?? []) {
    if (item.name !== undefined && item.value !== undefined) {
      found[item.name] = item.value;
    }
  }
  for (const header of response.headers ?? []) {
    if (String(header.name ?? '').toLowerCase() === 'set-cookie') {
      const firstPair = String(header.value ?? '').split(';', 1)[0];
      Object.assign(found, cookies(firstPair));
    }
  }
  return found;
}

export function entries(har: RawHar | null | undefined, baseOrigin: string): [NormalizedEntry[], string[]] {
  const found: NormalizedEntry[] = [];
  const notes: string[] = [];
  const skippedOrigins = new Set<string>();

  for (const entry of har?.log?.entries ?? []) {
    const request = entry.request ?? {};
    const response = entry.response;
    const url = request.url ?? '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const category = traffic.category(entry as unknown as traffic.TrafficEntry);
    if (!['http:', 'https:'].includes(parsed.protocol)
      || traffic.protocol(entry as unknown as traffic.TrafficEntry) === 'websocket'
      || category === 'cors_preflight'
      || !response?.status) {
      continue;
    }
    if (ir.origin_of(url) !== baseOrigin) {
      skippedOrigins.add(ir.origin_of(url));
      continue;
    }
    const content = response.content ?? {};
    const mime = (content.mimeType || '').split(';')[0]?.trim().toLowerCase() ?? '';
    let body: unknown = null;
    let form: Record<string, string | string[]> | null = null;
    const post = request.postData ?? {};
    let bodyNote = '';
    const requestHeaders = traffic.headers(request.headers);
    const postMime = (post.mimeType || requestHeaders['content-type'] || '').toLowerCase();
    const hasPost = Object.keys(post).length > 0
      || Boolean(entry._has_post_data)
      || postMime.includes('multipart/form-data')
      || !['', '0'].includes(requestHeaders['content-length'] ?? '0');

    if (hasPost) {
      if (postMime.includes('json') && Object.hasOwn(post, 'text') && typeof post.text === 'string') {
        try {
          body = JSON.parse(post.text);
        } catch {
          bodyNote = '请求体不是有效 JSON';
        }
      } else if (postMime.includes('x-www-form-urlencoded') && Object.hasOwn(post, 'text') && typeof post.text === 'string') {
        form = parameters(post.text);
      } else {
        bodyNote = '已保留实际可用请求正文；当前 HTTP 用例编译器尚不支持此正文格式或缺少完整正文，不生成空请求';
      }
    }

    let responseParsed: unknown = null;
    if (mime.includes('json') && content.text) {
      try {
        responseParsed = JSON.parse(content.text);
      } catch {
        responseParsed = null;
      }
    }

    found.push({
      method: request.method ?? 'GET',
      path: parsed.pathname || '/',
      params: parameters(parsed.search),
      headers: requestHeaders,
      json: body,
      form,
      body_note: bodyNote,
      status: response.status,
      mime,
      response: responseParsed,
      text: content.text || '',
      cookies: responseCookies(response),
      business: category === 'business',
      resource: category !== 'business' && category !== 'authentication',
    });
  }

  if (skippedOrigins.size) {
    notes.push(`未生成用例的其他站点请求：${[...skippedOrigins].sort().join('、')}`);
  }
  return [found, notes];
}

export function mergeSchemas(schemas: readonly SchemaNode[]): SchemaNode {
  const types = new Set(schemas.map((s) => s.type));
  if (types.size !== 1 || types.has(undefined)) return {};
  const kind = types.values().next().value;
  if (kind === 'array') {
    const items = mergeSchemas(schemas.map((s) => s.items).filter((x): x is SchemaNode => x !== undefined));
    return { type: 'array', ...(Object.keys(items).length ? { items } : {}) };
  }
  if (kind !== 'object') return { type: kind };

  const merged: SchemaNode = { type: 'object' };
  const reqSets = schemas.map((s) => new Set(s.required ?? []));
  const firstSet = reqSets[0];
  const required = firstSet ? [...firstSet].filter((k) => reqSets.every((set) => set.has(k))).sort() : [];
  if (required.length) merged.required = required;

  const properties: Record<string, SchemaNode> = {};
  for (const key of required) {
    const parts = schemas
      .map((s) => (s.properties && Object.hasOwn(s.properties, key) ? s.properties[key] : undefined))
      .filter((x): x is SchemaNode => x !== undefined);
    const common = parts.length === schemas.length ? mergeSchemas(parts) : {};
    if (Object.keys(common).length) properties[key] = common;
  }
  if (Object.keys(properties).length) merged.properties = properties;

  const addProps = schemas
    .map((s) => s.additionalProperties)
    .filter((x): x is SchemaNode => Boolean(x) && typeof x === 'object');
  if (addProps.length && addProps.length === schemas.length) {
    const common = mergeSchemas(addProps);
    if (Object.keys(common).length) merged.additionalProperties = common;
  }
  if (schemas.every((s) => Object.hasOwn(s, 'minProperties'))) {
    merged.minProperties = 1;
  }
  return merged;
}

export function inferSchema(value: unknown, depth = 0): SchemaNode {
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'number') return { type: 'number' };
  if (typeof value === 'string') return { type: 'string' };
  if (value === null || value === undefined) return {};
  if (Array.isArray(value)) {
    const schema: SchemaNode = { type: 'array' };
    if (value.length && depth < SCHEMA_DEPTH) {
      const items = mergeSchemas(value.slice(0, SAMPLE).map((item) => inferSchema(item, depth + 1)));
      if (Object.keys(items).length) schema.items = items;
    }
    return schema;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  const vals = Object.values(obj);
  if (keys.length > WIDE && vals.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
    const schema: SchemaNode = { type: 'object', minProperties: 1 };
    if (depth < SCHEMA_DEPTH) {
      const common = mergeSchemas(vals.slice(0, SAMPLE).map((v) => inferSchema(v, depth + 1)));
      if (Object.keys(common).length) schema.additionalProperties = common;
    }
    return schema;
  }
  const schema: SchemaNode = { type: 'object', required: [...keys].sort() };
  if (depth < SCHEMA_DEPTH) {
    const properties: Record<string, SchemaNode> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined || SENSITIVE.test(String(k))) continue;
      const sub = inferSchema(v, depth + 1);
      if (Object.keys(sub).length) properties[k] = sub;
    }
    if (Object.keys(properties).length) schema.properties = properties;
  }
  return schema;
}

export function* leaves(value: unknown, ptr = '', depth = 0): Generator<[string, string, LeafValue], void, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value) && depth < MAX_DEPTH) {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const escaped = String(key).replaceAll('~', '~0').replaceAll('/', '~1');
      yield* leaves(item, `${ptr}/${escaped}`, depth + 1);
    }
  } else if (Array.isArray(value) && depth < MAX_DEPTH) {
    if (value.length) {
      yield* leaves(value[0], `${ptr}/0`, depth + 1);
    }
  } else if ((typeof value === 'string' || typeof value === 'boolean' || Number.isInteger(value)) && value !== null) {
    const lastSlash = ptr.lastIndexOf('/');
    const key = lastSlash === -1 ? ptr : ptr.slice(lastSlash + 1);
    yield [ptr, key, value as LeafValue];
  }
}

export function stableFields(response: unknown, sent: unknown): Record<string, LeafValue> {
  const echoed = new Set<LeafValue>();
  if (sent !== null && sent !== undefined) {
    for (const [, , v] of leaves(sent)) {
      echoed.add(v);
    }
  }
  const chosen: Record<string, LeafValue> = {};
  for (const [ptr, key, value] of leaves(response)) {
    if (ptr.includes('/0') || SENSITIVE.test(key) || (typeof value === 'string' && value.length > 80)) {
      continue;
    }
    const isEcho = typeof value === 'string' && echoed.has(value) && value.length >= 2;
    const isEnum = ENUM_KEY.test(key)
      && (typeof value === 'boolean' || typeof value === 'string' || ['code', 'errno', 'status'].includes(key.toLowerCase()));
    if (isEcho || isEnum) {
      chosen[ptr] = value;
    }
    if (Object.keys(chosen).length >= 6) break;
  }
  return chosen;
}

export function correlatable(response: unknown): Array<[string, string, string | number]> {
  const found: Array<[string, string, string | number]> = [];
  for (const [ptr, key, value] of leaves(response)) {
    if (typeof value === 'boolean') continue;
    if (
      typeof value === 'string'
      && (value.length >= 16
        || (ID_KEY.test(key) && value.length >= 4)
        || (STRICT_ID.test(key) && /^[0-9]+$/.test(value) && Number.parseInt(value, 10) >= 1))
    ) {
      found.push([ptr, key, value]);
    } else if (
      typeof value === 'number'
      && Number.isInteger(value)
      && ((ID_KEY.test(key) && value >= 1000) || (STRICT_ID.test(key) && value >= 1))
    ) {
      found.push([ptr, key, value]);
    }
  }
  return found;
}

export function dropTypeahead<T extends { method: string; path: string; params: Record<string, unknown> }>(found: readonly T[]): T[] {
  const seen = new Map<string, Array<Record<string, unknown>>>();
  for (const item of found) {
    if (item.method === 'GET') {
      let list = seen.get(item.path);
      if (!list) {
        list = [];
        seen.set(item.path, list);
      }
      const serialized = JSON.stringify(item.params);
      if (!list.some((existing) => JSON.stringify(existing) === serialized)) {
        list.push(item.params);
      }
    }
  }
  const noisy = new Map<string, string>();
  for (const [path, variants] of seen.entries()) {
    if (variants.length >= 3) noisy.set(path, JSON.stringify(variants.at(-1)));
  }
  return found.filter((item) => item.method !== 'GET' || !noisy.has(item.path) || JSON.stringify(item.params) === noisy.get(item.path));
}

