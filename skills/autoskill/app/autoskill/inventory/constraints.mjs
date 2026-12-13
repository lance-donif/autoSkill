// Extract, normalize, unwrap, and merge HTML/ARIA/framework field constraints with explicit provenance.
// Preserves 0 and false as valid known values while never fabricating missing bounds or file attributes.

export const UNKNOWN_BOUND = 'unknown';

export const CONSTRAINT_SOURCES = Object.freeze(['dom', 'requirement', 'source', 'observed']);

export const CONTROL_KINDS = Object.freeze([
  'textbox',
  'number',
  'date',
  'date_range',
  'enum',
  'switch',
  'search',
  'filter',
  'sort',
  'pagination',
  'file',
  'state_action',
  'state_transition',
  'permission_gate',
  'permission',
  'action',
]);

export const BOUND_CONSTRAINT_KEYS = Object.freeze([
  'min',
  'max',
  'step',
  'minlength',
  'maxlength',
  'pattern',
  'accept',
]);

export const ALL_CONSTRAINT_KEYS = Object.freeze([
  'required',
  'min',
  'max',
  'step',
  'minlength',
  'maxlength',
  'pattern',
  'type',
  'options',
  'accept',
  'multiple',
  'disabled',
  'readonly',
]);

export const EXTENDED_CONSTRAINT_KEYS = Object.freeze([
  'minSize',
  'maxSize',
  'maxFiles',
  'minDate',
  'maxDate',
  'isDateRange',
  'startDateField',
  'endDateField',
  'exclusiveMin',
  'exclusiveMax',
  'clearable',
  'defaultValue',
  'valid_sample',
  'sortable',
  'sortField',
  'pageSizeOptions',
  'pageSize',
  'totalItems',
  'totalPages',
  'filters',
  'parameters',
  'criticalRules',
  'states',
  'transitions',
  'initial_state',
  'invalid_transitions',
  'permissions',
  'roles',
  'allowed_roles',
  'readonly_roles',
  'denied_roles',
]);

const SOURCE_PRIORITY = Object.freeze({
  requirement: 4,
  source: 3,
  dom: 2,
  observed: 1,
});

const BOOLEAN_KEYS = new Set([
  'required',
  'multiple',
  'disabled',
  'readonly',
  'exclusiveMin',
  'exclusiveMax',
  'clearable',
  'isDateRange',
  'sortable',
]);
const LENGTH_KEYS = new Set(['minlength', 'maxlength', 'maxFiles', 'totalItems']);
const POSITIVE_INT_KEYS = new Set(['pageSize', 'totalPages']);
const BYTE_SIZE_KEYS = new Set(['minSize', 'maxSize']);
const NUMERIC_OR_STRING_KEYS = new Set(['min', 'max', 'step', 'minDate', 'maxDate']);
const SCALAR_SAMPLE_KEYS = new Set(['defaultValue', 'valid_sample']);
const NON_EMPTY_ARRAY_KEYS = new Set([
  'pageSizeOptions',
  'filters',
  'parameters',
  'criticalRules',
  'states',
  'transitions',
  'invalid_transitions',
  'allowed_roles',
  'readonly_roles',
  'denied_roles',
]);
const COLLECTION_KEYS = new Set(['permissions', 'roles']);

const BYTE_SIZE_RE = /^\d+(?:\.\d+)?\s*(?:b|bytes?|kb|k|mb|m|gb|g)?$/i;
const NON_FIELD_TYPE_TOKENS = new Set(['unknown', 'button', 'submit', 'reset', 'a', 'div', 'span', 'li', 'ul', 'nav', 'form']);
const DATE_INPUT_TYPES = new Set(['date', 'datetime', 'datetime-local', 'month', 'time', 'week']);
const NUMBER_INPUT_TYPES = new Set(['number', 'range', 'integer', 'decimal', 'float', 'quantity']);
const TEXT_INPUT_TYPES = new Set(['text', 'email', 'url', 'password', 'tel', 'textarea']);
const ENUM_ROLES = new Set(['combobox', 'listbox', 'radio']);
const ENUM_TYPES = new Set(['select', 'radio']);
const CONTROL_KIND_SET = new Set(CONTROL_KINDS);
const MAX_OPTIONS = 30;

const SEARCH_HINT_RE = /(?:^(?:搜索|查询|检索|search)\b|搜索关键词|请输入.*(?:搜索|查询|关键词)|search\s*(?:input|box|keyword))/i;
const PAGINATION_HINT_RE = /(?:上一页|下一页|首页|末页|尾页|跳至|分页|\b(?:prev(?:ious)?|next)\s*page\b|\bpagination\b|\bpager\b)/i;
const SORT_HINT_RE = /(?:^|\b|[\s_-])(?:排序|升序|降序|sort(?:[-_\s]*by)?)(?:$|\b|[\s_-])/i;
const FILTER_HINT_RE = /(?:^|\b|[\s_-])(?:筛选|过滤|重置筛选|filter)(?:$|\b|[\s_-])/i;
const PERMISSION_HINT_RE = /(?:权限|授权|审批|角色分配|访问控制|登录解锁|\b(?:permission|authorize|role[-_\s]*guard|access[-_\s]*control)\b)/i;
const STATE_ACTION_HINT_RE = /(?:发布|上架|下架|启用|停用|禁用|激活|归档|撤回|审核|驳回|提交审核|开启|关闭|\b(?:publish|unpublish|enable|disable|activate|deactivate|archive|approve|reject)\b)/i;

export class InventoryError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isWrappedEntry(raw) {
  if (!isPlainObject(raw) || !Object.hasOwn(raw, 'value')) return false;
  if (Object.hasOwn(raw, 'source')) return true;
  return Object.keys(raw).length === 1;
}

export function normalizeConstraintSource(source, fallback = 'dom') {
  const clean = String(source || '').trim().toLowerCase();
  return CONSTRAINT_SOURCES.includes(clean) ? clean : fallback;
}

export function constraintSourceRank(source) {
  return SOURCE_PRIORITY[normalizeConstraintSource(source, '')] || 0;
}

export function pickHigherConstraintSource(left, right, fallback = 'dom') {
  const normLeft = left ? normalizeConstraintSource(left, fallback) : '';
  const normRight = right ? normalizeConstraintSource(right, fallback) : '';
  if (!normLeft) return normRight || fallback;
  if (!normRight) return normLeft || fallback;
  return constraintSourceRank(normRight) >= constraintSourceRank(normLeft) ? normRight : normLeft;
}

function normalizeBooleanValue(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === 'true') return true;
    if (clean === 'false') return false;
  }
  return UNKNOWN_BOUND;
}

function normalizeIntegerLimit(value, minAllowed) {
  if (typeof value === 'boolean' || value === null || value === undefined || typeof value === 'object') {
    return UNKNOWN_BOUND;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= minAllowed ? Math.trunc(value) : UNKNOWN_BOUND;
  }
  const text = String(value).trim();
  if (!text || text.toLowerCase() === UNKNOWN_BOUND || !/^\d+$/.test(text)) return UNKNOWN_BOUND;
  const num = Number(text);
  return Number.isFinite(num) && num >= minAllowed ? Math.trunc(num) : UNKNOWN_BOUND;
}

function normalizeByteSizeValue(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || typeof value === 'object') {
    return UNKNOWN_BOUND;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : UNKNOWN_BOUND;
  }
  const text = String(value).trim();
  if (!text || text.toLowerCase() === UNKNOWN_BOUND || !BYTE_SIZE_RE.test(text)) return UNKNOWN_BOUND;
  return /^\d+$/.test(text) ? Math.trunc(Number(text)) : text;
}

function normalizeBoundValue(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || typeof value === 'object') {
    return UNKNOWN_BOUND;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNKNOWN_BOUND;
  const text = String(value).trim();
  if (!text || text.toLowerCase() === UNKNOWN_BOUND) return UNKNOWN_BOUND;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    return Number.isFinite(num) ? num : UNKNOWN_BOUND;
  }
  return text;
}

function normalizeTypeValue(value) {
  if (typeof value !== 'string') return UNKNOWN_BOUND;
  const clean = value.trim().toLowerCase();
  if (!clean || NON_FIELD_TYPE_TOKENS.has(clean)) return UNKNOWN_BOUND;
  return clean;
}

function normalizeStringValue(value) {
  if (typeof value !== 'string') return UNKNOWN_BOUND;
  const text = value.trim();
  if (!text || text.toLowerCase() === UNKNOWN_BOUND) return UNKNOWN_BOUND;
  return text;
}

function normalizeScalarSampleValue(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNKNOWN_BOUND;
  return normalizeStringValue(value);
}

function normalizeNonEmptyArrayValue(value) {
  return Array.isArray(value) && value.length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
}

function normalizeCollectionValue(value) {
  if (Array.isArray(value)) return value.length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
  if (isPlainObject(value)) return Object.keys(value).length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
  return UNKNOWN_BOUND;
}

function normalizeOptionEntry(item) {
  if (typeof item === 'string' || typeof item === 'number') {
    const text = String(item).trim();
    return text ? { value: text, label: text } : null;
  }
  if (isPlainObject(item)) {
    const val = String(item.value ?? item.label ?? '').trim();
    const label = String(item.label ?? item.text ?? item.value ?? '').trim();
    return val || label ? { value: val, label: label || val } : null;
  }
  return null;
}

function normalizeOptionsValue(value) {
  if (!Array.isArray(value) || value.length === 0) return UNKNOWN_BOUND;
  const normalized = [];
  for (const item of value) {
    if (normalized.length >= MAX_OPTIONS) break;
    const entry = normalizeOptionEntry(item);
    if (entry) normalized.push(entry);
  }
  return normalized.length ? normalized : UNKNOWN_BOUND;
}

const KEY_NORMALIZERS = new Map([
  ['options', normalizeOptionsValue],
  ['type', normalizeTypeValue],
]);

function resolveKeyNormalizer(key) {
  const direct = KEY_NORMALIZERS.get(key);
  if (direct) return direct;
  if (BOOLEAN_KEYS.has(key)) return normalizeBooleanValue;
  if (LENGTH_KEYS.has(key)) return (v) => normalizeIntegerLimit(v, 0);
  if (POSITIVE_INT_KEYS.has(key)) return (v) => normalizeIntegerLimit(v, 1);
  if (BYTE_SIZE_KEYS.has(key)) return normalizeByteSizeValue;
  if (NUMERIC_OR_STRING_KEYS.has(key)) return normalizeBoundValue;
  if (SCALAR_SAMPLE_KEYS.has(key)) return normalizeScalarSampleValue;
  if (NON_EMPTY_ARRAY_KEYS.has(key)) return normalizeNonEmptyArrayValue;
  if (COLLECTION_KEYS.has(key)) return normalizeCollectionValue;
  return normalizeStringValue;
}

function normalizeValueForKey(key, rawValue) {
  return resolveKeyNormalizer(key)(rawValue);
}

const ALIAS_KEYS = Object.freeze({
  minlength: ['minLength', 'min_length'],
  maxlength: ['maxLength', 'max_length'],
  readonly: ['readOnly', 'read_only'],
  type: ['input_type', 'inputType', 'dataType'],
  minSize: ['min_size', 'min_size_bytes'],
  maxSize: ['max_size', 'max_size_bytes'],
  maxFiles: ['max_files'],
  minDate: ['min_date'],
  maxDate: ['max_date'],
  exclusiveMin: ['exclusive_min'],
  exclusiveMax: ['exclusive_max'],
  isDateRange: ['is_date_range', 'date_range', 'is_range'],
  startDateField: ['start_date_field', 'start_field'],
  endDateField: ['end_date_field', 'end_field'],
  defaultValue: ['default_value', 'default'],
  valid_sample: ['validSample'],
  sortField: ['sort_field', 'sortBy', 'sort_by'],
  pageSizeOptions: ['page_size_options'],
  pageSize: ['page_size'],
  totalItems: ['total_items'],
  totalPages: ['total_pages', 'maxPage', 'max_page'],
  criticalRules: ['critical_rules'],
  initial_state: ['initialState'],
  invalid_transitions: ['invalidTransitions'],
  allowed_roles: ['allowedRoles'],
  readonly_roles: ['readonlyRoles'],
  denied_roles: ['deniedRoles'],
});

function pickRawField(raw, key) {
  if (!isPlainObject(raw)) return undefined;
  if (Object.hasOwn(raw, key)) return raw[key];
  const aliases = ALIAS_KEYS[key];
  if (!aliases) return undefined;
  for (const alias of aliases) {
    if (Object.hasOwn(raw, alias)) return raw[alias];
  }
  return undefined;
}

export function unwrapConstraintValue(entry) {
  let current = entry;
  while (isWrappedEntry(current)) {
    current = current.value;
  }
  if (current === null || current === undefined || current === UNKNOWN_BOUND) return undefined;
  if (typeof current === 'string') {
    const clean = current.trim();
    if (!clean || clean.toLowerCase() === UNKNOWN_BOUND) return undefined;
  }
  return current;
}

function extractEntrySource(raw, key, defaultSource, constraintSources) {
  let current = raw;
  let foundSource = '';
  while (isWrappedEntry(current)) {
    if (current.source) foundSource = current.source;
    current = current.value;
  }
  const mappedSource = isPlainObject(constraintSources) ? constraintSources[key] : '';
  return normalizeConstraintSource(foundSource || mappedSource, defaultSource);
}

export function extractConstraintSources(constraints = {}) {
  if (!isPlainObject(constraints)) return {};
  const sources = {};
  for (const key of [...ALL_CONSTRAINT_KEYS, ...EXTENDED_CONSTRAINT_KEYS]) {
    const raw = pickRawField(constraints, key);
    if (raw === undefined) continue;
    const val = unwrapConstraintValue(raw);
    if (val === undefined) continue;
    sources[key] = extractEntrySource(raw, key, 'dom', null);
  }
  return sources;
}

function shouldKeepUnwrappedKey(key, normVal, effectiveType) {
  if (normVal === UNKNOWN_BOUND) return false;
  if (key === 'accept' && effectiveType && effectiveType !== 'file') return false;
  if (key === 'multiple' && effectiveType && !['file', 'select', 'email'].includes(effectiveType) && normVal !== true) {
    return false;
  }
  return true;
}

export function unwrapConstraints(constraints = {}, opts = {}) {
  if (!isPlainObject(constraints)) return {};
  const rawType = unwrapConstraintValue(pickRawField(constraints, 'type'));
  const normType = normalizeTypeValue(String(opts.inputType || rawType || ''));
  const effectiveType = normType === UNKNOWN_BOUND ? '' : normType;
  const out = {};

  for (const key of [...ALL_CONSTRAINT_KEYS, ...EXTENDED_CONSTRAINT_KEYS]) {
    const raw = pickRawField(constraints, key);
    if (raw === undefined) continue;
    const unwrapped = unwrapConstraintValue(raw);
    if (unwrapped === undefined) continue;
    const normVal = normalizeValueForKey(key, unwrapped);
    if (!shouldKeepUnwrappedKey(key, normVal, effectiveType)) continue;
    out[key] = normVal;
  }
  return out;
}

export function normalizeConstraints(rawConstraints = {}, source = 'dom', constraintSources = null) {
  if (rawConstraints !== undefined && rawConstraints !== null && !isPlainObject(rawConstraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', 'constraints must be a plain object');
  }
  const safeRaw = rawConstraints || {};
  const defaultSource = normalizeConstraintSource(source, 'dom');
  const rawTypeVal = unwrapConstraintValue(pickRawField(safeRaw, 'type'));
  const effectiveType = normalizeTypeValue(typeof rawTypeVal === 'string' ? rawTypeVal : '');

  const out = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    const raw = pickRawField(safeRaw, key);
    const entrySource = extractEntrySource(raw, key, defaultSource, constraintSources);
    const unwrapped = unwrapConstraintValue(raw);
    let value = unwrapped === undefined ? UNKNOWN_BOUND : normalizeValueForKey(key, unwrapped);
    if (key === 'accept' && effectiveType !== UNKNOWN_BOUND && effectiveType !== 'file') {
      value = UNKNOWN_BOUND;
    }
    out[key] = { value, source: entrySource };
  }

  for (const key of EXTENDED_CONSTRAINT_KEYS) {
    const raw = pickRawField(safeRaw, key);
    const unwrapped = unwrapConstraintValue(raw);
    if (unwrapped === undefined) continue;
    const value = normalizeValueForKey(key, unwrapped);
    if (value !== UNKNOWN_BOUND) {
      out[key] = { value, source: extractEntrySource(raw, key, defaultSource, constraintSources) };
    }
  }
  return out;
}

const ROLE_TO_INPUT_TYPE = Object.freeze({
  spinbutton: 'number',
  slider: 'range',
  searchbox: 'search',
  combobox: 'select',
  listbox: 'select',
  checkbox: 'checkbox',
  switch: 'checkbox',
  radio: 'radio',
  file: 'file',
  textbox: 'text',
});

export function deriveInputType(control = {}, constraints = null) {
  if (!isPlainObject(control)) return '';
  const candidates = [
    control.input_type,
    control.inputType,
    control.type,
    unwrapConstraintValue(pickRawField(constraints || control.constraints, 'type')),
    control.attributes?.type,
  ];
  for (const cand of candidates) {
    const norm = normalizeTypeValue(typeof cand === 'string' ? cand : '');
    if (norm !== UNKNOWN_BOUND) return norm;
  }
  const tag = String(control.tag || '').trim().toLowerCase();
  if (tag === 'select' || tag === 'textarea') return tag;
  const role = String(control.role || '').trim().toLowerCase();
  if (ROLE_TO_INPUT_TYPE[role]) return ROLE_TO_INPUT_TYPE[role];
  if (tag === 'input') return 'text';
  return '';
}

function hasAnyDefinedKey(obj, keys) {
  return keys.some((k) => obj[k] !== undefined);
}

function inferStructuredMechanismKind(clean) {
  if (hasAnyDefinedKey(clean, ['transitions', 'states'])) return 'state_transition';
  if (hasAnyDefinedKey(clean, ['permissions', 'roles', 'allowed_roles', 'readonly_roles', 'denied_roles'])) {
    return 'permission';
  }
  if (hasAnyDefinedKey(clean, ['pageSizeOptions', 'totalPages', 'pageSize'])) return 'pagination';
  if (clean.sortable === true || clean.sortField !== undefined) return 'sort';
  if (clean.filters !== undefined) return 'filter';
  return '';
}

function inferActionControlKind(blob, hasAriaSort) {
  if (PAGINATION_HINT_RE.test(blob)) return 'pagination';
  if (hasAriaSort || SORT_HINT_RE.test(blob)) return 'sort';
  if (FILTER_HINT_RE.test(blob)) return 'filter';
  if (PERMISSION_HINT_RE.test(blob)) return 'permission_gate';
  if (STATE_ACTION_HINT_RE.test(blob)) return 'state_action';
  return 'action';
}

function isSearchControl(tag, role, inputType, blob) {
  if (inputType === 'search' || role === 'searchbox') return true;
  return (tag === 'input' || role === 'textbox') && SEARCH_HINT_RE.test(blob);
}

function isEnumControl(tag, role, inputType, control, clean) {
  if (tag === 'select' || ENUM_TYPES.has(inputType) || ENUM_ROLES.has(role)) return true;
  return Array.isArray(control.options) || Array.isArray(clean.options);
}

function isFileLikeControl(inputType, role, clean) {
  if (inputType === 'file' || role === 'file') return true;
  return hasAnyDefinedKey(clean, ['accept', 'minSize', 'maxSize', 'maxFiles']);
}

function isDateLikeControl(inputType, clean) {
  if (DATE_INPUT_TYPES.has(inputType)) return true;
  return clean.isDateRange === true || hasAnyDefinedKey(clean, ['minDate', 'maxDate']);
}

function inferFieldControlKind(tag, role, inputType, blob, control, clean) {
  if (isFileLikeControl(inputType, role, clean)) return 'file';
  if (NUMBER_INPUT_TYPES.has(inputType) || role === 'spinbutton' || role === 'slider') return 'number';
  if (isDateLikeControl(inputType, clean)) return 'date';
  if (role === 'switch' || role === 'checkbox' || inputType === 'checkbox') return 'switch';
  if (isSearchControl(tag, role, inputType, blob)) return 'search';
  if (isEnumControl(tag, role, inputType, control, clean)) return 'enum';
  if (tag === 'textarea' || role === 'textbox' || tag === 'input' || TEXT_INPUT_TYPES.has(inputType)) return 'textbox';
  return '';
}

export function inferControlKind(control = {}, unwrappedConstraints = null) {
  if (!isPlainObject(control)) return 'action';
  const explicit = String(control.control_kind || '').trim().toLowerCase();
  if (CONTROL_KIND_SET.has(explicit)) return explicit;

  const clean = unwrappedConstraints || unwrapConstraints(control.constraints);
  const mechanismKind = inferStructuredMechanismKind(clean);
  if (mechanismKind) return mechanismKind;

  const inputType = deriveInputType(control, clean);
  const role = String(control.role || '').trim().toLowerCase();
  const tag = String(control.tag || '').trim().toLowerCase();
  const blob = [control.label, control.name, control.field, control.selector].filter(Boolean).join(' ');

  const fieldKind = inferFieldControlKind(tag, role, inputType, blob, control, clean);
  if (fieldKind) return fieldKind;
  return inferActionControlKind(blob, Boolean(control.attributes?.['aria-sort']));
}

function readExplicitLocator(explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (Array.isArray(explicit) && explicit.length > 0) return explicit;
  if (isPlainObject(explicit) && Object.keys(explicit).length > 0) return explicit;
  return null;
}

export function buildControlLocator(control = {}) {
  if (!isPlainObject(control)) return {};
  const explicit = readExplicitLocator(control.locator);
  if (explicit !== null) return explicit;

  const clickTarget = String(control.click_target || '').trim();
  if (clickTarget.startsWith('testid=')) return { by: 'testid', value: clickTarget.slice('testid='.length) };
  if (clickTarget.startsWith('text=')) return { by: 'text', value: clickTarget.slice('text='.length) };

  const selector = String(control.selector || '').trim();
  const testidMatch = /^\[data-testid=["']?([^"'\]]+)["']?\]$/.exec(selector);
  if (testidMatch) return { by: 'testid', value: testidMatch[1] };
  if (selector) return { by: 'css', value: selector };

  const role = String(control.role || '').trim().toLowerCase();
  const label = String(control.label || control.name || '').trim();
  return role && label ? { by: 'role', role, name: label } : {};
}

function readAriaOverrides(attrs = {}) {
  if (!isPlainObject(attrs)) return {};
  const overrides = {};
  if (attrs['aria-required'] !== undefined) overrides.required = attrs['aria-required'];
  if (attrs['aria-valuemin'] !== undefined) overrides.min = attrs['aria-valuemin'];
  if (attrs['aria-valuemax'] !== undefined) overrides.max = attrs['aria-valuemax'];
  if (attrs['aria-disabled'] !== undefined) overrides.disabled = attrs['aria-disabled'];
  if (attrs['aria-readonly'] !== undefined) overrides.readonly = attrs['aria-readonly'];
  return overrides;
}

function pickFirstKnownCandidate(key, candidates, defaultSource, constraintSources) {
  for (const candidate of candidates) {
    if (candidate === undefined) continue;
    const unwrapped = unwrapConstraintValue(candidate);
    if (unwrapped === undefined) continue;
    const normVal = normalizeValueForKey(key, unwrapped);
    if (normVal !== UNKNOWN_BOUND) {
      const entrySource = extractEntrySource(candidate, key, defaultSource, constraintSources);
      return { value: normVal, source: entrySource };
    }
  }
  return { value: UNKNOWN_BOUND, source: defaultSource };
}

function validateControlForExtraction(control) {
  if (!isPlainObject(control)) {
    throw new InventoryError('INVALID_CONTROL_RECORD', 'control must be a plain object');
  }
  if (control.constraints !== undefined && control.constraints !== null && !isPlainObject(control.constraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', 'control.constraints must be a plain object');
  }
}

function collectKeyCandidates(key, derivedType, control, meta, nested, attrs) {
  if (key === 'type') {
    return [derivedType || undefined, pickRawField(meta, key), pickRawField(nested, key), pickRawField(attrs, key)];
  }
  return [pickRawField(control, key), pickRawField(meta, key), pickRawField(nested, key), pickRawField(attrs, key)];
}

export function extractControlConstraints(control = {}, source = 'dom') {
  validateControlForExtraction(control);
  const defaultSource = normalizeConstraintSource(source, 'dom');
  const attrs = isPlainObject(control.attributes) ? { ...readAriaOverrides(control.attributes), ...control.attributes } : {};
  const meta = isPlainObject(control.constraints_meta) ? control.constraints_meta : {};
  const nested = isPlainObject(control.constraints) ? control.constraints : {};
  const sourcesMap = isPlainObject(control.constraint_sources) ? control.constraint_sources : null;
  const derivedType = deriveInputType(control, nested);

  const out = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    const candidates = collectKeyCandidates(key, derivedType, control, meta, nested, attrs);
    out[key] = pickFirstKnownCandidate(key, candidates, defaultSource, sourcesMap);
  }
  if (out.type.value !== 'file' && derivedType !== 'file') {
    out.accept = { value: UNKNOWN_BOUND, source: defaultSource };
  }
  for (const key of EXTENDED_CONSTRAINT_KEYS) {
    const candidates = collectKeyCandidates(key, derivedType, control, meta, nested, attrs);
    const entry = pickFirstKnownCandidate(key, candidates, defaultSource, sourcesMap);
    if (entry.value !== UNKNOWN_BOUND) out[key] = entry;
  }
  return out;
}

function pickMergedEntry(prev, next) {
  const prevKnown = Boolean(prev && prev.value !== UNKNOWN_BOUND);
  const nextKnown = Boolean(next && next.value !== UNKNOWN_BOUND);
  if (!prevKnown && !nextKnown) return next || prev || { value: UNKNOWN_BOUND, source: 'dom' };
  if (prevKnown && !nextKnown) return prev;
  if (!prevKnown && nextKnown) return next;
  return constraintSourceRank(next.source) >= constraintSourceRank(prev.source) ? next : prev;
}

export function mergeConstraints(existing = {}, incoming = {}) {
  const left = normalizeConstraints(existing, 'dom');
  const right = normalizeConstraints(incoming, 'dom');
  const merged = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    merged[key] = pickMergedEntry(left[key], right[key]);
  }
  for (const key of EXTENDED_CONSTRAINT_KEYS) {
    if (left[key] || right[key]) {
      merged[key] = pickMergedEntry(left[key], right[key]);
    }
  }
  const effectiveType = merged.type?.value;
  if (effectiveType && effectiveType !== UNKNOWN_BOUND && effectiveType !== 'file') {
    merged.accept = { value: UNKNOWN_BOUND, source: merged.accept?.source || 'dom' };
  }
  return merged;
}

export function summarizeUnknownBounds(constraints = {}) {
  const normalized = normalizeConstraints(constraints, 'dom');
  return BOUND_CONSTRAINT_KEYS.filter((key) => normalized[key]?.value === UNKNOWN_BOUND);
}
