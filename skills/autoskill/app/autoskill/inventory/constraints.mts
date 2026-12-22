// Extract, normalize, unwrap, and merge HTML/ARIA/framework field constraints with explicit provenance.
// Preserves 0 and false as valid known values while never fabricating missing bounds or file attributes.
import { textOrEmpty } from '../core/text.mts';
import { isRecord } from '../files.mts';

export const UNKNOWN_BOUND = 'unknown';

export type ConstraintSource = 'dom' | 'requirement' | 'source' | 'observed';

export interface WrappedConstraintEntry {
  value: unknown;
  source: string;
}

export type ConstraintMap = Record<string, WrappedConstraintEntry>;
export type UnwrappedConstraints = Record<string, unknown>;
export type ConstraintSourcesMap = Record<string, string>;

export interface ControlOptionEntry {
  value: string;
  label: string;
}

export interface ControlLocatorScope {
  frame_path?: string;
  frame_selector?: string;
  shadow_path?: string;
}

export interface ControlLocatorByTestId extends ControlLocatorScope {
  by: 'testid';
  value: string;
}

export interface ControlLocatorByText extends ControlLocatorScope {
  by: 'text';
  value: string;
}

export interface ControlLocatorByCss extends ControlLocatorScope {
  by: 'css';
  value: string;
}

export interface ControlLocatorByRole extends ControlLocatorScope {
  by: 'role';
  role: string;
  name: string;
}

export type ControlLocator =
  | string
  | unknown[]
  | Record<string, unknown>
  | ControlLocatorByTestId
  | ControlLocatorByText
  | ControlLocatorByCss
  | ControlLocatorByRole;

export interface UnwrapConstraintsOptions {
  inputType?: string;
}

export const CONSTRAINT_SOURCES: readonly string[] = Object.freeze(['dom', 'requirement', 'source', 'observed']);

export const CONTROL_KINDS: readonly string[] = Object.freeze([
  'textbox',
  'richtext',
  'number',
  'range',
  'color',
  'date',
  'date_range',
  'enum',
  'multiselect',
  'checkbox',
  'radio',
  'switch',
  'search',
  'filter',
  'sort',
  'pagination',
  'file',
  'download',
  'state_action',
  'state_transition',
  'permission_gate',
  'permission',
  'action',
]);

export const BOUND_CONSTRAINT_KEYS: readonly string[] = Object.freeze([
  'min',
  'max',
  'step',
  'minlength',
  'maxlength',
  'pattern',
  'accept',
]);

export const ALL_CONSTRAINT_KEYS: readonly string[] = Object.freeze([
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

export const EXTENDED_CONSTRAINT_KEYS: readonly string[] = Object.freeze([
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

const SOURCE_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  requirement: 4,
  source: 3,
  dom: 2,
  observed: 1,
});

const BOOLEAN_KEYS = new Set<string>([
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
const LENGTH_KEYS = new Set<string>(['minlength', 'maxlength', 'maxFiles', 'totalItems']);
const POSITIVE_INT_KEYS = new Set<string>(['pageSize', 'totalPages']);
const BYTE_SIZE_KEYS = new Set<string>(['minSize', 'maxSize']);
const NUMERIC_OR_STRING_KEYS = new Set<string>(['min', 'max', 'step', 'minDate', 'maxDate']);
const SCALAR_SAMPLE_KEYS = new Set<string>(['defaultValue', 'valid_sample']);
const NON_EMPTY_ARRAY_KEYS = new Set<string>([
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
const COLLECTION_KEYS = new Set<string>(['permissions', 'roles']);

const BYTE_SIZE_RE = /^\d+(?:\.\d+)?\s*(?:b|bytes?|kb|k|mb|m|gb|g)?$/i;
const NON_FIELD_TYPE_TOKENS = new Set<string>(['unknown', 'button', 'submit', 'reset', 'a', 'div', 'span', 'li', 'ul', 'nav', 'form']);
const DATE_INPUT_TYPES = new Set<string>(['date', 'datetime', 'datetime-local', 'month', 'time', 'week']);
const NUMBER_INPUT_TYPES = new Set<string>(['number', 'range', 'integer', 'decimal', 'float', 'quantity']);
const TEXT_INPUT_TYPES = new Set<string>(['text', 'email', 'url', 'password', 'tel', 'textarea']);
const ENUM_ROLES = new Set<string>(['combobox', 'listbox', 'radio']);
const ENUM_TYPES = new Set<string>(['select', 'radio']);
const CONTROL_KIND_SET = new Set<string>(CONTROL_KINDS);
const MAX_OPTIONS = 30;

const SEARCH_HINT_RE = /(?:^(?:搜索|查询|检索|search)\b|搜索关键词|请输入.*(?:搜索|查询|关键词)|search\s*(?:input|box|keyword))/i;
const PAGINATION_HINT_RE = /(?:上一页|下一页|首页|末页|尾页|跳至|分页|\b(?:prev(?:ious)?|next)\s*page\b|\bpagination\b|\bpager\b)/i;
const SORT_HINT_RE = /(?:^|\b|[\s_-])(?:排序|升序|降序|sort(?:[-_\s]*by)?)(?:$|\b|[\s_-])/i;
const FILTER_HINT_RE = /(?:^|\b|[\s_-])(?:筛选|过滤|重置筛选|filter)(?:$|\b|[\s_-])/i;
const PERMISSION_HINT_RE = /(?:权限|授权|审批|角色分配|访问控制|登录解锁|\b(?:permission|authorize|role[-_\s]*guard|access[-_\s]*control)\b)/i;
const STATE_ACTION_HINT_RE = /(?:发布|上架|下架|启用|停用|禁用|激活|归档|撤回|审核|驳回|提交审核|开启|关闭|\b(?:publish|unpublish|enable|disable|activate|deactivate|archive|approve|reject)\b)/i;

export class InventoryError extends Error {
  code: string;
  details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'InventoryError';
    this.code = code;
    this.details = details;
  }
}

function isWrappedEntry(raw: unknown): raw is { value: unknown; source?: unknown } {
  if (!isRecord(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (!Object.hasOwn(rec, 'value')) return false;
  if (Object.hasOwn(rec, 'source')) return true;
  return Object.keys(rec).length === 1;
}

export function normalizeConstraintSource(source: unknown, fallback = 'dom'): string {
  const clean = String(source || '').trim().toLowerCase();
  return CONSTRAINT_SOURCES.includes(clean) ? clean : fallback;
}

export function constraintSourceRank(source: unknown): number {
  return SOURCE_PRIORITY[normalizeConstraintSource(source, '')] || 0;
}

export function pickHigherConstraintSource(left: unknown, right: unknown, fallback = 'dom'): string {
  const normLeft = left ? normalizeConstraintSource(left, fallback) : '';
  const normRight = right ? normalizeConstraintSource(right, fallback) : '';
  if (!normLeft) return normRight || fallback;
  if (!normRight) return normLeft || fallback;
  return constraintSourceRank(normRight) >= constraintSourceRank(normLeft) ? normRight : normLeft;
}

function normalizeBooleanValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const clean = value.trim().toLowerCase();
    if (clean === 'true') return true;
    if (clean === 'false') return false;
  }
  return UNKNOWN_BOUND;
}

function normalizeIntegerLimit(value: unknown, minAllowed: number): unknown {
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

function normalizeByteSizeValue(value: unknown): unknown {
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

function normalizeBoundValue(value: unknown): unknown {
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

function normalizeTypeValue(value: unknown): string {
  if (typeof value !== 'string') return UNKNOWN_BOUND;
  const clean = value.trim().toLowerCase();
  if (!clean || NON_FIELD_TYPE_TOKENS.has(clean)) return UNKNOWN_BOUND;
  return clean;
}

function normalizeStringValue(value: unknown): string {
  if (typeof value !== 'string') return UNKNOWN_BOUND;
  const text = value.trim();
  if (!text || text.toLowerCase() === UNKNOWN_BOUND) return UNKNOWN_BOUND;
  return text;
}

function normalizeScalarSampleValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNKNOWN_BOUND;
  return normalizeStringValue(value);
}

function normalizeNonEmptyArrayValue(value: unknown): unknown {
  return Array.isArray(value) && value.length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
}

function normalizeCollectionValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
  if (isRecord(value)) return Object.keys(value as Record<string, unknown>).length > 0 ? structuredClone(value) : UNKNOWN_BOUND;
  return UNKNOWN_BOUND;
}

function normalizeOptionEntry(item: unknown): ControlOptionEntry | null {
  if (typeof item === 'string' || typeof item === 'number') {
    const text = String(item).trim();
    return text ? { value: text, label: text } : null;
  }
  if (isRecord(item)) {
    const rec = item as Record<string, unknown>;
    const val = textOrEmpty(rec.value ?? rec.label).trim();
    const label = textOrEmpty(rec.label ?? rec.text ?? rec.value).trim();
    return val || label ? { value: val, label: label || val } : null;
  }
  return null;
}

function normalizeOptionsValue(value: unknown): unknown {
  if (!Array.isArray(value) || value.length === 0) return UNKNOWN_BOUND;
  const normalized: ControlOptionEntry[] = [];
  for (const item of value) {
    if (normalized.length >= MAX_OPTIONS) break;
    const entry = normalizeOptionEntry(item);
    if (entry) normalized.push(entry);
  }
  return normalized.length ? normalized : UNKNOWN_BOUND;
}

const KEY_NORMALIZERS = new Map<string, (value: unknown) => unknown>([
  ['options', normalizeOptionsValue],
  ['type', normalizeTypeValue],
]);

function resolveKeyNormalizer(key: string): (value: unknown) => unknown {
  const direct = KEY_NORMALIZERS.get(key);
  if (direct) return direct;
  if (BOOLEAN_KEYS.has(key)) return normalizeBooleanValue;
  if (LENGTH_KEYS.has(key)) return (v: unknown) => normalizeIntegerLimit(v, 0);
  if (POSITIVE_INT_KEYS.has(key)) return (v: unknown) => normalizeIntegerLimit(v, 1);
  if (BYTE_SIZE_KEYS.has(key)) return normalizeByteSizeValue;
  if (NUMERIC_OR_STRING_KEYS.has(key)) return normalizeBoundValue;
  if (SCALAR_SAMPLE_KEYS.has(key)) return normalizeScalarSampleValue;
  if (NON_EMPTY_ARRAY_KEYS.has(key)) return normalizeNonEmptyArrayValue;
  if (COLLECTION_KEYS.has(key)) return normalizeCollectionValue;
  return normalizeStringValue;
}

function normalizeValueForKey(key: string, rawValue: unknown): unknown {
  return resolveKeyNormalizer(key)(rawValue);
}

const ALIAS_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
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

function pickRawField(raw: unknown, key: string): unknown {
  if (!isRecord(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (Object.hasOwn(rec, key)) return rec[key];
  const aliases = ALIAS_KEYS[key];
  if (!aliases) return undefined;
  for (const alias of aliases) {
    if (Object.hasOwn(rec, alias)) return rec[alias];
  }
  return undefined;
}

export function unwrapConstraintValue(entry: unknown): unknown {
  let current: unknown = entry;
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

function extractEntrySource(raw: unknown, key: string, defaultSource: string, constraintSources: unknown): string {
  let current: unknown = raw;
  let foundSource = '';
  while (isWrappedEntry(current)) {
    if (current.source) foundSource = String(current.source);
    current = current.value;
  }
  const mappedSource = isRecord(constraintSources) ? (constraintSources as Record<string, unknown>)[key] : '';
  return normalizeConstraintSource(foundSource || mappedSource, defaultSource);
}

export function extractConstraintSources(constraints: unknown = {}): ConstraintSourcesMap {
  if (!isRecord(constraints)) return {};
  const sources: ConstraintSourcesMap = {};
  for (const key of [...ALL_CONSTRAINT_KEYS, ...EXTENDED_CONSTRAINT_KEYS]) {
    const raw = pickRawField(constraints, key);
    if (raw === undefined) continue;
    const val = unwrapConstraintValue(raw);
    if (val === undefined) continue;
    sources[key] = extractEntrySource(raw, key, 'dom', null);
  }
  return sources;
}

function shouldKeepUnwrappedKey(key: string, normVal: unknown, effectiveType: string): boolean {
  if (normVal === UNKNOWN_BOUND) return false;
  if (key === 'accept' && effectiveType && effectiveType !== 'file') return false;
  if (key === 'multiple' && effectiveType && !['file', 'select', 'email'].includes(effectiveType) && normVal !== true) {
    return false;
  }
  return true;
}

export function unwrapConstraints(constraints: unknown = {}, opts: UnwrapConstraintsOptions = {}): UnwrappedConstraints {
  if (!isRecord(constraints)) return {};
  const rawType = unwrapConstraintValue(pickRawField(constraints, 'type'));
  const normType = normalizeTypeValue(String(opts.inputType || rawType || ''));
  const effectiveType = normType === UNKNOWN_BOUND ? '' : normType;
  const out: UnwrappedConstraints = {};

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

export function normalizeConstraints(
  rawConstraints: unknown = {},
  source: unknown = 'dom',
  constraintSources: unknown = null,
): ConstraintMap {
  if (rawConstraints !== undefined && rawConstraints !== null && !isRecord(rawConstraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', 'constraints must be a plain object');
  }
  const safeRaw: Record<string, unknown> = (rawConstraints as Record<string, unknown> | null | undefined) || {};
  const defaultSource = normalizeConstraintSource(source, 'dom');
  const rawTypeVal = unwrapConstraintValue(pickRawField(safeRaw, 'type'));
  const effectiveType = normalizeTypeValue(typeof rawTypeVal === 'string' ? rawTypeVal : '');

  const out: ConstraintMap = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    const raw = pickRawField(safeRaw, key);
    const entrySource = extractEntrySource(raw, key, defaultSource, constraintSources);
    const unwrapped = unwrapConstraintValue(raw);
    let value: unknown = unwrapped === undefined ? UNKNOWN_BOUND : normalizeValueForKey(key, unwrapped);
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

const ROLE_TO_INPUT_TYPE: Readonly<Record<string, string>> = Object.freeze({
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

export function deriveInputType(control: unknown = {}, constraints: unknown = null): string {
  if (!isRecord(control)) return '';
  const rec = control as Record<string, unknown>;
  const attrs = isRecord(rec.attributes) ? (rec.attributes as Record<string, unknown>) : null;
  const candidates: unknown[] = [
    rec.input_type,
    rec.inputType,
    rec.type,
    unwrapConstraintValue(pickRawField(constraints || rec.constraints, 'type')),
    attrs?.type,
  ];
  for (const cand of candidates) {
    const norm = normalizeTypeValue(typeof cand === 'string' ? cand : '');
    if (norm !== UNKNOWN_BOUND) return norm;
  }
  const tag = String(rec.tag || '').trim().toLowerCase();
  if (tag === 'select' || tag === 'textarea') return tag;
  const role = String(rec.role || '').trim().toLowerCase();
  const roleMapped = ROLE_TO_INPUT_TYPE[role];
  if (roleMapped) return roleMapped;
  if (tag === 'input') return 'text';
  return '';
}

function hasAnyDefinedKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((k) => obj[k] !== undefined);
}

function inferStructuredMechanismKind(clean: UnwrappedConstraints): string {
  if (hasAnyDefinedKey(clean, ['transitions', 'states'])) return 'state_transition';
  if (hasAnyDefinedKey(clean, ['permissions', 'roles', 'allowed_roles', 'readonly_roles', 'denied_roles'])) {
    return 'permission';
  }
  if (hasAnyDefinedKey(clean, ['pageSizeOptions', 'totalPages', 'pageSize'])) return 'pagination';
  if (clean.sortable === true || clean.sortField !== undefined) return 'sort';
  if (clean.filters !== undefined) return 'filter';
  return '';
}

function inferActionControlKind(blob: string, hasAriaSort: boolean): string {
  if (PAGINATION_HINT_RE.test(blob)) return 'pagination';
  if (hasAriaSort || SORT_HINT_RE.test(blob)) return 'sort';
  if (FILTER_HINT_RE.test(blob)) return 'filter';
  if (PERMISSION_HINT_RE.test(blob)) return 'permission_gate';
  if (STATE_ACTION_HINT_RE.test(blob)) return 'state_action';
  return 'action';
}

function isSearchControl(tag: string, role: string, inputType: string, blob: string): boolean {
  if (inputType === 'search' || role === 'searchbox') return true;
  return (tag === 'input' || role === 'textbox') && SEARCH_HINT_RE.test(blob);
}

function isColorControl(inputType: string): boolean {
  return inputType === 'color';
}

function isRangeControl(inputType: string, role: string): boolean {
  return inputType === 'range' || role === 'slider';
}

function isCheckboxControl(inputType: string, role: string): boolean {
  return role === 'checkbox' || inputType === 'checkbox';
}

function isRadioControl(inputType: string, role: string): boolean {
  return role === 'radio' || inputType === 'radio';
}

function readContentEditableAttr(control: Record<string, unknown>, attrs: Record<string, unknown> | null): string | null {
  const raw = control.contenteditable ?? attrs?.contenteditable;
  if (raw === true) return 'true';
  if (typeof raw === 'string') return raw.trim().toLowerCase();
  return null;
}

export function isRichTextControl(control: Record<string, unknown>, attrs: Record<string, unknown> | null = null): boolean {
  const resolvedAttrs = attrs ?? (isRecord(control.attributes) ? (control.attributes as Record<string, unknown>) : null);
  const raw = readContentEditableAttr(control, resolvedAttrs);
  if (raw !== null && (raw === '' || raw === 'true' || raw === 'plaintext-only')) return true;
  const inputType = String(control.input_type || control.inputType || '').trim().toLowerCase();
  return inputType === 'richtext';
}

export function isMultiselectControl(
  tag: string,
  role: string,
  control: Record<string, unknown>,
  clean: UnwrappedConstraints,
  attrs: Record<string, unknown> | null = null,
): boolean {
  const resolvedAttrs = attrs ?? (isRecord(control.attributes) ? (control.attributes as Record<string, unknown>) : null);
  const ariaMulti = textOrEmpty(control['aria-multiselectable'] ?? resolvedAttrs?.['aria-multiselectable']).trim().toLowerCase();
  if (ariaMulti === 'true') return true;
  const isMultiFlag = control.multiple === true || clean.multiple === true || resolvedAttrs?.multiple === true || resolvedAttrs?.multiple === '';
  return (tag === 'select' || role === 'listbox' || role === 'combobox') && isMultiFlag;
}

export function isDownloadControl(
  tag: string,
  control: Record<string, unknown>,
  attrs: Record<string, unknown> | null = null,
): boolean {
  const resolvedAttrs = attrs ?? (isRecord(control.attributes) ? (control.attributes as Record<string, unknown>) : null);
  const inputType = String(control.input_type || control.inputType || '').trim().toLowerCase();
  if (inputType === 'download') return true;
  if (tag !== 'a') return false;
  if (control.download !== undefined && control.download !== false) return true;
  if (resolvedAttrs && Object.hasOwn(resolvedAttrs, 'download') && resolvedAttrs.download !== false) return true;
  return false;
}

function isEnumControl(
  tag: string,
  role: string,
  inputType: string,
  control: Record<string, unknown>,
  clean: UnwrappedConstraints,
): boolean {
  if (tag === 'select' || ENUM_TYPES.has(inputType) || ENUM_ROLES.has(role)) return true;
  return Array.isArray(control.options) || Array.isArray(clean.options);
}

function isFileLikeControl(inputType: string, role: string, clean: UnwrappedConstraints): boolean {
  if (inputType === 'file' || role === 'file') return true;
  return hasAnyDefinedKey(clean, ['accept', 'minSize', 'maxSize', 'maxFiles']);
}

function isDateLikeControl(inputType: string, clean: UnwrappedConstraints): boolean {
  if (DATE_INPUT_TYPES.has(inputType)) return true;
  return clean.isDateRange === true || hasAnyDefinedKey(clean, ['minDate', 'maxDate']);
}

function inferFieldControlKind(
  tag: string,
  role: string,
  inputType: string,
  blob: string,
  control: Record<string, unknown>,
  clean: UnwrappedConstraints,
  attrs: Record<string, unknown> | null,
): string {
  if (isColorControl(inputType)) return 'color';
  if (isRangeControl(inputType, role)) return 'range';
  if (isRichTextControl(control, attrs)) return 'richtext';
  if (isDownloadControl(tag, control, attrs)) return 'download';
  if (isFileLikeControl(inputType, role, clean)) return 'file';
  if (NUMBER_INPUT_TYPES.has(inputType) || role === 'spinbutton') return 'number';
  if (isDateLikeControl(inputType, clean)) return 'date';
  if (role === 'switch') return 'switch';
  if (isCheckboxControl(inputType, role)) return 'checkbox';
  if (isRadioControl(inputType, role)) return 'radio';
  if (isSearchControl(tag, role, inputType, blob)) return 'search';
  if (isMultiselectControl(tag, role, control, clean, attrs)) return 'multiselect';
  if (isEnumControl(tag, role, inputType, control, clean)) return 'enum';
  if (tag === 'textarea' || role === 'textbox' || tag === 'input' || TEXT_INPUT_TYPES.has(inputType)) return 'textbox';
  return '';
}

export interface DisplayAbuseResult {
  display_abuse: boolean;
  expected_kind: string;
  reason: string;
}

const INTERACTIVE_TAGS = new Set<string>(['input', 'select', 'textarea', 'button', 'summary', 'details']);
const INTERACTIVE_ROLES = new Set<string>([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox',
  'spinbutton', 'slider', 'checkbox', 'switch', 'radio', 'tab',
  'menuitem', 'option', 'file',
]);
const EVENT_MARKER_KEYS: readonly string[] = Object.freeze([
  'onclick', 'onchange', 'onsubmit', 'oninput', 'onkeydown', 'ondragstart',
  'has_event_listener', 'event_handlers', 'event_markers',
]);

function hasEventMarker(control: Record<string, unknown>, attrs: Record<string, unknown> | null): boolean {
  for (const key of EVENT_MARKER_KEYS) {
    const val = control[key] ?? attrs?.[key];
    if (val === true) return true;
    if (typeof val === 'string' && val.trim().length > 0) return true;
    if (Array.isArray(val) && val.length > 0) return true;
  }
  return false;
}

function isDraggableControl(control: Record<string, unknown>, attrs: Record<string, unknown> | null): boolean {
  const drag = control.draggable ?? attrs?.draggable;
  if (drag === true) return true;
  if (typeof drag === 'string' && drag.trim().toLowerCase() === 'true') return true;
  const onDragStart = control.ondragstart ?? attrs?.ondragstart;
  return Boolean(onDragStart);
}

function hasSortMarker(control: Record<string, unknown>, attrs: Record<string, unknown> | null): boolean {
  return Boolean(
    control['aria-sort']
    || control['data-sort-field']
    || attrs?.['aria-sort']
    || attrs?.['data-sort-field']
    || control.sortable === true
    || control.sortField,
  );
}

export function inferExpectedControlKind(control: unknown = {}, unwrappedConstraints: UnwrappedConstraints | null = null): string {
  if (!isRecord(control)) return '';
  const rec = control as Record<string, unknown>;
  const attrs = isRecord(rec.attributes) ? (rec.attributes as Record<string, unknown>) : null;
  const clean = unwrappedConstraints || unwrapConstraints(rec.constraints);
  const inputType = deriveInputType(rec, clean);
  const role = String(rec.role || '').trim().toLowerCase();
  const tag = String(rec.tag || '').trim().toLowerCase();
  const blob = [rec.label, rec.name, rec.field, rec.selector].filter(Boolean).join(' ');

  const fieldKind = inferFieldControlKind(tag, role, inputType, blob, rec, clean, attrs);
  if (fieldKind) return fieldKind;

  const hasSort = hasSortMarker(rec, attrs);
  if (hasSort) return 'sort';

  const hasOptions = (Array.isArray(rec.options) && rec.options.length > 0) || (Array.isArray(clean.options) && clean.options.length > 0);
  if (hasOptions) {
    return isMultiselectControl(tag, role, rec, clean, attrs) ? 'multiselect' : 'enum';
  }

  const isNativeLink = tag === 'a' && Boolean(rec.href || attrs?.href);
  const isInteractive = INTERACTIVE_TAGS.has(tag)
    || INTERACTIVE_ROLES.has(role)
    || isNativeLink
    || isDraggableControl(rec, attrs)
    || hasEventMarker(rec, attrs);
  if (isInteractive) {
    return inferActionControlKind(blob, hasSort);
  }
  return '';
}

export function detectDisplayAbuse(control: unknown = {}): DisplayAbuseResult {
  if (!isRecord(control)) {
    return { display_abuse: false, expected_kind: '', reason: '' };
  }
  const rec = control as Record<string, unknown>;
  const declaredKind = String(rec.control_kind || '').trim().toLowerCase();
  if (declaredKind !== 'display') {
    return { display_abuse: false, expected_kind: '', reason: '' };
  }
  const expected = inferExpectedControlKind(rec);
  if (!expected) {
    return { display_abuse: false, expected_kind: '', reason: '' };
  }
  const attrs = isRecord(rec.attributes) ? (rec.attributes as Record<string, unknown>) : null;
  const tag = String(rec.tag || '').trim().toLowerCase();
  const role = String(rec.role || '').trim().toLowerCase();
  const inputType = String(rec.input_type || rec.inputType || '').trim().toLowerCase();
  const clues: string[] = [];
  if (INTERACTIVE_TAGS.has(tag)) clues.push(`tag=${tag}`);
  if (INTERACTIVE_ROLES.has(role)) clues.push(`role=${role}`);
  if (inputType) clues.push(`input_type=${inputType}`);
  if (isRichTextControl(rec, attrs)) clues.push('contenteditable');
  if (isDraggableControl(rec, attrs)) clues.push('draggable');
  if (hasSortMarker(rec, attrs)) clues.push('sort_marker');
  if (isDownloadControl(tag, rec, attrs)) clues.push('download');
  if (Array.isArray(rec.options) && rec.options.length > 0) clues.push('options');
  if (hasEventMarker(rec, attrs)) clues.push('event_handler');
  const detail = clues.length ? clues.join(',') : 'interactive_element';
  return {
    display_abuse: true,
    expected_kind: expected,
    reason: `interactive element (${detail}) declared as display; expected ${expected}`,
  };
}

export function inferControlKind(control: unknown = {}, unwrappedConstraints: UnwrappedConstraints | null = null): string {
  if (!isRecord(control)) return 'action';
  const rec = control as Record<string, unknown>;
  const explicit = String(rec.control_kind || '').trim().toLowerCase();
  if (CONTROL_KIND_SET.has(explicit)) return explicit;

  const clean = unwrappedConstraints || unwrapConstraints(rec.constraints);
  const mechanismKind = inferStructuredMechanismKind(clean);
  if (mechanismKind) return mechanismKind;

  const inputType = deriveInputType(rec, clean);
  const role = String(rec.role || '').trim().toLowerCase();
  const tag = String(rec.tag || '').trim().toLowerCase();
  const blob = [rec.label, rec.name, rec.field, rec.selector].filter(Boolean).join(' ');
  const attrs = isRecord(rec.attributes) ? (rec.attributes as Record<string, unknown>) : null;

  const fieldKind = inferFieldControlKind(tag, role, inputType, blob, rec, clean, attrs);
  if (fieldKind) return fieldKind;
  return inferActionControlKind(blob, hasSortMarker(rec, attrs));
}

function readExplicitLocator(explicit: unknown): string | unknown[] | Record<string, unknown> | null {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (Array.isArray(explicit) && explicit.length > 0) return explicit;
  if (isRecord(explicit) && Object.keys(explicit as Record<string, unknown>).length > 0) return explicit as Record<string, unknown>;
  return null;
}

function normalizeLocatorScopePath(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((part) => String(part ?? '').trim()).filter(Boolean).join(' >> ');
  }
  return typeof value === 'string' ? value.trim() : '';
}

function readLocatorScope(rec: Record<string, unknown>): ControlLocatorScope {
  const framePath = normalizeLocatorScopePath(rec.frame_path);
  const frameSelector = normalizeLocatorScopePath(rec.frame_selector);
  const shadowPath = normalizeLocatorScopePath(rec.shadow_path);
  return {
    ...(framePath ? { frame_path: framePath } : {}),
    ...(frameSelector ? { frame_selector: frameSelector } : {}),
    ...(shadowPath ? { shadow_path: shadowPath } : {}),
  };
}

function attachLocatorScope(
  locator: Record<string, unknown>,
  scope: ControlLocatorScope,
): Record<string, unknown> {
  if (!scope.frame_path && !scope.frame_selector && !scope.shadow_path) return locator;
  const merged: Record<string, unknown> = { ...locator };
  if (scope.frame_path && !normalizeLocatorScopePath(merged.frame_path)) merged.frame_path = scope.frame_path;
  if (scope.frame_selector && !normalizeLocatorScopePath(merged.frame_selector)) merged.frame_selector = scope.frame_selector;
  if (scope.shadow_path && !normalizeLocatorScopePath(merged.shadow_path)) merged.shadow_path = scope.shadow_path;
  return merged;
}

export function buildControlLocator(control: unknown = {}): ControlLocator {
  if (!isRecord(control)) return {};
  const rec = control as Record<string, unknown>;
  const scope = readLocatorScope(rec);
  const explicit = readExplicitLocator(rec.locator);
  if (explicit !== null) {
    return isRecord(explicit) ? attachLocatorScope(explicit, scope) : explicit;
  }

  const clickTarget = String(rec.click_target || '').trim();
  if (clickTarget.startsWith('testid=')) return { by: 'testid', value: clickTarget.slice('testid='.length), ...scope };
  if (clickTarget.startsWith('text=')) return { by: 'text', value: clickTarget.slice('text='.length), ...scope };

  const selector = String(rec.selector || '').trim();
  const testidMatch = /^\[data-testid=["']?([^"'\]]+)["']?\]$/.exec(selector);
  if (testidMatch && testidMatch[1] !== undefined) return { by: 'testid', value: testidMatch[1], ...scope };
  if (selector) return { by: 'css', value: selector, ...scope };

  const role = String(rec.role || '').trim().toLowerCase();
  const label = String(rec.label || rec.name || '').trim();
  return role && label ? { by: 'role', role, name: label, ...scope } : {};
}

function readAriaOverrides(attrs: unknown = {}): Record<string, unknown> {
  if (!isRecord(attrs)) return {};
  const rec = attrs as Record<string, unknown>;
  const overrides: Record<string, unknown> = {};
  if (rec['aria-required'] !== undefined) overrides.required = rec['aria-required'];
  if (rec['aria-valuemin'] !== undefined) overrides.min = rec['aria-valuemin'];
  if (rec['aria-valuemax'] !== undefined) overrides.max = rec['aria-valuemax'];
  if (rec['aria-disabled'] !== undefined) overrides.disabled = rec['aria-disabled'];
  if (rec['aria-readonly'] !== undefined) overrides.readonly = rec['aria-readonly'];
  return overrides;
}

function pickFirstKnownCandidate(
  key: string,
  candidates: readonly unknown[],
  defaultSource: string,
  constraintSources: unknown,
): WrappedConstraintEntry {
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

function validateControlForExtraction(control: unknown): asserts control is Record<string, unknown> {
  if (!isRecord(control)) {
    throw new InventoryError('INVALID_CONTROL_RECORD', 'control must be a plain object');
  }
  const rec = control as Record<string, unknown>;
  if (rec.constraints !== undefined && rec.constraints !== null && !isRecord(rec.constraints)) {
    throw new InventoryError('INVALID_CONSTRAINTS', 'control.constraints must be a plain object');
  }
}

function collectKeyCandidates(
  key: string,
  derivedType: string,
  control: Record<string, unknown>,
  meta: Record<string, unknown>,
  nested: Record<string, unknown>,
  attrs: Record<string, unknown>,
): unknown[] {
  if (key === 'type') {
    return [derivedType || undefined, pickRawField(meta, key), pickRawField(nested, key), pickRawField(attrs, key)];
  }
  return [pickRawField(control, key), pickRawField(meta, key), pickRawField(nested, key), pickRawField(attrs, key)];
}

export function extractControlConstraints(control: unknown = {}, source: unknown = 'dom'): ConstraintMap {
  validateControlForExtraction(control);
  const defaultSource = normalizeConstraintSource(source, 'dom');
  const attrs: Record<string, unknown> = isRecord(control.attributes)
    ? { ...readAriaOverrides(control.attributes), ...(control.attributes as Record<string, unknown>) }
    : {};
  const meta: Record<string, unknown> = isRecord(control.constraints_meta)
    ? (control.constraints_meta as Record<string, unknown>)
    : {};
  const nested: Record<string, unknown> = isRecord(control.constraints)
    ? (control.constraints as Record<string, unknown>)
    : {};
  const sourcesMap = isRecord(control.constraint_sources) ? control.constraint_sources : null;
  const derivedType = deriveInputType(control, nested);

  const out: ConstraintMap = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    const candidates = collectKeyCandidates(key, derivedType, control, meta, nested, attrs);
    out[key] = pickFirstKnownCandidate(key, candidates, defaultSource, sourcesMap);
  }
  if (out.type?.value !== 'file' && derivedType !== 'file') {
    out.accept = { value: UNKNOWN_BOUND, source: defaultSource };
  }
  for (const key of EXTENDED_CONSTRAINT_KEYS) {
    const candidates = collectKeyCandidates(key, derivedType, control, meta, nested, attrs);
    const entry = pickFirstKnownCandidate(key, candidates, defaultSource, sourcesMap);
    if (entry.value !== UNKNOWN_BOUND) out[key] = entry;
  }
  return out;
}

function pickMergedEntry(prev: WrappedConstraintEntry | undefined, next: WrappedConstraintEntry | undefined): WrappedConstraintEntry {
  const prevKnown = Boolean(prev && prev.value !== UNKNOWN_BOUND);
  const nextKnown = Boolean(next && next.value !== UNKNOWN_BOUND);
  if (!prevKnown && !nextKnown) return next || prev || { value: UNKNOWN_BOUND, source: 'dom' };
  if (prevKnown && !nextKnown) return prev!;
  if (!prevKnown && nextKnown) return next!;
  return constraintSourceRank(next!.source) >= constraintSourceRank(prev!.source) ? next! : prev!;
}

export function mergeConstraints(existing: unknown = {}, incoming: unknown = {}): ConstraintMap {
  const left = normalizeConstraints(existing, 'dom');
  const right = normalizeConstraints(incoming, 'dom');
  const merged: ConstraintMap = {};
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

export function summarizeUnknownBounds(constraints: unknown = {}): string[] {
  const normalized = normalizeConstraints(constraints, 'dom');
  return BOUND_CONSTRAINT_KEYS.filter((key) => normalized[key]?.value === UNKNOWN_BOUND);
}
