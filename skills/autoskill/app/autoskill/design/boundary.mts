// Deterministic boundary value analysis (BVA) and unified control constraint unwrapper.
// Covers numeric (integer & decimal/step), string length, date/datetime/date-range, file-size, and pagination boundaries.
// Never fabricates unknown limits; unwraps { value, source } envelopes and emits explicit unknown_bound notes.

const UNKNOWN_TOKENS = new Set(['unknown', '?', 'tbd', 'unspecified', '未知', '待确认']);
const ISO_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:([T\s])(\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?))?$/;
const BYTE_SIZE_RE = /^(\d+(?:\.\d+)?)\s*(b|bytes?|kb|k|mb|m|gb|g)?$/i;
const DATE_RANGE_HINT_RE = /(?:区间|范围|起止|开始.*结束|date[-_\s]*range|period)/i;
const SEARCH_HINT_RE = /(?:^(?:搜索|查询|检索|search)\b|搜索关键词|请输入.*(?:搜索|查询|关键词)|search\s*(?:input|box|keyword))/i;
const FILTER_HINT_RE = /(?:筛选|过滤|(?:^|\b|[\s_-])filter(?:$|\b|[\s_-]))/i;
const SORT_HINT_RE = /(?:排序|\bsort(?:ing|_by|_order)?\b|升序|降序)/i;
const PAGINATION_HINT_RE = /(?:上一页|下一页|首页|末页|尾页|跳至|分页|翻页|页码|每页条数|\b(?:prev(?:ious)?|next)\s*page\b|\bpagination\b|\bpager\b|\bpage[-_]?size\b)/i;
const PAGE_SIZE_SELECT_RE = /(?:每页条数|条\/页|\bpage[-_\s]*size\b)/i;
const MAX_INLINE_STRING_LEN = 4096;
const TEXTBOX_INPUT_TYPES = new Set(['text', 'password', 'email', 'url', 'tel']);

export type ControlDesignKind =
  | 'textbox'
  | 'number'
  | 'date'
  | 'enum'
  | 'switch'
  | 'search'
  | 'filter'
  | 'sort'
  | 'pagination'
  | 'file'
  | 'state_transition'
  | 'permission';

export type DesignMethod =
  | 'boundary'
  | 'equivalence'
  | 'decision_table'
  | 'state_transition'
  | 'pairwise';

export type ExpectOutcome = 'accept' | 'reject';
export type DesignPriority = 'P0' | 'P1' | 'P2';

export interface DesignOption {
  value: string;
  label: string;
}

export interface UnwrappedConstraint {
  value: unknown;
  source: string;
  isUnknown: boolean;
}

export interface UnknownBoundNote {
  code: 'unknown_bound';
  feature_id: string;
  field: string;
  bound: string;
  constraint_source: string;
  message: string;
  [key: string]: unknown;
}

export interface DesignScenario {
  scenario_id: string;
  feature_id: string;
  method: DesignMethod | string;
  partition_key: string;
  title: string;
  input: unknown;
  expected: string;
  expect_outcome: ExpectOutcome;
  priority: DesignPriority | string;
  deterministic?: boolean;
  constraint_source?: string;
  meta?: Record<string, unknown>;
  risk_score?: number;
  risk_reasons?: string[];
  [key: string]: unknown;
}

export interface GenerationResult {
  scenarios: DesignScenario[];
  notes: UnknownBoundNote[];
}

export interface NormalizedDesignControl {
  __normalized_design_control: true;
  feature_id: string;
  raw_feature_id: string;
  control_id: string;
  page_id: string;
  module: string;
  field: string;
  label: string;
  name: string;
  title: string;
  selector: string;
  tag: string;
  role: string;
  control_kind: string;
  input_type: string;
  type: string;
  constraint_source: string;
  in_global_nav: boolean;
  in_dialog: boolean;
  dialog_label: string;
  required: boolean | undefined;
  multiple: boolean | undefined;
  disabled: boolean | undefined;
  readonly: boolean | undefined;
  clearable: boolean | undefined;
  exclusiveMin: boolean;
  exclusiveMax: boolean;
  min: unknown;
  max: unknown;
  step: unknown;
  minlength: unknown;
  maxlength: unknown;
  minDate: unknown;
  maxDate: unknown;
  isDateRange: boolean;
  startDateField: string;
  endDateField: string;
  accept: string | undefined;
  minSize: unknown;
  maxSize: unknown;
  maxFiles: unknown;
  pattern: string | undefined;
  options: DesignOption[] | undefined;
  defaultValue: unknown;
  valid_sample: unknown;
  sortable: boolean | undefined;
  sortField: string;
  pageSizeOptions: DesignOption[] | undefined;
  pageSize: number | null;
  totalItems: number | null;
  totalPages: number | null;
  maxPageUnknown: boolean;
  filters: unknown[] | undefined;
  parameters: unknown[] | undefined;
  criticalRules: unknown[] | undefined;
  states: unknown[] | undefined;
  transitions: unknown[] | undefined;
  initial_state: string;
  invalid_transitions: unknown[] | undefined;
  permissions: unknown;
  roles: unknown;
  allowed_roles: unknown[] | undefined;
  readonly_roles: unknown[] | undefined;
  denied_roles: unknown[] | undefined;
  [key: string]: unknown;
}

const EXPLICIT_KIND_MAP = new Map<string, ControlDesignKind>([
  ['textbox', 'textbox'],
  ['text', 'textbox'],
  ['email', 'textbox'],
  ['url', 'textbox'],
  ['tel', 'textbox'],
  ['password', 'textbox'],
  ['textarea', 'textbox'],
  ['number', 'number'],
  ['numeric', 'number'],
  ['integer', 'number'],
  ['decimal', 'number'],
  ['float', 'number'],
  ['quantity', 'number'],
  ['spinbutton', 'number'],
  ['date', 'date'],
  ['datetime', 'date'],
  ['datetime-local', 'date'],
  ['date_range', 'date'],
  ['daterange', 'date'],
  ['enum', 'enum'],
  ['select', 'enum'],
  ['radio', 'enum'],
  ['combobox', 'enum'],
  ['listbox', 'enum'],
  ['switch', 'switch'],
  ['checkbox', 'switch'],
  ['toggle', 'switch'],
  ['boolean', 'switch'],
  ['search', 'search'],
  ['searchbox', 'search'],
  ['filter', 'filter'],
  ['sort', 'sort'],
  ['pagination', 'pagination'],
  ['file', 'file'],
  ['upload', 'file'],
  ['state_transition', 'state_transition'],
  ['permission', 'permission'],
  ['permissions', 'permission'],
  ['roles', 'permission'],
  ['rbac', 'permission'],
  ['permission_gate', 'permission'],
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function cleanText(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeFeatureId(input: unknown): string {
  const raw = typeof input === 'string'
    ? input
    : isRecord(input)
      ? cleanText(input.feature_id || input.id || input.field || input.name || input.label || 'CONTROL')
      : 'CONTROL';
  const slug = raw
    .toUpperCase()
    .replace(/[^\p{L}\p{N}.]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'CONTROL';
}

export function isUnknownBound(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return UNKNOWN_TOKENS.has(value.trim().toLowerCase());
}

function isWrappedConstraintEntry(entry: unknown): entry is { value: unknown; source?: unknown } {
  if (!isRecord(entry) || !Object.hasOwn(entry, 'value')) return false;
  return Object.hasOwn(entry, 'source') || !Object.hasOwn(entry, 'label');
}

export function unwrapConstraint(rawEntry: unknown, fallbackSource = 'dom'): UnwrappedConstraint {
  if (isWrappedConstraintEntry(rawEntry)) {
    const source = cleanText(rawEntry.source) || fallbackSource;
    const inner = rawEntry.value;
    if (inner === null || inner === undefined || inner === '' || isUnknownBound(inner)) {
      return { value: undefined, source, isUnknown: isUnknownBound(inner) };
    }
    return { value: inner, source, isUnknown: false };
  }
  if (rawEntry === null || rawEntry === undefined || rawEntry === '') {
    return { value: undefined, source: fallbackSource, isUnknown: false };
  }
  if (isUnknownBound(rawEntry)) {
    return { value: undefined, source: fallbackSource, isUnknown: true };
  }
  return { value: rawEntry, source: fallbackSource, isUnknown: false };
}

export function unwrapConstraintValue(rawEntry: unknown): unknown {
  return unwrapConstraint(rawEntry).value;
}

function coerceBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw;
  if (raw === 1 || raw === '1' || raw === 'true') return true;
  if (raw === 0 || raw === '0' || raw === 'false') return false;
  return undefined;
}

export function toFiniteNumber(value: unknown): number | null {
  const unwrapped = unwrapConstraintValue(value);
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) return unwrapped;
  if (typeof unwrapped === 'string' && unwrapped.trim() !== '' && !isUnknownBound(unwrapped)) {
    const parsed = Number(unwrapped);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function parseByteSize(raw: unknown): number | null {
  const unwrapped = unwrapConstraintValue(raw);
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped) && unwrapped >= 0) {
    return Math.trunc(unwrapped);
  }
  if (typeof unwrapped !== 'string') return null;
  const match = BYTE_SIZE_RE.exec(unwrapped.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount < 0) return null;
  const unit = (match[2] || 'b').toLowerCase();
  if (unit === 'gb' || unit === 'g') return Math.round(amount * 1024 * 1024 * 1024);
  if (unit === 'mb' || unit === 'm') return Math.round(amount * 1024 * 1024);
  if (unit === 'kb' || unit === 'k') return Math.round(amount * 1024);
  return Math.round(amount);
}

function normalizeSingleOptionItem(item: unknown): DesignOption | null {
  if (isRecord(item)) {
    const rawVal = item.value ?? item.label ?? item.text;
    if (rawVal === undefined || rawVal === null || cleanText(rawVal) === '') return null;
    const valStr = String(rawVal).trim();
    const labelStr = cleanText(item.label ?? item.text ?? valStr) || valStr;
    return { value: valStr, label: labelStr };
  }
  if (item === undefined || item === null || cleanText(item) === '') return null;
  const text = String(item).trim();
  return { value: text, label: text };
}

export function normalizeOptionsList(rawOptions: unknown): DesignOption[] | undefined {
  const unwrapped = unwrapConstraintValue(rawOptions);
  if (!Array.isArray(unwrapped) || unwrapped.length === 0) return undefined;
  const normalized: DesignOption[] = [];
  for (const item of unwrapped) {
    const parsed = normalizeSingleOptionItem(item);
    if (parsed) normalized.push(parsed);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function probeObjectKey(holder: Record<string, unknown>, key: string, fallbackSource: string): UnwrappedConstraint | null {
  if (!Object.hasOwn(holder, key)) return null;
  return unwrapConstraint(holder[key], fallbackSource);
}

function pickFromControlAndConstraints(
  rawControl: Record<string, unknown>,
  constraints: Record<string, unknown>,
  keys: string[],
  fallbackSource: string,
): UnwrappedConstraint {
  let unknownHit: UnwrappedConstraint | null = null;
  for (const key of keys) {
    for (const holder of [rawControl, constraints]) {
      const res = probeObjectKey(holder, key, fallbackSource);
      if (!res) continue;
      if (res.value !== undefined) return res;
      if (res.isUnknown && !unknownHit) unknownHit = res;
    }
  }
  return unknownHit || { value: undefined, source: fallbackSource, isUnknown: false };
}

const SOURCE_RANK = new Map<string, number>([['requirement', 4], ['source', 3], ['dom', 2], ['observed', 1]]);

function pickHighestRankedSource(sourcesObj: unknown): string {
  if (!isRecord(sourcesObj)) return '';
  let best = '';
  let bestRank = 0;
  for (const raw of Object.values(sourcesObj)) {
    const src = cleanText(raw).toLowerCase();
    const rank = SOURCE_RANK.get(src) || 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = src;
    }
  }
  return best;
}

function resolveDefaultSource(rawControl: Record<string, unknown>, constraints: Record<string, unknown>): string {
  const direct = cleanText(rawControl.constraint_source);
  if (direct) return direct;
  const fromMap = pickHighestRankedSource(rawControl.constraint_sources);
  if (fromMap) return fromMap;
  if (typeof constraints.source === 'string' && cleanText(constraints.source)) {
    return cleanText(constraints.source);
  }
  for (const val of Object.values(constraints)) {
    if (isWrappedConstraintEntry(val) && cleanText(val.source)) {
      return cleanText(val.source);
    }
  }
  return cleanText(rawControl.source) || 'dom';
}

function resolveInputType(
  rawControl: Record<string, unknown>,
  constraints: Record<string, unknown>,
  fallbackSource: string,
): string {
  const explicitInput = pickFromControlAndConstraints(rawControl, constraints, ['input_type', 'inputType', 'dataType'], fallbackSource).value;
  const rawType = pickFromControlAndConstraints(rawControl, constraints, ['type'], fallbackSource).value;
  const inputStr = cleanText(explicitInput).toLowerCase();
  const typeStr = cleanText(rawType).toLowerCase();
  if (inputStr && inputStr !== 'input') return inputStr;
  if (typeStr && typeStr !== 'input') return typeStr;
  return inputStr || typeStr;
}

function normalizeAcceptString(rawAccept: unknown): string | undefined {
  if (typeof rawAccept !== 'string') return undefined;
  const trimmed = cleanText(rawAccept);
  if (!trimmed || isUnknownBound(trimmed)) return undefined;
  return trimmed;
}

function normalizeNonEmptyArray(rawVal: unknown): unknown[] | undefined {
  return Array.isArray(rawVal) && rawVal.length > 0 ? rawVal : undefined;
}

function detectDateRangeFlag(
  rangeFlag: boolean | undefined,
  controlKind: string,
  startDateField: string,
  endDateField: string,
  inputType: string,
  textBlob: string,
): boolean {
  if (rangeFlag || controlKind === 'date_range' || controlKind === 'daterange') return true;
  if (startDateField || endDateField) return true;
  return (inputType.startsWith('date') || controlKind === 'date') && DATE_RANGE_HINT_RE.test(textBlob);
}

function isNormalizedDesignControl(value: Record<string, unknown>): value is NormalizedDesignControl {
  return value.__normalized_design_control === true;
}

export function normalizeDesignControl(rawControl: unknown): NormalizedDesignControl | null {
  if (!isRecord(rawControl)) return null;
  if (isNormalizedDesignControl(rawControl)) return rawControl;

  const constraints = isRecord(rawControl.constraints) ? rawControl.constraints : {};
  const source = resolveDefaultSource(rawControl, constraints);
  const pick = (...keys: string[]): UnwrappedConstraint => pickFromControlAndConstraints(rawControl, constraints, keys, source);

  const featureId = normalizeFeatureId(rawControl);
  const label = cleanText(pick('label').value);
  const name = cleanText(pick('name').value);
  const field = cleanText(pick('field').value || name || label || featureId.toLowerCase());
  const tag = cleanText(pick('tag').value).toLowerCase();
  const role = cleanText(pick('role').value).toLowerCase();
  const controlKind = cleanText(pick('control_kind').value).toLowerCase();
  const inputType = resolveInputType(rawControl, constraints, source);
  const accept = normalizeAcceptString(pick('accept').value);
  const patternVal = pick('pattern').value;
  const pattern = typeof patternVal === 'string' && cleanText(patternVal) && !isUnknownBound(patternVal)
    ? cleanText(patternVal)
    : undefined;
  const options = normalizeOptionsList(pick('options').value);

  const startDateField = cleanText(pick('startDateField', 'start_date_field', 'start_field').value);
  const endDateField = cleanText(pick('endDateField', 'end_date_field', 'end_field').value);
  const rangeFlag = coerceBoolean(pick('isDateRange', 'is_date_range', 'date_range', 'is_range').value);
  const isDateRange = detectDateRangeFlag(rangeFlag, controlKind, startDateField, endDateField, inputType, `${label} ${name} ${field}`);

  return {
    __normalized_design_control: true,
    feature_id: featureId,
    raw_feature_id: cleanText(rawControl.feature_id || rawControl.id),
    control_id: cleanText(rawControl.control_id),
    page_id: cleanText(rawControl.page_id),
    module: cleanText(rawControl.module),
    field,
    label,
    name,
    title: cleanText(pick('title').value),
    selector: cleanText(rawControl.selector),
    tag,
    role,
    control_kind: controlKind,
    input_type: inputType,
    type: inputType || cleanText(pick('type').value).toLowerCase(),
    constraint_source: source,
    in_global_nav: Boolean(rawControl.in_global_nav),
    in_dialog: Boolean(rawControl.in_dialog),
    dialog_label: cleanText(rawControl.dialog_label),
    required: coerceBoolean(pick('required').value),
    multiple: coerceBoolean(pick('multiple').value),
    disabled: coerceBoolean(pick('disabled').value),
    readonly: coerceBoolean(pick('readonly', 'readOnly').value),
    clearable: coerceBoolean(pick('clearable').value),
    exclusiveMin: Boolean(pick('exclusiveMin', 'exclusive_min').value),
    exclusiveMax: Boolean(pick('exclusiveMax', 'exclusive_max').value),
    min: pick('min').value,
    max: pick('max').value,
    step: pick('step').value,
    minlength: pick('minlength', 'minLength', 'min_length').value,
    maxlength: pick('maxlength', 'maxLength', 'max_length').value,
    minDate: pick('minDate', 'min_date').value,
    maxDate: pick('maxDate', 'max_date').value,
    isDateRange,
    startDateField: startDateField || 'start_date',
    endDateField: endDateField || 'end_date',
    accept,
    minSize: pick('minSize', 'min_size', 'min_size_bytes').value,
    maxSize: pick('maxSize', 'max_size', 'max_size_bytes').value,
    maxFiles: pick('maxFiles', 'max_files').value,
    pattern,
    options,
    defaultValue: pick('defaultValue', 'default_value', 'default').value,
    valid_sample: pick('valid_sample', 'validSample').value,
    sortable: coerceBoolean(pick('sortable').value),
    sortField: cleanText(pick('sortField', 'sort_field', 'sortBy', 'sort_by').value),
    pageSizeOptions: normalizeOptionsList(pick('pageSizeOptions', 'page_size_options').value),
    pageSize: toFiniteNumber(pick('pageSize', 'page_size').value),
    totalItems: toFiniteNumber(pick('totalItems', 'total_items').value),
    totalPages: toFiniteNumber(pick('totalPages', 'total_pages', 'maxPage', 'max_page').value),
    maxPageUnknown: pick('totalPages', 'total_pages', 'maxPage', 'max_page').isUnknown,
    filters: normalizeNonEmptyArray(pick('filters').value),
    parameters: normalizeNonEmptyArray(pick('parameters').value),
    criticalRules: normalizeNonEmptyArray(pick('criticalRules', 'critical_rules').value),
    states: normalizeNonEmptyArray(pick('states').value),
    transitions: normalizeNonEmptyArray(pick('transitions').value),
    initial_state: cleanText(pick('initial_state', 'initialState').value),
    invalid_transitions: normalizeNonEmptyArray(pick('invalid_transitions', 'invalidTransitions').value),
    permissions: pick('permissions').value,
    roles: pick('roles').value,
    allowed_roles: normalizeNonEmptyArray(pick('allowed_roles', 'allowedRoles').value),
    readonly_roles: normalizeNonEmptyArray(pick('readonly_roles', 'readonlyRoles').value),
    denied_roles: normalizeNonEmptyArray(pick('denied_roles', 'deniedRoles').value),
  };
}

function isNonEmptyCollection(val: unknown): boolean {
  if (Array.isArray(val)) return val.length > 0;
  if (isRecord(val)) return Object.keys(val).length > 0;
  return false;
}

export function hasKnownPermissionRules(rawControl: unknown): boolean {
  const ctrl = normalizeDesignControl(rawControl);
  if (!ctrl) return false;
  if (ctrl.allowed_roles || ctrl.readonly_roles || ctrl.denied_roles) return true;
  return isNonEmptyCollection(ctrl.permissions) || isNonEmptyCollection(ctrl.roles);
}

function isFileControl(ctrl: NormalizedDesignControl): boolean {
  if (ctrl.input_type === 'file' || ctrl.role === 'file') return true;
  if (typeof ctrl.accept === 'string' && ctrl.accept.length > 0) return true;
  return ctrl.maxSize !== undefined || ctrl.minSize !== undefined || ctrl.maxFiles !== undefined;
}

function isSwitchControl(ctrl: NormalizedDesignControl): boolean {
  return ['checkbox', 'switch', 'boolean'].includes(ctrl.input_type)
    || ctrl.role === 'switch'
    || ctrl.role === 'checkbox';
}

function isDateValue(val: unknown): val is string {
  return typeof val === 'string' && ISO_DATE_TIME_RE.test(val.trim());
}

function isDateControl(ctrl: NormalizedDesignControl): boolean {
  if (['date', 'datetime', 'datetime-local'].includes(ctrl.input_type)) return true;
  if (ctrl.minDate !== undefined || ctrl.maxDate !== undefined || ctrl.isDateRange) return true;
  return isDateValue(ctrl.min) || isDateValue(ctrl.max);
}

function isNumberControl(ctrl: NormalizedDesignControl): boolean {
  if (['number', 'integer', 'decimal', 'float', 'quantity', 'range'].includes(ctrl.input_type)) return true;
  if (ctrl.role === 'spinbutton' || ctrl.role === 'slider') return true;
  return toFiniteNumber(ctrl.min) !== null || toFiniteNumber(ctrl.max) !== null || toFiniteNumber(ctrl.step) !== null;
}

function isEnumControl(ctrl: NormalizedDesignControl): boolean {
  if (ctrl.tag === 'select' || ['select', 'radio'].includes(ctrl.input_type)) return true;
  if (['combobox', 'listbox', 'radiogroup', 'radio'].includes(ctrl.role)) return true;
  return Boolean(ctrl.options);
}

function isNonInputActionElement(ctrl: NormalizedDesignControl): boolean {
  const nonInputTypes = new Set(['button', 'submit', 'reset', 'hidden', 'image']);
  if (nonInputTypes.has(ctrl.input_type)) return true;
  if (['button', 'a', 'nav'].includes(ctrl.tag) && ctrl.role !== 'textbox' && ctrl.role !== 'combobox') return true;
  return ['button', 'link', 'tab', 'menuitem'].includes(ctrl.role);
}

function isPaginationControl(ctrl: NormalizedDesignControl, blob: string): boolean {
  if (ctrl.role === 'pagination' || ctrl.pageSizeOptions || ctrl.totalPages !== null || ctrl.pageSize !== null) {
    return true;
  }
  if (ctrl.role === 'link' || ctrl.tag === 'a') {
    return /^(?:(?:prev(?:ious)?|next)\s*page|上一页|下一页|首页|末页|尾页)$/i.test(ctrl.label);
  }
  return PAGINATION_HINT_RE.test(blob) && !['textbox', 'spinbutton'].includes(ctrl.role);
}

function isSortControl(ctrl: NormalizedDesignControl, blob: string): boolean {
  if (ctrl.sortable === true || ctrl.sortField) return true;
  return SORT_HINT_RE.test(blob) && (ctrl.role === 'columnheader' || ctrl.role === 'button' || !ctrl.tag);
}

function detectSpecializedListKind(ctrl: NormalizedDesignControl, blob: string): ControlDesignKind | null {
  if (isPaginationControl(ctrl, blob)) return 'pagination';
  if (isSortControl(ctrl, blob)) return 'sort';
  if (ctrl.input_type === 'search' || ctrl.role === 'searchbox') return 'search';
  if (!isNonInputActionElement(ctrl) && SEARCH_HINT_RE.test(blob) && !ctrl.options && ctrl.tag !== 'select') return 'search';
  if (ctrl.filters) return 'filter';
  if (FILTER_HINT_RE.test(blob) && (ctrl.options || ctrl.parameters || ctrl.tag === 'select' || !ctrl.tag)) {
    return 'filter';
  }
  return null;
}

function isTextboxControl(ctrl: NormalizedDesignControl): boolean {
  if (ctrl.tag === 'textarea' || ctrl.tag === 'input' || ctrl.role === 'textbox') return true;
  if (ctrl.control_kind === 'input') return true;
  if (TEXTBOX_INPUT_TYPES.has(ctrl.input_type)) return true;
  return ctrl.minlength !== undefined || ctrl.maxlength !== undefined || ctrl.pattern !== undefined || ctrl.required === true;
}

function refineExplicitEnumKind(mappedKind: ControlDesignKind, blob: string): ControlDesignKind {
  if (mappedKind !== 'enum') return mappedKind;
  if (PAGE_SIZE_SELECT_RE.test(blob)) return 'pagination';
  if (FILTER_HINT_RE.test(blob)) return 'filter';
  return 'enum';
}

export function detectControlDesignKind(rawControl: unknown): ControlDesignKind | null {
  const ctrl = normalizeDesignControl(rawControl);
  if (!ctrl) return null;

  const blob = `${ctrl.label} ${ctrl.name} ${ctrl.title} ${ctrl.field}`.trim();
  const explicitKind = ctrl.control_kind ? EXPLICIT_KIND_MAP.get(ctrl.control_kind) : undefined;
  if (explicitKind) {
    return refineExplicitEnumKind(explicitKind, blob);
  }
  if (ctrl.transitions) return 'state_transition';
  if (isFileControl(ctrl)) return 'file';
  if (isSwitchControl(ctrl)) return 'switch';

  const listKind = detectSpecializedListKind(ctrl, blob);
  if (listKind) return listKind;

  if (isDateControl(ctrl)) return 'date';
  if (isNumberControl(ctrl)) return 'number';
  if (isEnumControl(ctrl)) return 'enum';
  if (isNonInputActionElement(ctrl)) {
    return hasKnownPermissionRules(ctrl) ? 'permission' : null;
  }
  if (isTextboxControl(ctrl)) return 'textbox';
  return hasKnownPermissionRules(ctrl) ? 'permission' : null;
}

function decimalPlaces(num: number): number {
  const str = String(num);
  const dot = str.indexOf('.');
  return dot < 0 ? 0 : str.length - dot - 1;
}

function roundToPrecision(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

export function makeUnknownNote(featureId: string, field: string, bound: string, source: string): UnknownBoundNote {
  return {
    code: 'unknown_bound',
    feature_id: featureId,
    field,
    bound,
    constraint_source: source,
    message: `Bound "${bound}" for "${field}" is unknown; skipped fabricating boundary values.`,
  };
}

interface BuildScenarioInput {
  featureId: string;
  field: string;
  suffix: string;
  partitionKey: string;
  title: string;
  value?: unknown;
  expected: string;
  outcome: ExpectOutcome;
  source: string;
  meta?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
}

function buildScenario({ featureId, field, suffix, partitionKey, title, value, expected, outcome, source, meta, rawInput }: BuildScenarioInput): DesignScenario {
  return {
    scenario_id: `${featureId}.BOUNDARY.${suffix}`,
    feature_id: featureId,
    method: 'boundary',
    partition_key: partitionKey,
    title,
    input: rawInput || { [field]: value },
    expected,
    expect_outcome: outcome,
    priority: 'P1',
    deterministic: true,
    constraint_source: source,
    ...(meta ? { meta } : {}),
  };
}

function resolveNumericBounds(ctrl: NormalizedDesignControl): { min: number | null; max: number | null; step: number; precision: number } {
  const min = toFiniteNumber(ctrl.min);
  const max = toFiniteNumber(ctrl.max);
  const rawStep = toFiniteNumber(ctrl.step);
  const isDecimal = ctrl.input_type === 'decimal'
    || ctrl.input_type === 'float'
    || (rawStep !== null && !Number.isInteger(rawStep))
    || (min !== null && !Number.isInteger(min))
    || (max !== null && !Number.isInteger(max));
  const step = rawStep !== null && rawStep > 0 ? rawStep : (isDecimal ? 0.01 : 1);
  const precision = Math.max(decimalPlaces(step), min !== null ? decimalPlaces(min) : 0, max !== null ? decimalPlaces(max) : 0);
  return { min, max, step, precision };
}

type PushNumericPointFn = (suffix: string, partitionKey: string, val: number, outcome: ExpectOutcome, expected: string) => void;

function appendMinNumericPoints(
  pushPoint: PushNumericPointFn,
  ctrl: NormalizedDesignControl,
  min: number,
  max: number | null,
  step: number,
  precision: number,
): void {
  pushPoint('MIN_MINUS_1', 'min_minus_1', min - step, 'reject', `Reject value below minimum (${min})`);
  const minOutcome: ExpectOutcome = ctrl.exclusiveMin ? 'reject' : 'accept';
  const minMsg = ctrl.exclusiveMin ? `Reject exclusive minimum (${min})` : `Accept minimum value (${min})`;
  pushPoint('MIN', 'min', min, minOutcome, minMsg);
  const minPlus = roundToPrecision(min + step, precision);
  if (max === null || minPlus < max) {
    pushPoint('MIN_PLUS_1', 'min_plus_1', minPlus, 'accept', `Accept just-above-minimum value (${minPlus})`);
  }
}

function appendMaxNumericPoints(
  pushPoint: PushNumericPointFn,
  ctrl: NormalizedDesignControl,
  min: number | null,
  max: number,
  step: number,
  precision: number,
): void {
  const maxMinus = roundToPrecision(max - step, precision);
  if (min === null || maxMinus > min) {
    pushPoint('MAX_MINUS_1', 'max_minus_1', maxMinus, 'accept', `Accept just-below-maximum value (${maxMinus})`);
  }
  const maxOutcome: ExpectOutcome = ctrl.exclusiveMax ? 'reject' : 'accept';
  const maxMsg = ctrl.exclusiveMax ? `Reject exclusive maximum (${max})` : `Accept maximum value (${max})`;
  pushPoint('MAX', 'max', max, maxOutcome, maxMsg);
  pushPoint('MAX_PLUS_1', 'max_plus_1', max + step, 'reject', `Reject value above maximum (${max})`);
}

export function generateNumericBoundaries(rawSpec: unknown = {}): GenerationResult {
  const ctrl = normalizeDesignControl(rawSpec);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const { min, max, step, precision } = resolveNumericBounds(ctrl);
  const notes: UnknownBoundNote[] = [];
  const scenarios: DesignScenario[] = [];
  const seenValues = new Set<string>();

  if (min === null) notes.push(makeUnknownNote(featureId, field, 'min', source));
  if (max === null) notes.push(makeUnknownNote(featureId, field, 'max', source));

  const pushPoint: PushNumericPointFn = (suffix, partitionKey, val, outcome, expected) => {
    const rounded = roundToPrecision(val, precision);
    const key = `${suffix}:${rounded}:${outcome}`;
    if (seenValues.has(key)) return;
    seenValues.add(key);
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix,
      partitionKey,
      title: `${field} boundary ${partitionKey} (${rounded})`,
      value: rounded,
      expected,
      outcome,
      source,
    }));
  };

  if (min !== null) appendMinNumericPoints(pushPoint, ctrl, min, max, step, precision);
  if (max !== null) appendMaxNumericPoints(pushPoint, ctrl, min, max, step, precision);
  return { scenarios, notes };
}

function makeStringSample(length: number): string | { fill_char: string; length: number; preview: string } {
  if (length <= 0) return '';
  if (length <= MAX_INLINE_STRING_LEN) return 'a'.repeat(length);
  return { fill_char: 'a', length, preview: 'a'.repeat(32) };
}

export function generateStringLengthBoundaries(rawSpec: unknown = {}): GenerationResult {
  const ctrl = normalizeDesignControl(rawSpec);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const minLen = toFiniteNumber(ctrl.minlength);
  const maxLen = toFiniteNumber(ctrl.maxlength);
  const notes: UnknownBoundNote[] = [];
  const scenarios: DesignScenario[] = [];
  const seenLengths = new Set<string>();

  if (maxLen === null) {
    notes.push(makeUnknownNote(featureId, field, 'maxlength', source));
  }

  const pushLen = (suffix: string, partitionKey: string, len: number, outcome: ExpectOutcome, expected: string): void => {
    if (len < 0) return;
    const key = `${suffix}:${len}:${outcome}`;
    if (seenLengths.has(key)) return;
    seenLengths.add(key);
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix,
      partitionKey,
      title: `${field} length ${len} (${partitionKey})`,
      value: makeStringSample(len),
      expected,
      outcome,
      source,
      meta: { length: len },
    }));
  };

  if (minLen !== null && minLen >= 0) {
    if (minLen > 0) {
      pushLen('LENGTH_MIN_MINUS_1', 'length_min_minus_1', minLen - 1, 'reject', `Reject string shorter than minlength (${minLen})`);
    }
    pushLen('LENGTH_MIN', 'length_min', minLen, 'accept', `Accept string at minlength (${minLen})`);
    if (maxLen === null || minLen + 1 < maxLen) {
      pushLen('LENGTH_MIN_PLUS_1', 'length_min_plus_1', minLen + 1, 'accept', `Accept string just above minlength (${minLen + 1})`);
    }
  }

  if (maxLen !== null && maxLen >= 0) {
    if (maxLen > 0 && (minLen === null || maxLen - 1 > minLen)) {
      pushLen('LENGTH_MAX_MINUS_1', 'length_max_minus_1', maxLen - 1, 'accept', `Accept string just below maxlength (${maxLen - 1})`);
    }
    pushLen('LENGTH_MAX', 'length_max', maxLen, 'accept', `Accept string at maxlength (${maxLen})`);
    pushLen('LENGTH_MAX_PLUS_1', 'length_max_plus_1', maxLen + 1, 'reject', `Reject string exceeding maxlength (${maxLen})`);
  }

  if (minLen === null && maxLen === null) {
    if (ctrl.pattern) {
      scenarios.push(buildScenario({
        featureId,
        field,
        suffix: 'INVALID_PATTERN',
        partitionKey: 'invalid_pattern',
        title: `${field} pattern boundary invalid input`,
        value: '!@#$__INVALID_PATTERN__',
        expected: `Reject input violating pattern /${ctrl.pattern}/`,
        outcome: 'reject',
        source,
      }));
    } else {
      pushLen('EMPTY', 'empty', 0, ctrl.required ? 'reject' : 'accept', ctrl.required ? 'Reject empty input value' : 'Accept empty optional input value');
      pushLen('MAX_LEN', 'max_len', 255, 'accept', 'Accept baseline long string input (length 255)');
    }
  }

  return { scenarios, notes };
}

export function shiftIsoDateOrDateTime(isoValue: unknown, deltaDays: number): string | null {
  const match = ISO_DATE_TIME_RE.exec(cleanText(isoValue));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const sep = match[4] || '';
  const timePart = match[5] || '';
  const date = new Date(Date.UTC(year, month, day + deltaDays));
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return timePart ? `${y}-${m}-${d}${sep}${timePart}` : `${y}-${m}-${d}`;
}

export interface DateOrderSpec {
  featureId: string;
  startField: string;
  endField: string;
  baseDate: unknown;
  source: string;
}

export function buildDateOrderScenarios({ featureId, startField, endField, baseDate, source }: DateOrderSpec): DesignScenario[] {
  const anchor = isDateValue(baseDate) ? cleanText(baseDate) : '2026-06-15';
  const nextDay = shiftIsoDateOrDateTime(anchor, 1) || '2026-06-16';
  return [
    buildScenario({
      featureId,
      field: startField,
      suffix: 'DATE_ORDER_EQUAL',
      partitionKey: 'date_order_equal',
      title: `${startField} equals ${endField} (${anchor})`,
      rawInput: { [endField]: anchor, [startField]: anchor },
      expected: `Accept date range when ${startField} equals ${endField}`,
      outcome: 'accept',
      source,
    }),
    buildScenario({
      featureId,
      field: startField,
      suffix: 'DATE_ORDER_VALID',
      partitionKey: 'date_order_valid',
      title: `${startField} (${anchor}) before ${endField} (${nextDay})`,
      rawInput: { [endField]: nextDay, [startField]: anchor },
      expected: `Accept date range when ${startField} <= ${endField}`,
      outcome: 'accept',
      source,
    }),
    buildScenario({
      featureId,
      field: startField,
      suffix: 'DATE_ORDER_REVERSED',
      partitionKey: 'date_order_reversed',
      title: `${startField} (${nextDay}) after ${endField} (${anchor})`,
      rawInput: { [endField]: anchor, [startField]: nextDay },
      expected: `Reject date range when ${startField} > ${endField}`,
      outcome: 'reject',
      source,
    }),
  ];
}

type PushDateFn = (suffix: string, partitionKey: string, value: string | null, outcome: ExpectOutcome, expected: string) => void;

function appendKnownDateBounds(pushDate: PushDateFn, minExact: string | null, maxExact: string | null): void {
  if (minExact) {
    pushDate('DATE_MIN_MINUS_1', 'date_min_minus_1', shiftIsoDateOrDateTime(minExact, -1), 'reject', `Reject date before minimum (${minExact})`);
    pushDate('DATE_MIN', 'date_min', minExact, 'accept', `Accept minimum date (${minExact})`);
    const plusOne = shiftIsoDateOrDateTime(minExact, 1);
    if (!maxExact || (plusOne !== null && plusOne <= maxExact)) {
      pushDate('DATE_MIN_PLUS_1', 'date_min_plus_1', plusOne, 'accept', `Accept date one day after minimum (${plusOne})`);
    }
  }
  if (maxExact) {
    const minusOne = shiftIsoDateOrDateTime(maxExact, -1);
    if (!minExact || (minusOne !== null && minusOne >= minExact)) {
      pushDate('DATE_MAX_MINUS_1', 'date_max_minus_1', minusOne, 'accept', `Accept date one day before maximum (${minusOne})`);
    }
    pushDate('DATE_MAX', 'date_max', maxExact, 'accept', `Accept maximum date (${maxExact})`);
    pushDate('DATE_MAX_PLUS_1', 'date_max_plus_1', shiftIsoDateOrDateTime(maxExact, 1), 'reject', `Reject date after maximum (${maxExact})`);
  }
}

export function generateDateBoundaries(rawSpec: unknown = {}): GenerationResult {
  const ctrl = normalizeDesignControl(rawSpec);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const minRaw = ctrl.minDate ?? ctrl.min;
  const maxRaw = ctrl.maxDate ?? ctrl.max;
  const minExact = isDateValue(minRaw) ? cleanText(minRaw) : null;
  const maxExact = isDateValue(maxRaw) ? cleanText(maxRaw) : null;
  const notes: UnknownBoundNote[] = [];
  const scenarios: DesignScenario[] = [];
  const seen = new Set<string>();

  if (!minExact) notes.push(makeUnknownNote(featureId, field, 'minDate', source));
  if (!maxExact) notes.push(makeUnknownNote(featureId, field, 'maxDate', source));

  const pushDate: PushDateFn = (suffix, partitionKey, value, outcome, expected) => {
    if (!value) return;
    const key = `${suffix}:${value}:${outcome}`;
    if (seen.has(key)) return;
    seen.add(key);
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix,
      partitionKey,
      title: `${field} date ${value} (${partitionKey})`,
      value,
      expected,
      outcome,
      source,
    }));
  };

  appendKnownDateBounds(pushDate, minExact, maxExact);

  if (ctrl.isDateRange) {
    const fallbackAnchor = ctrl.input_type === 'datetime-local' ? '2026-06-15T09:00' : '2026-06-15';
    const baseDate = minExact || maxExact || fallbackAnchor;
    const rangeScenarios = buildDateOrderScenarios({
      featureId,
      startField: ctrl.startDateField || 'start_date',
      endField: ctrl.endDateField || 'end_date',
      baseDate,
      source,
    });
    scenarios.push(...rangeScenarios);
  }

  return { scenarios, notes };
}

export function generateFileSizeBoundaries(rawSpec: unknown = {}): GenerationResult {
  const ctrl = normalizeDesignControl(rawSpec);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const minBytes = parseByteSize(ctrl.minSize);
  const maxBytes = parseByteSize(ctrl.maxSize);
  const maxFiles = toFiniteNumber(ctrl.maxFiles);
  const notes: UnknownBoundNote[] = [];
  const scenarios: DesignScenario[] = [];

  if (maxBytes === null) {
    notes.push(makeUnknownNote(featureId, field, 'maxSize', source));
  }

  scenarios.push(buildScenario({
    featureId,
    field,
    suffix: 'FILE_SIZE_ZERO',
    partitionKey: 'file_size_zero',
    title: `${field} 0-byte empty file`,
    value: { filename: 'empty.txt', size_bytes: 0 },
    expected: 'Reject 0-byte empty file upload',
    outcome: 'reject',
    source,
  }));

  if (minBytes !== null && minBytes > 0) {
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_SIZE_MIN_MINUS_1',
      partitionKey: 'file_size_min_minus_1',
      title: `${field} below minimum size (${minBytes - 1} bytes)`,
      value: { filename: 'under_min.bin', size_bytes: minBytes - 1 },
      expected: `Reject file smaller than minimum size (${minBytes} bytes)`,
      outcome: 'reject',
      source,
    }));
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_SIZE_MIN',
      partitionKey: 'file_size_min',
      title: `${field} at minimum size (${minBytes} bytes)`,
      value: { filename: 'exact_min.bin', size_bytes: minBytes },
      expected: `Accept file at minimum size (${minBytes} bytes)`,
      outcome: 'accept',
      source,
    }));
  }

  if (maxBytes !== null && maxBytes > 0) {
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_SIZE_MAX',
      partitionKey: 'file_size_max',
      title: `${field} at maximum size (${maxBytes} bytes)`,
      value: { filename: 'exact_max.bin', size_bytes: maxBytes },
      expected: `Accept file at maximum size (${maxBytes} bytes)`,
      outcome: 'accept',
      source,
    }));
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_SIZE_MAX_PLUS_1',
      partitionKey: 'file_size_max_plus_1',
      title: `${field} exceeding maximum size (${maxBytes + 1} bytes)`,
      value: { filename: 'oversize.bin', size_bytes: maxBytes + 1 },
      expected: `Reject file exceeding maximum size (${maxBytes} bytes)`,
      outcome: 'reject',
      source,
    }));
  }

  if (maxFiles !== null && maxFiles > 0) {
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_COUNT_MAX',
      partitionKey: 'file_count_max',
      title: `${field} at maximum file count (${maxFiles})`,
      value: { file_count: maxFiles },
      expected: `Accept ${maxFiles} uploaded file(s)`,
      outcome: 'accept',
      source,
    }));
    scenarios.push(buildScenario({
      featureId,
      field,
      suffix: 'FILE_COUNT_MAX_PLUS_1',
      partitionKey: 'file_count_max_plus_1',
      title: `${field} exceeding maximum file count (${maxFiles + 1})`,
      value: { file_count: maxFiles + 1 },
      expected: `Reject upload exceeding maximum count (${maxFiles})`,
      outcome: 'reject',
      source,
    }));
  }

  return { scenarios, notes };
}

function resolveMaxPage(ctrl: NormalizedDesignControl): number | null {
  if (ctrl.totalPages !== null && ctrl.totalPages >= 1) return Math.trunc(ctrl.totalPages);
  if (ctrl.totalItems !== null && ctrl.pageSize !== null && ctrl.pageSize > 0) {
    return Math.max(1, Math.ceil(ctrl.totalItems / ctrl.pageSize));
  }
  return null;
}

export function generatePaginationBoundaries(rawSpec: unknown = {}): GenerationResult {
  const ctrl = normalizeDesignControl(rawSpec);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const maxPage = resolveMaxPage(ctrl);
  const notes: UnknownBoundNote[] = [];
  if (maxPage === null && ctrl.maxPageUnknown) {
    notes.push(makeUnknownNote(featureId, field, 'totalPages', source));
  }

  const sizeSource = ctrl.pageSizeOptions || ctrl.options;
  const sizeValues = sizeSource ? sizeSource.map((o) => Number(o.value) || o.value) : null;
  const targetSize = sizeValues && sizeValues.length > 0 ? sizeValues[sizeValues.length - 1] : 'next_available_page_size';

  const scenarios: DesignScenario[] = [
    buildScenario({
      featureId,
      field,
      suffix: 'PAGE_FIRST',
      partitionKey: 'page_first',
      title: `${field} first page (page=1)`,
      value: { page: 1 },
      expected: 'Render first page data with previous-page button disabled at lower boundary',
      outcome: 'accept',
      source,
    }),
    buildScenario({
      featureId,
      field,
      suffix: 'PAGE_LAST',
      partitionKey: 'page_last',
      title: `${field} last page (page=${maxPage ?? 'last'})`,
      value: { page: maxPage ?? 'last' },
      expected: 'Render last page data with next-page button disabled at upper boundary',
      outcome: 'accept',
      source,
    }),
    buildScenario({
      featureId,
      field,
      suffix: 'PAGE_SIZE_SWITCH',
      partitionKey: 'page_size_switch',
      title: `${field} switch page capacity (${targetSize})`,
      value: { action: 'change_page_size', page_size: targetSize },
      expected: 'Recalculate total pages and clamp current page within valid range after pageSize change',
      outcome: 'accept',
      source,
    }),
    buildScenario({
      featureId,
      field,
      suffix: 'PAGE_OUT_OF_RANGE_LOW',
      partitionKey: 'page_out_of_range_low',
      title: `${field} invalid lower out-of-range page (page=0)`,
      value: { page: 0 },
      expected: 'Reject or prevent jumping to non-positive page number (page <= 0)',
      outcome: 'reject',
      source,
    }),
    buildScenario({
      featureId,
      field,
      suffix: 'PAGE_OUT_OF_RANGE_HIGH',
      partitionKey: 'page_out_of_range_high',
      title: `${field} invalid upper out-of-range page (page=${maxPage !== null ? maxPage + 1 : 'last_plus_1'})`,
      value: { page: maxPage !== null ? maxPage + 1 : 'last_plus_1' },
      expected: 'Reject or clamp out-of-bounds page number exceeding last page',
      outcome: 'reject',
      source,
    }),
  ];

  return { scenarios, notes };
}

export function generateBoundaryScenarios(rawControl: unknown): GenerationResult {
  const ctrl = normalizeDesignControl(rawControl);
  if (!ctrl) return { scenarios: [], notes: [] };
  const kind = detectControlDesignKind(ctrl);
  if (kind === 'number') return generateNumericBoundaries(ctrl);
  if (kind === 'textbox' || kind === 'search') return generateStringLengthBoundaries(ctrl);
  if (kind === 'date') return generateDateBoundaries(ctrl);
  if (kind === 'file') return generateFileSizeBoundaries(ctrl);
  if (kind === 'pagination') return generatePaginationBoundaries(ctrl);
  return { scenarios: [], notes: [] };
}
