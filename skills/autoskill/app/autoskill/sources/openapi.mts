import { textOrEmpty } from '../core/text.mts';
import { readFileSync, statSync } from 'node:fs';

type UnknownRecord = Record<string, unknown>;

interface YamlToken {
  indent: number;
  text: string;
}

interface YamlParseResult {
  value: unknown;
  nextIdx: number;
}

export interface OpenApiConstraint {
  field: string;
  endpoint: string;
  location: string;
  type: string;
  required: boolean;
  source: 'openapi';
  min?: number;
  max?: number;
  minlength?: number;
  maxlength?: number;
  pattern?: string;
  enum?: unknown[];
}

export interface OpenApiEndpoint {
  endpoint_id: string;
  method: string;
  path: string;
  operation_id: string;
  summary: string;
  tags: string[];
  parameters: OpenApiConstraint[];
  constraints: OpenApiConstraint[];
  expected_status_codes: number[];
  error_status_codes: number[];
  source: 'openapi';
}

export interface OpenApiFeatureGroup {
  feature: string;
  endpoints: string[];
  source: 'openapi';
}

export interface ParsedOpenApiSpec {
  source: 'openapi';
  spec_version: string;
  title: string;
  version: string;
  base_path: string;
  endpoints: OpenApiEndpoint[];
  features: OpenApiFeatureGroup[];
  constraints: OpenApiConstraint[];
  count: number;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitFlowItems(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseYamlScalar(raw: string): unknown {
  const val = raw.trim();
  if (!val || val === 'null' || val === '~') return null;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return Number(val);
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim();
    return inner ? splitFlowItems(inner).map((item) => parseYamlScalar(item)) : [];
  }
  if (val.startsWith('{') && val.endsWith('}')) {
    const inner = val.slice(1, -1).trim();
    const obj: UnknownRecord = {};
    if (!inner) return obj;
    for (const pair of splitFlowItems(inner)) {
      const idx = pair.indexOf(':');
      if (idx === -1) continue;
      const key = pair.slice(0, idx).trim().replace(/^['"]|['"]$/g, '');
      obj[key] = parseYamlScalar(pair.slice(idx + 1));
    }
    return obj;
  }
  return val;
}

function tokenizeYaml(text: unknown): YamlToken[] {
  const tokens: YamlToken[] = [];
  for (const rawLine of textOrEmpty(text).split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    tokens.push({ indent, text: cleaned.trimStart() });
  }
  return tokens;
}

function splitKeyValue(text: string): { key: string; rest: string } | null {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) {
      const key = text.slice(0, i).trim().replace(/^['"]|['"]$/g, '');
      const rest = text.slice(i + 1).trim();
      return { key, rest };
    }
  }
  return null;
}

function parseYamlSequence(tokens: YamlToken[], startIdx: number, baseIndent: number): YamlParseResult {
  const list: unknown[] = [];
  let idx = startIdx;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token || token.indent !== baseIndent || !token.text.startsWith('-')) break;
    const afterDash = token.text.slice(1).trim();
    if (!afterDash) {
      const child = parseYamlBlock(tokens, idx + 1, baseIndent + 1);
      list.push(child.value);
      idx = child.nextIdx;
      continue;
    }
    const kv = splitKeyValue(afterDash);
    if (!kv) {
      list.push(parseYamlScalar(afterDash));
      idx += 1;
      continue;
    }
    const itemObj: UnknownRecord = {};
    idx += 1;
    const nextToken = tokens[idx];
    if (kv.rest) {
      itemObj[kv.key] = parseYamlScalar(kv.rest);
    } else if (nextToken && nextToken.indent > baseIndent) {
      const nested = parseYamlBlock(tokens, idx, nextToken.indent);
      itemObj[kv.key] = nested.value;
      idx = nested.nextIdx;
    } else {
      itemObj[kv.key] = null;
    }
    const extraToken = tokens[idx];
    if (extraToken && extraToken.indent > baseIndent && !extraToken.text.startsWith('-')) {
      const extra = parseYamlMapping(tokens, idx, extraToken.indent);
      if (isRecord(extra.value)) Object.assign(itemObj, extra.value);
      idx = extra.nextIdx;
    }
    list.push(itemObj);
  }
  return { value: list, nextIdx: idx };
}

function parseYamlMapping(tokens: YamlToken[], startIdx: number, baseIndent: number): YamlParseResult {
  const obj: UnknownRecord = {};
  let idx = startIdx;
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token || token.indent !== baseIndent || token.text.startsWith('-')) break;
    const kv = splitKeyValue(token.text);
    if (!kv) {
      idx += 1;
      continue;
    }
    idx += 1;
    const nextToken = tokens[idx];
    if (kv.rest) {
      obj[kv.key] = parseYamlScalar(kv.rest);
    } else if (nextToken && nextToken.indent > baseIndent) {
      const child = parseYamlBlock(tokens, idx, nextToken.indent);
      obj[kv.key] = child.value;
      idx = child.nextIdx;
    } else {
      obj[kv.key] = {};
    }
  }
  return { value: obj, nextIdx: idx };
}

function parseYamlBlock(tokens: YamlToken[], startIdx: number, minIndent: number): YamlParseResult {
  const token = tokens[startIdx];
  if (!token || token.indent < minIndent) {
    return { value: null, nextIdx: startIdx };
  }
  const baseIndent = token.indent;
  if (token.text.startsWith('-')) {
    return parseYamlSequence(tokens, startIdx, baseIndent);
  }
  return parseYamlMapping(tokens, startIdx, baseIndent);
}

export function parseSimpleYaml(yamlText: unknown): unknown {
  const tokens = tokenizeYaml(yamlText);
  if (tokens.length === 0) return {};
  return parseYamlBlock(tokens, 0, 0).value ?? {};
}

function resolveRef(root: UnknownRecord, ref: unknown, seen: Set<string> = new Set()): unknown {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || seen.has(ref)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  let node: unknown = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!isRecord(node)) return null;
    node = node[key];
  }
  if (isRecord(node) && typeof node.$ref === 'string') {
    return resolveRef(root, node.$ref, nextSeen);
  }
  return node ?? null;
}

function derefObject(root: UnknownRecord, obj: unknown): UnknownRecord | null {
  if (!isRecord(obj)) return null;
  if (typeof obj.$ref === 'string') {
    const resolved = resolveRef(root, obj.$ref);
    return isRecord(resolved) ? resolved : null;
  }
  return obj;
}

function toFiniteNum(value: unknown): number | undefined {
  if (
    value === undefined
    || value === null
    || typeof value === 'boolean'
    || (typeof value === 'string' && value.trim() === '')
  ) {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function buildConstraint(
  field: string,
  schema: UnknownRecord,
  meta: { endpoint: string; location: string; required?: boolean },
): OpenApiConstraint {
  const record: OpenApiConstraint = {
    field,
    endpoint: meta.endpoint,
    location: meta.location,
    type: typeof schema.type === 'string' ? schema.type : 'unknown',
    required: Boolean(meta.required),
    source: 'openapi',
  };
  if (schema.format === 'email' || schema.format === 'date' || schema.format === 'uri') {
    record.type = schema.format;
  }
  const min = toFiniteNum(schema.minimum);
  const max = toFiniteNum(schema.maximum);
  const minLen = toFiniteNum(schema.minLength);
  const maxLen = toFiniteNum(schema.maxLength);
  if (min !== undefined) record.min = min;
  if (max !== undefined) record.max = max;
  if (minLen !== undefined) record.minlength = minLen;
  if (maxLen !== undefined) record.maxlength = maxLen;
  if (schema.pattern !== undefined) record.pattern = String(schema.pattern);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) record.enum = schema.enum;
  return record;
}

function extractSchemaConstraints(
  root: UnknownRecord,
  schemaObj: unknown,
  meta: { endpoint: string; location: string; required?: boolean },
  prefix = '',
  depth = 0,
): OpenApiConstraint[] {
  if (depth > 6) return [];
  const schema = derefObject(root, schemaObj);
  if (!schema || !isRecord(schema.properties)) return [];
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out: OpenApiConstraint[] = [];
  for (const [key, rawProp] of Object.entries(schema.properties)) {
    const prop = derefObject(root, rawProp);
    if (!prop) continue;
    const fieldName = prefix ? `${prefix}.${key}` : key;
    if (prop.properties) {
      out.push(...extractSchemaConstraints(root, prop, meta, fieldName, depth + 1));
    } else {
      out.push(buildConstraint(fieldName, prop, { ...meta, required: requiredSet.has(key) }));
    }
  }
  return out;
}

function extractOperationParameters(
  root: UnknownRecord,
  rawParams: unknown[],
  endpointId: string,
): OpenApiConstraint[] {
  const constraints: OpenApiConstraint[] = [];
  for (const item of rawParams) {
    const param = derefObject(root, item);
    if (!param) continue;
    const location = typeof param.in === 'string' ? param.in : 'query';
    if (location === 'body' && param.schema) {
      constraints.push(...extractSchemaConstraints(root, param.schema, { endpoint: endpointId, location: 'body' }));
      continue;
    }
    const schema = derefObject(root, param.schema) ?? param;
    if (typeof param.name === 'string' && param.name) {
      constraints.push(buildConstraint(param.name, schema, {
        endpoint: endpointId,
        location,
        required: Boolean(param.required || location === 'path'),
      }));
    }
  }
  return constraints;
}

function extractRequestBodyConstraints(
  root: UnknownRecord,
  requestBody: unknown,
  endpointId: string,
): OpenApiConstraint[] {
  const body = derefObject(root, requestBody);
  if (!body || !isRecord(body.content)) return [];
  const jsonMedia = body.content['application/json'] ?? Object.values(body.content)[0];
  if (!isRecord(jsonMedia) || !jsonMedia.schema) return [];
  return extractSchemaConstraints(root, jsonMedia.schema, { endpoint: endpointId, location: 'body' });
}

function classifyStatusCodes(responses: unknown): { expected: number[]; errors: number[] } {
  const expected: number[] = [];
  const errors: number[] = [];
  if (!isRecord(responses)) return { expected, errors };
  for (const codeStr of Object.keys(responses)) {
    const code = Number(codeStr);
    if (!Number.isFinite(code)) continue;
    if (code >= 200 && code < 400) expected.push(code);
    else if (code >= 400) errors.push(code);
  }
  expected.sort((a, b) => a - b);
  errors.sort((a, b) => a - b);
  return { expected, errors };
}

function joinApiPath(basePath: unknown, routePath: string): string {
  const base = textOrEmpty(basePath).replace(/\/+$/, '');
  const route = String(routePath ?? '').startsWith('/') ? routePath : `/${routePath}`;
  if (!base || base === '/') return route;
  return `${base}${route}`;
}

function loadSpecObject(input: unknown): UnknownRecord {
  if (isRecord(input)) return input;
  let text = textOrEmpty(input).trim();
  if (!text) return {};
  try {
    if (statSync(text).isFile()) text = readFileSync(text, 'utf8').trim();
  } catch {
    // Treat input as inline spec text.
  }
  let parsed: unknown;
  if (text.startsWith('{')) {
    try {
      parsed = JSON.parse(text);
    } catch {
      return {};
    }
  } else {
    parsed = parseSimpleYaml(text);
  }
  return isRecord(parsed) ? parsed : {};
}

function groupFeatures(endpoints: OpenApiEndpoint[]): OpenApiFeatureGroup[] {
  const byFeature = new Map<string, string[]>();
  for (const ep of endpoints) {
    const feature = ep.tags[0] || ep.path.split('/').filter(Boolean)[0] || 'default';
    let list = byFeature.get(feature);
    if (!list) {
      list = [];
      byFeature.set(feature, list);
    }
    list.push(ep.endpoint_id);
  }
  return [...byFeature.entries()].map(([feature, list]) => ({
    feature,
    endpoints: list,
    source: 'openapi',
  }));
}

export function parseOpenApiSpec(input: unknown): ParsedOpenApiSpec {
  const spec = loadSpecObject(input);
  const specVersion = String(spec.openapi ?? spec.swagger ?? 'unknown');
  const basePath = typeof spec.basePath === 'string' ? spec.basePath : '';
  const endpoints: OpenApiEndpoint[] = [];
  const allConstraints: OpenApiConstraint[] = [];
  const paths = isRecord(spec.paths) ? spec.paths : {};

  for (const [rawPath, pathItemRaw] of Object.entries(paths)) {
    const pathItem = derefObject(spec, pathItemRaw);
    if (!pathItem) continue;
    const sharedParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    const fullPath = joinApiPath(basePath, rawPath);

    for (const [methodKey, opRaw] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.has(methodKey.toLowerCase())) continue;
      const op = derefObject(spec, opRaw);
      if (!op) continue;
      const method = methodKey.toUpperCase();
      const endpointId = `${method} ${fullPath}`;
      const params = [...sharedParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
      const constraints = [
        ...extractOperationParameters(spec, params, endpointId),
        ...extractRequestBodyConstraints(spec, op.requestBody, endpointId),
      ];
      const statuses = classifyStatusCodes(op.responses);
      const endpoint: OpenApiEndpoint = {
        endpoint_id: endpointId,
        method,
        path: fullPath,
        operation_id: typeof op.operationId === 'string' ? op.operationId : '',
        summary: textOrEmpty(op.summary ?? op.description),
        tags: Array.isArray(op.tags) ? op.tags.filter((t): t is string => typeof t === 'string') : [],
        parameters: constraints,
        constraints,
        expected_status_codes: statuses.expected,
        error_status_codes: statuses.errors,
        source: 'openapi',
      };
      endpoints.push(endpoint);
      allConstraints.push(...constraints);
    }
  }

  const info = isRecord(spec.info) ? spec.info : null;
  return {
    source: 'openapi',
    spec_version: specVersion,
    title: typeof info?.title === 'string' ? info.title : '',
    version: typeof info?.version === 'string' ? info.version : '',
    base_path: basePath,
    endpoints,
    features: groupFeatures(endpoints),
    constraints: allConstraints,
    count: endpoints.length,
  };
}
