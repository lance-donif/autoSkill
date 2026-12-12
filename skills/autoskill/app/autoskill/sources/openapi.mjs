import { readFileSync, statSync } from 'node:fs';

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function stripYamlComment(line) {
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

function splitFlowItems(text) {
  const parts = [];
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

function parseYamlScalar(raw) {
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
    const obj = {};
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

function tokenizeYaml(text) {
  const tokens = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine).replace(/\s+$/, '');
    if (!cleaned.trim()) continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    tokens.push({ indent, text: cleaned.trimStart() });
  }
  return tokens;
}

function splitKeyValue(text) {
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

function parseYamlSequence(tokens, startIdx, baseIndent) {
  const list = [];
  let idx = startIdx;
  while (idx < tokens.length && tokens[idx].indent === baseIndent && tokens[idx].text.startsWith('-')) {
    const afterDash = tokens[idx].text.slice(1).trim();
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
    const itemObj = {};
    idx += 1;
    if (kv.rest) {
      itemObj[kv.key] = parseYamlScalar(kv.rest);
    } else if (idx < tokens.length && tokens[idx].indent > baseIndent) {
      const nested = parseYamlBlock(tokens, idx, tokens[idx].indent);
      itemObj[kv.key] = nested.value;
      idx = nested.nextIdx;
    } else {
      itemObj[kv.key] = null;
    }
    if (idx < tokens.length && tokens[idx].indent > baseIndent && !tokens[idx].text.startsWith('-')) {
      const extra = parseYamlMapping(tokens, idx, tokens[idx].indent);
      Object.assign(itemObj, extra.value);
      idx = extra.nextIdx;
    }
    list.push(itemObj);
  }
  return { value: list, nextIdx: idx };
}

function parseYamlMapping(tokens, startIdx, baseIndent) {
  const obj = {};
  let idx = startIdx;
  while (idx < tokens.length && tokens[idx].indent === baseIndent && !tokens[idx].text.startsWith('-')) {
    const kv = splitKeyValue(tokens[idx].text);
    if (!kv) {
      idx += 1;
      continue;
    }
    idx += 1;
    if (kv.rest) {
      obj[kv.key] = parseYamlScalar(kv.rest);
    } else if (idx < tokens.length && tokens[idx].indent > baseIndent) {
      const child = parseYamlBlock(tokens, idx, tokens[idx].indent);
      obj[kv.key] = child.value;
      idx = child.nextIdx;
    } else {
      obj[kv.key] = {};
    }
  }
  return { value: obj, nextIdx: idx };
}

function parseYamlBlock(tokens, startIdx, minIndent) {
  if (startIdx >= tokens.length || tokens[startIdx].indent < minIndent) {
    return { value: null, nextIdx: startIdx };
  }
  const baseIndent = tokens[startIdx].indent;
  if (tokens[startIdx].text.startsWith('-')) {
    return parseYamlSequence(tokens, startIdx, baseIndent);
  }
  return parseYamlMapping(tokens, startIdx, baseIndent);
}

export function parseSimpleYaml(yamlText) {
  const tokens = tokenizeYaml(yamlText);
  if (tokens.length === 0) return {};
  return parseYamlBlock(tokens, 0, 0).value ?? {};
}

function resolveRef(root, ref, seen = new Set()) {
  if (typeof ref !== 'string' || !ref.startsWith('#/') || seen.has(ref)) return null;
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!node || typeof node !== 'object') return null;
    node = node[key];
  }
  if (node && typeof node === 'object' && typeof node.$ref === 'string') {
    return resolveRef(root, node.$ref, nextSeen);
  }
  return node ?? null;
}

function derefObject(root, obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.$ref === 'string') return resolveRef(root, obj.$ref);
  return obj;
}

function buildConstraint(field, schema, meta) {
  const record = {
    field,
    endpoint: meta.endpoint,
    location: meta.location,
    type: schema.type ?? 'unknown',
    required: Boolean(meta.required),
    source: 'openapi',
  };
  if (schema.format === 'email' || schema.format === 'date' || schema.format === 'uri') {
    record.type = schema.format;
  }
  if (schema.minimum !== undefined) record.min = Number(schema.minimum);
  if (schema.maximum !== undefined) record.max = Number(schema.maximum);
  if (schema.minLength !== undefined) record.minlength = Number(schema.minLength);
  if (schema.maxLength !== undefined) record.maxlength = Number(schema.maxLength);
  if (schema.pattern !== undefined) record.pattern = String(schema.pattern);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) record.enum = schema.enum;
  return record;
}

function extractSchemaConstraints(root, schemaObj, meta, prefix = '', depth = 0) {
  if (depth > 6) return [];
  const schema = derefObject(root, schemaObj);
  if (!schema || !schema.properties) return [];
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const out = [];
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

function extractOperationParameters(root, rawParams, endpointId) {
  const constraints = [];
  for (const item of rawParams) {
    const param = derefObject(root, item);
    if (!param) continue;
    const location = param.in ?? 'query';
    if (location === 'body' && param.schema) {
      constraints.push(...extractSchemaConstraints(root, param.schema, { endpoint: endpointId, location: 'body' }));
      continue;
    }
    const schema = derefObject(root, param.schema) ?? param;
    if (param.name) {
      constraints.push(buildConstraint(param.name, schema, {
        endpoint: endpointId,
        location,
        required: Boolean(param.required || location === 'path'),
      }));
    }
  }
  return constraints;
}

function extractRequestBodyConstraints(root, requestBody, endpointId) {
  const body = derefObject(root, requestBody);
  if (!body || !body.content) return [];
  const jsonMedia = body.content['application/json'] ?? Object.values(body.content)[0];
  if (!jsonMedia?.schema) return [];
  return extractSchemaConstraints(root, jsonMedia.schema, { endpoint: endpointId, location: 'body' });
}

function classifyStatusCodes(responses) {
  const expected = [];
  const errors = [];
  if (!responses || typeof responses !== 'object') return { expected, errors };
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

function joinApiPath(basePath, routePath) {
  const base = String(basePath ?? '').replace(/\/+$/, '');
  const route = String(routePath ?? '').startsWith('/') ? routePath : `/${routePath}`;
  if (!base || base === '/') return route;
  return `${base}${route}`;
}

function loadSpecObject(input) {
  if (input && typeof input === 'object') return input;
  let text = String(input ?? '').trim();
  if (!text) return {};
  try {
    if (statSync(text).isFile()) text = readFileSync(text, 'utf8').trim();
  } catch {
    // Treat input as inline spec text.
  }
  if (text.startsWith('{')) return JSON.parse(text);
  return parseSimpleYaml(text);
}

function groupFeatures(endpoints) {
  const byFeature = new Map();
  for (const ep of endpoints) {
    const feature = ep.tags[0] || ep.path.split('/').filter(Boolean)[0] || 'default';
    if (!byFeature.has(feature)) byFeature.set(feature, []);
    byFeature.get(feature).push(ep.endpoint_id);
  }
  return [...byFeature.entries()].map(([feature, list]) => ({
    feature,
    endpoints: list,
    source: 'openapi',
  }));
}

export function parseOpenApiSpec(input) {
  const spec = loadSpecObject(input);
  const specVersion = String(spec.openapi ?? spec.swagger ?? 'unknown');
  const basePath = spec.basePath ?? '';
  const endpoints = [];
  const allConstraints = [];

  for (const [rawPath, pathItemRaw] of Object.entries(spec.paths ?? {})) {
    const pathItem = derefObject(spec, pathItemRaw);
    if (!pathItem || typeof pathItem !== 'object') continue;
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
      const endpoint = {
        endpoint_id: endpointId,
        method,
        path: fullPath,
        operation_id: op.operationId ?? '',
        summary: op.summary ?? op.description ?? '',
        tags: Array.isArray(op.tags) ? op.tags : [],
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

  return {
    source: 'openapi',
    spec_version: specVersion,
    title: spec.info?.title ?? '',
    version: spec.info?.version ?? '',
    base_path: basePath,
    endpoints,
    features: groupFeatures(endpoints),
    constraints: allConstraints,
    count: endpoints.length,
  };
}
