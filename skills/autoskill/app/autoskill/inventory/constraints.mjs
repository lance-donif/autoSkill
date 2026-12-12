// Extract, normalize, and merge HTML/ARIA/framework field constraints with explicit provenance.
// Missing bounds are always recorded as 'unknown' and never fabricated.

export const UNKNOWN_BOUND = 'unknown';

export const CONSTRAINT_SOURCES = Object.freeze(['dom', 'requirement', 'source', 'observed']);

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

const SOURCE_PRIORITY = Object.freeze({
  requirement: 4,
  source: 3,
  dom: 2,
  observed: 1,
});

const BOOLEAN_KEYS = new Set(['required', 'multiple', 'disabled', 'readonly']);
const LENGTH_KEYS = new Set(['minlength', 'maxlength']);
const NUMERIC_OR_STRING_KEYS = new Set(['min', 'max', 'step']);
const MAX_OPTIONS = 30;

export function normalizeConstraintSource(source, fallback = 'dom') {
  const clean = String(source || '').trim().toLowerCase();
  return CONSTRAINT_SOURCES.includes(clean) ? clean : fallback;
}

function isWrappedEntry(raw) {
  return Boolean(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'value'));
}

function normalizeBooleanValue(value) {
  if (value === UNKNOWN_BOUND || value === null || value === undefined || value === '') return UNKNOWN_BOUND;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return UNKNOWN_BOUND;
}

function normalizeLengthValue(value) {
  if (value === UNKNOWN_BOUND || value === null || value === undefined || value === '') return UNKNOWN_BOUND;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return UNKNOWN_BOUND;
  return Math.trunc(num);
}

function normalizeBoundValue(value) {
  if (value === UNKNOWN_BOUND || value === null || value === undefined) return UNKNOWN_BOUND;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNKNOWN_BOUND;
  const text = String(value).trim();
  if (!text) return UNKNOWN_BOUND;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num)) return num;
  }
  return text;
}

function normalizeStringValue(value) {
  if (value === UNKNOWN_BOUND || value === null || value === undefined) return UNKNOWN_BOUND;
  const text = String(value).trim();
  return text || UNKNOWN_BOUND;
}

function normalizeOptionsValue(value) {
  if (value === UNKNOWN_BOUND || !Array.isArray(value) || value.length === 0) return UNKNOWN_BOUND;
  const normalized = [];
  for (const item of value) {
    if (normalized.length >= MAX_OPTIONS) break;
    if (typeof item === 'string' || typeof item === 'number') {
      const text = String(item).trim();
      if (text) normalized.push({ value: text, label: text });
    } else if (item && typeof item === 'object') {
      const val = String(item.value ?? item.label ?? '').trim();
      const label = String(item.label ?? item.text ?? item.value ?? '').trim();
      if (val || label) normalized.push({ value: val, label: label || val });
    }
  }
  return normalized.length ? normalized : UNKNOWN_BOUND;
}

function normalizeValueForKey(key, rawValue) {
  if (BOOLEAN_KEYS.has(key)) return normalizeBooleanValue(rawValue);
  if (LENGTH_KEYS.has(key)) return normalizeLengthValue(rawValue);
  if (NUMERIC_OR_STRING_KEYS.has(key)) return normalizeBoundValue(rawValue);
  if (key === 'options') return normalizeOptionsValue(rawValue);
  return normalizeStringValue(rawValue);
}

function pickRawField(raw, key) {
  if (!raw || typeof raw !== 'object') return undefined;
  if (Object.hasOwn(raw, key)) return raw[key];
  if (key === 'minlength' && Object.hasOwn(raw, 'minLength')) return raw.minLength;
  if (key === 'maxlength' && Object.hasOwn(raw, 'maxLength')) return raw.maxLength;
  if (key === 'readonly' && Object.hasOwn(raw, 'readOnly')) return raw.readOnly;
  if (key === 'type' && Object.hasOwn(raw, 'input_type')) return raw.input_type;
  return undefined;
}

export function normalizeConstraints(rawConstraints = {}, source = 'dom') {
  const defaultSource = normalizeConstraintSource(source, 'dom');
  const out = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    const raw = pickRawField(rawConstraints, key);
    if (isWrappedEntry(raw)) {
      const entrySource = normalizeConstraintSource(raw.source, defaultSource);
      out[key] = { value: normalizeValueForKey(key, raw.value), source: entrySource };
    } else {
      out[key] = { value: normalizeValueForKey(key, raw), source: defaultSource };
    }
  }
  return out;
}

function readAriaOverrides(attrs = {}) {
  if (!attrs || typeof attrs !== 'object') return {};
  const overrides = {};
  if (attrs['aria-required'] !== undefined) overrides.required = attrs['aria-required'];
  if (attrs['aria-valuemin'] !== undefined) overrides.min = attrs['aria-valuemin'];
  if (attrs['aria-valuemax'] !== undefined) overrides.max = attrs['aria-valuemax'];
  if (attrs['aria-disabled'] !== undefined) overrides.disabled = attrs['aria-disabled'];
  if (attrs['aria-readonly'] !== undefined) overrides.readonly = attrs['aria-readonly'];
  return overrides;
}

export function extractControlConstraints(control = {}, source = 'dom') {
  if (!control || typeof control !== 'object') {
    return normalizeConstraints({}, source);
  }
  const attrs = control.attributes && typeof control.attributes === 'object' ? control.attributes : {};
  const nested = control.constraints && typeof control.constraints === 'object' ? control.constraints : {};
  const mergedRaw = {
    ...readAriaOverrides(attrs),
    ...attrs,
    type: control.input_type || control.type || nested.type || attrs.type || control.tag || undefined,
    accept: control.accept ?? nested.accept ?? attrs.accept,
    multiple: control.multiple ?? nested.multiple ?? attrs.multiple,
    required: control.required ?? nested.required ?? attrs.required,
    disabled: control.disabled ?? nested.disabled ?? attrs.disabled,
    readonly: control.readonly ?? control.readOnly ?? nested.readonly ?? nested.readOnly ?? attrs.readonly,
    min: control.min ?? nested.min ?? attrs.min,
    max: control.max ?? nested.max ?? attrs.max,
    step: control.step ?? nested.step ?? attrs.step,
    minlength: control.minlength ?? control.minLength ?? nested.minlength ?? nested.minLength ?? attrs.minlength,
    maxlength: control.maxlength ?? control.maxLength ?? nested.maxlength ?? nested.maxLength ?? attrs.maxlength,
    pattern: control.pattern ?? nested.pattern ?? attrs.pattern,
    options: control.options ?? nested.options,
  };
  return normalizeConstraints(mergedRaw, source);
}

function pickMergedEntry(prev, next) {
  const prevKnown = prev && prev.value !== UNKNOWN_BOUND;
  const nextKnown = next && next.value !== UNKNOWN_BOUND;
  if (!prevKnown && !nextKnown) return next || prev || { value: UNKNOWN_BOUND, source: 'dom' };
  if (prevKnown && !nextKnown) return prev;
  if (!prevKnown && nextKnown) return next;
  const prevRank = SOURCE_PRIORITY[prev.source] || 0;
  const nextRank = SOURCE_PRIORITY[next.source] || 0;
  return nextRank >= prevRank ? next : prev;
}

export function mergeConstraints(existing = {}, incoming = {}) {
  const left = normalizeConstraints(existing, 'dom');
  const right = normalizeConstraints(incoming, 'dom');
  const merged = {};
  for (const key of ALL_CONSTRAINT_KEYS) {
    merged[key] = pickMergedEntry(left[key], right[key]);
  }
  return merged;
}

export function summarizeUnknownBounds(constraints = {}) {
  const normalized = normalizeConstraints(constraints, 'dom');
  return BOUND_CONSTRAINT_KEYS.filter((key) => normalized[key]?.value === UNKNOWN_BOUND);
}
