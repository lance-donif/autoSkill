import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);
const SCAN_EXTS = new Set(['.json', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.vue']);

function buildFieldRecord(field, raw, options = {}) {
  const record = {
    field,
    form: options.form ?? '',
    type: raw.type ?? 'unknown',
    source: options.source ?? 'source',
  };
  if (options.file) record.file = options.file;
  if (raw.required !== undefined) record.required = Boolean(raw.required);
  if (raw.min !== undefined) record.min = Number(raw.min);
  if (raw.max !== undefined) record.max = Number(raw.max);
  if (raw.minlength !== undefined) record.minlength = Number(raw.minlength);
  if (raw.maxlength !== undefined) record.maxlength = Number(raw.maxlength);
  if (raw.pattern !== undefined) record.pattern = String(raw.pattern);
  if (Array.isArray(raw.enum) && raw.enum.length > 0) record.enum = raw.enum;
  return record;
}

function mapJsonSchemaProperty(prop, isRequired) {
  const raw = {
    type: Array.isArray(prop.type) ? prop.type[0] : (prop.type ?? 'unknown'),
    required: isRequired,
  };
  if (prop.format === 'email' || prop.format === 'date' || prop.format === 'uri') {
    raw.type = prop.format;
  }
  if (prop.minimum !== undefined) raw.min = prop.minimum;
  if (prop.exclusiveMinimum !== undefined && raw.min === undefined) raw.min = prop.exclusiveMinimum;
  if (prop.maximum !== undefined) raw.max = prop.maximum;
  if (prop.exclusiveMaximum !== undefined && raw.max === undefined) raw.max = prop.exclusiveMaximum;
  if (prop.minLength !== undefined) raw.minlength = prop.minLength;
  if (prop.maxLength !== undefined) raw.maxlength = prop.maxLength;
  if (prop.pattern !== undefined) raw.pattern = prop.pattern;
  if (Array.isArray(prop.enum)) raw.enum = prop.enum;
  return raw;
}

function collectJsonSchemaProperties(schema, prefix, options, out) {
  if (!schema || typeof schema !== 'object') return;
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object') return;
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);

  for (const [key, prop] of Object.entries(properties)) {
    if (!prop || typeof prop !== 'object') continue;
    const fieldName = prefix ? `${prefix}.${key}` : key;
    if (prop.properties && typeof prop.properties === 'object') {
      collectJsonSchemaProperties(prop, fieldName, options, out);
      continue;
    }
    out.push(buildFieldRecord(fieldName, mapJsonSchemaProperty(prop, requiredSet.has(key)), options));
  }
}

export function extractFromJsonSchema(schema, options = {}) {
  const parsed = typeof schema === 'string' ? JSON.parse(schema) : schema;
  const fields = [];
  collectJsonSchemaProperties(parsed, '', options, fields);
  return fields;
}

function mergeRuleItem(target, rule) {
  if (!rule || typeof rule !== 'object') return;
  if (rule.type) target.type = rule.type;
  if (rule.required !== undefined) target.required = Boolean(rule.required);
  if (rule.pattern !== undefined) {
    target.pattern = rule.pattern instanceof RegExp ? rule.pattern.source : String(rule.pattern);
  }
  const optionsList = Array.isArray(rule.enum) ? rule.enum : (Array.isArray(rule.options) ? rule.options : null);
  if (optionsList) target.enum = optionsList;

  const isNumeric = target.type === 'number' || target.type === 'integer';
  if (rule.len !== undefined) {
    target.minlength = rule.len;
    target.maxlength = rule.len;
  }
  if (rule.minlength !== undefined) target.minlength = rule.minlength;
  if (rule.maxlength !== undefined) target.maxlength = rule.maxlength;
  if (rule.min !== undefined) {
    if (isNumeric) target.min = rule.min;
    else target.minlength = rule.min;
  }
  if (rule.max !== undefined) {
    if (isNumeric) target.max = rule.max;
    else target.maxlength = rule.max;
  }
}

export function extractFromFormRules(rulesObject, options = {}) {
  if (!rulesObject || typeof rulesObject !== 'object') return [];
  const fields = [];
  for (const [field, ruleEntry] of Object.entries(rulesObject)) {
    const ruleList = Array.isArray(ruleEntry) ? ruleEntry : [ruleEntry];
    const merged = { type: 'string' };
    for (const rule of ruleList) mergeRuleItem(merged, rule);
    fields.push(buildFieldRecord(field, merged, options));
  }
  return fields;
}

function parseEnumLiterals(rawList) {
  const items = [];
  const itemRe = /['"`]([^'"`]+)['"`]|(-?\d+(?:\.\d+)?)/g;
  for (const match of rawList.matchAll(itemRe)) {
    items.push(match[1] !== undefined ? match[1] : Number(match[2]));
  }
  return items;
}

function parseChainConstraints(baseType, chain, isZod) {
  const raw = { type: baseType, required: isZod };
  if (/\.optional\(\)|\.nullable\(\)/.test(chain)) raw.required = false;
  if (/\.required\(/.test(chain)) raw.required = true;
  if (/\.email\(/.test(chain)) raw.type = 'email';

  const isNumeric = baseType === 'number' || baseType === 'integer';
  const minMatch = /\.min\(\s*(-?\d+(?:\.\d+)?)/.exec(chain);
  const maxMatch = /\.max\(\s*(-?\d+(?:\.\d+)?)/.exec(chain);
  if (minMatch) {
    if (isNumeric) raw.min = Number(minMatch[1]);
    else raw.minlength = Number(minMatch[1]);
  }
  if (maxMatch) {
    if (isNumeric) raw.max = Number(maxMatch[1]);
    else raw.maxlength = Number(maxMatch[1]);
  }
  const patternMatch = /\.(?:regex|matches)\(\s*\/((?:\\.|[^/\\])+)\/[a-z]*/.exec(chain);
  if (patternMatch) raw.pattern = patternMatch[1];

  const oneOfMatch = /\.oneOf\(\s*\[([^\]]+)\]/.exec(chain);
  if (oneOfMatch) raw.enum = parseEnumLiterals(oneOfMatch[1]);
  return raw;
}

function extractZodAndYup(code, options) {
  const fields = [];
  const enumRe = /([A-Za-z_$][\w$]*)\s*:\s*z\.enum\(\s*\[([^\]]+)\]\s*\)([^,;\n}]*)/g;
  for (const match of code.matchAll(enumRe)) {
    const raw = parseChainConstraints('string', match[3], true);
    raw.enum = parseEnumLiterals(match[2]);
    fields.push(buildFieldRecord(match[1], raw, options));
  }

  const chainRe = /([A-Za-z_$][\w$]*)\s*:\s*(z|yup|Yup)\.(string|number|boolean|array|date|mixed)\(\)([^,;\n}]*)/g;
  for (const match of code.matchAll(chainRe)) {
    const isZod = match[2] === 'z';
    const raw = parseChainConstraints(match[3], match[4], isZod);
    fields.push(buildFieldRecord(match[1], raw, options));
  }
  return fields;
}

function parseInlineRuleObject(body) {
  const rule = {};
  const typeMatch = /\btype\s*:\s*['"`]([^'"`]+)['"`]/.exec(body);
  if (typeMatch) rule.type = typeMatch[1];
  const reqMatch = /\brequired\s*:\s*(true|false)/.exec(body);
  if (reqMatch) rule.required = reqMatch[1] === 'true';
  const minMatch = /\bmin\s*:\s*(-?\d+(?:\.\d+)?)/.exec(body);
  if (minMatch) rule.min = Number(minMatch[1]);
  const maxMatch = /\bmax\s*:\s*(-?\d+(?:\.\d+)?)/.exec(body);
  if (maxMatch) rule.max = Number(maxMatch[1]);
  const minLenMatch = /\bminlength\s*:\s*(\d+)/i.exec(body);
  if (minLenMatch) rule.minlength = Number(minLenMatch[1]);
  const maxLenMatch = /\bmaxlength\s*:\s*(\d+)/i.exec(body);
  if (maxLenMatch) rule.maxlength = Number(maxLenMatch[1]);
  const regexMatch = /\bpattern\s*:\s*\/((?:\\.|[^/\\])+)\/[a-z]*/.exec(body);
  if (regexMatch) rule.pattern = regexMatch[1];
  const enumMatch = /\b(?:enum|options)\s*:\s*\[([^\]]+)\]/.exec(body);
  if (enumMatch) rule.enum = parseEnumLiterals(enumMatch[1]);
  return rule;
}

function extractInlineRuleArrays(code, options) {
  const fields = [];
  const fieldRulesRe = /([A-Za-z_$][\w$]*)\s*:\s*\[\s*((?:\{[^{}]*\}\s*,?\s*)+)\]/gs;
  for (const match of code.matchAll(fieldRulesRe)) {
    const field = match[1];
    const itemsBlock = match[2];
    if (!/\b(?:required|min|max|pattern|minlength|maxlength|enum|options)\b/i.test(itemsBlock)) continue;
    const merged = { type: 'string' };
    for (const objMatch of itemsBlock.matchAll(/\{([^{}]*)\}/g)) {
      mergeRuleItem(merged, parseInlineRuleObject(objMatch[1]));
    }
    fields.push(buildFieldRecord(field, merged, options));
  }
  return fields;
}

export function extractFromSourceText(code, options = {}) {
  const text = String(code ?? '').trim();
  if (!text) return [];
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && parsed.properties) {
        return extractFromJsonSchema(parsed, options);
      }
    } catch {
      // Not valid JSON; continue with static JS/TS extraction.
    }
  }
  return deduplicateFields([
    ...extractZodAndYup(text, options),
    ...extractInlineRuleArrays(text, options),
  ]);
}

function deduplicateFields(fields) {
  const byKey = new Map();
  for (const item of fields) {
    const key = `${item.form || ''}::${item.field}`;
    const prev = byKey.get(key);
    byKey.set(key, prev ? { ...prev, ...item } : item);
  }
  return [...byKey.values()];
}

function walkFiles(dirPath, collected = []) {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return collected;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) walkFiles(full, collected);
    else if (entry.isFile() && SCAN_EXTS.has(extname(entry.name).toLowerCase())) collected.push(full);
  }
  return collected;
}

function safeStat(target) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

function formatResult(fields) {
  const unique = deduplicateFields(fields);
  const byField = {};
  for (const item of unique) byField[item.field] = item;
  return { source: 'source', fields: unique, by_field: byField, count: unique.length };
}

export function extractFormSchemas(target, options = {}) {
  if (target && typeof target === 'object') {
    if (target.properties || target.$schema) {
      return formatResult(extractFromJsonSchema(target, options));
    }
    return formatResult(extractFromFormRules(target, options));
  }
  const str = String(target ?? '');
  const info = options.raw ? null : safeStat(str);
  if (info?.isFile()) {
    return formatResult(extractFromSourceText(readFileSync(str, 'utf8'), { ...options, file: str }));
  }
  if (info?.isDirectory()) {
    const all = [];
    for (const file of walkFiles(str)) {
      const rel = relative(str, file).replaceAll('\\', '/');
      all.push(...extractFromSourceText(readFileSync(file, 'utf8'), { ...options, file: rel }));
    }
    return formatResult(all);
  }
  return formatResult(extractFromSourceText(str, options));
}
