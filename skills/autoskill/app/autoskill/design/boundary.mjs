// Deterministic boundary value analysis (BVA) generator.
// Covers numeric (integer & decimal/step), string length, date, and quantity/file-size boundaries.
// Never fabricates unknown limits; emits explicit unknown_bound notes instead.

const UNKNOWN_TOKENS = new Set(['unknown', '?', 'tbd', 'unspecified']);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_INLINE_STRING_LEN = 4096;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function normalizeFeatureId(input) {
  const raw = typeof input === 'string'
    ? input
    : cleanText(input?.feature_id || input?.id || input?.field || input?.name || input?.label || 'CONTROL');
  const slug = raw
    .toUpperCase()
    .replace(/[^A-Z0-9.]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'CONTROL';
}

export function isUnknownBound(value) {
  if (typeof value !== 'string') return false;
  return UNKNOWN_TOKENS.has(value.trim().toLowerCase());
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && !isUnknownBound(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function decimalPlaces(num) {
  const str = String(num);
  const dot = str.indexOf('.');
  return dot < 0 ? 0 : str.length - dot - 1;
}

function roundToPrecision(value, precision) {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}

function makeUnknownNote(featureId, field, bound, source) {
  return {
    code: 'unknown_bound',
    feature_id: featureId,
    field,
    bound,
    constraint_source: source,
    message: `Bound "${bound}" for "${field}" is unknown; skipped fabricating boundary values.`,
  };
}

function buildScenario({ featureId, field, suffix, partitionKey, title, value, expected, outcome, source, meta }) {
  return {
    scenario_id: `${featureId}.BOUNDARY.${suffix}`,
    feature_id: featureId,
    method: 'boundary',
    partition_key: partitionKey,
    title,
    input: { [field]: value },
    expected,
    expect_outcome: outcome,
    priority: 'P1',
    deterministic: true,
    constraint_source: source,
    ...(meta ? { meta } : {}),
  };
}

function resolveNumericBounds(spec) {
  const minRaw = spec.min;
  const maxRaw = spec.max;
  const minUnknown = isUnknownBound(minRaw);
  const maxUnknown = isUnknownBound(maxRaw);
  const min = minUnknown ? null : toFiniteNumber(minRaw);
  const max = maxUnknown ? null : toFiniteNumber(maxRaw);
  const rawStep = toFiniteNumber(spec.step);
  const isDecimal = spec.type === 'decimal' || spec.type === 'float' || (rawStep !== null && !Number.isInteger(rawStep));
  const step = rawStep !== null && rawStep > 0 ? rawStep : (isDecimal ? 0.01 : 1);
  const precision = Math.max(decimalPlaces(step), min !== null ? decimalPlaces(min) : 0, max !== null ? decimalPlaces(max) : 0);
  return { min, max, minUnknown, maxUnknown, step, precision };
}

export function generateNumericBoundaries(spec = {}) {
  const featureId = normalizeFeatureId(spec);
  const field = cleanText(spec.field || spec.name || spec.label || featureId.toLowerCase());
  const source = cleanText(spec.constraint_source) || 'schema';
  const { min, max, minUnknown, maxUnknown, step, precision } = resolveNumericBounds(spec);
  const notes = [];
  const scenarios = [];
  const seenValues = new Set();

  if (minUnknown) notes.push(makeUnknownNote(featureId, field, 'min', source));
  if (maxUnknown) notes.push(makeUnknownNote(featureId, field, 'max', source));

  const pushPoint = (suffix, partitionKey, val, outcome, expected) => {
    const rounded = roundToPrecision(val, precision);
    const key = `${rounded}:${outcome}`;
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

  if (min !== null) {
    pushPoint('MIN_MINUS_1', 'min_minus_1', min - step, 'reject', `Reject value below minimum (${min})`);
    const minOutcome = spec.exclusiveMin ? 'reject' : 'accept';
    const minMsg = spec.exclusiveMin ? `Reject exclusive minimum (${min})` : `Accept minimum value (${min})`;
    pushPoint('MIN', 'min', min, minOutcome, minMsg);
    const minPlus = roundToPrecision(min + step, precision);
    if (max === null || minPlus < max) {
      pushPoint('MIN_PLUS_1', 'min_plus_1', minPlus, 'accept', `Accept just-above-minimum value (${minPlus})`);
    }
  }

  if (max !== null) {
    const maxMinus = roundToPrecision(max - step, precision);
    if (min === null || maxMinus > min) {
      pushPoint('MAX_MINUS_1', 'max_minus_1', maxMinus, 'accept', `Accept just-below-maximum value (${maxMinus})`);
    }
    const maxOutcome = spec.exclusiveMax ? 'reject' : 'accept';
    const maxMsg = spec.exclusiveMax ? `Reject exclusive maximum (${max})` : `Accept maximum value (${max})`;
    pushPoint('MAX', 'max', max, maxOutcome, maxMsg);
    pushPoint('MAX_PLUS_1', 'max_plus_1', max + step, 'reject', `Reject value above maximum (${max})`);
  }

  return { scenarios, notes };
}

function makeStringSample(length) {
  if (length <= 0) return '';
  if (length <= MAX_INLINE_STRING_LEN) return 'a'.repeat(length);
  return { length, fill_char: 'a', preview: 'a'.repeat(32) };
}

export function generateStringLengthBoundaries(spec = {}) {
  const featureId = normalizeFeatureId(spec);
  const field = cleanText(spec.field || spec.name || spec.label || featureId.toLowerCase());
  const source = cleanText(spec.constraint_source) || 'schema';
  const minRaw = spec.minlength ?? spec.minLength;
  const maxRaw = spec.maxlength ?? spec.maxLength;
  const minUnknown = isUnknownBound(minRaw);
  const maxUnknown = isUnknownBound(maxRaw);
  const minLen = minUnknown ? null : toFiniteNumber(minRaw);
  const maxLen = maxUnknown ? null : toFiniteNumber(maxRaw);
  const notes = [];
  const scenarios = [];
  const seenLengths = new Set();

  if (minUnknown) notes.push(makeUnknownNote(featureId, field, 'minlength', source));
  if (maxUnknown) notes.push(makeUnknownNote(featureId, field, 'maxlength', source));

  const pushLen = (suffix, partitionKey, len, outcome, expected) => {
    if (len < 0) return;
    const key = `${len}:${outcome}`;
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

  return { scenarios, notes };
}

function shiftIsoDate(isoDate, deltaDays) {
  const match = ISO_DATE_RE.exec(cleanText(isoDate));
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day + deltaDays));
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function generateDateBoundaries(spec = {}) {
  const featureId = normalizeFeatureId(spec);
  const field = cleanText(spec.field || spec.name || spec.label || featureId.toLowerCase());
  const source = cleanText(spec.constraint_source) || 'schema';
  const minRaw = spec.minDate ?? spec.min;
  const maxRaw = spec.maxDate ?? spec.max;
  const minUnknown = isUnknownBound(minRaw);
  const maxUnknown = isUnknownBound(maxRaw);
  const notes = [];
  const scenarios = [];
  const seen = new Set();

  if (minUnknown) notes.push(makeUnknownNote(featureId, field, 'minDate', source));
  if (maxUnknown) notes.push(makeUnknownNote(featureId, field, 'maxDate', source));

  const pushDate = (suffix, partitionKey, value, outcome, expected) => {
    if (!value) return;
    const key = `${value}:${outcome}`;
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

  if (!minUnknown && typeof minRaw === 'string' && ISO_DATE_RE.test(minRaw.trim())) {
    const exact = minRaw.trim();
    pushDate('DATE_MIN_MINUS_1', 'date_min_minus_1', shiftIsoDate(exact, -1), 'reject', `Reject date before minimum (${exact})`);
    pushDate('DATE_MIN', 'date_min', exact, 'accept', `Accept minimum date (${exact})`);
    const plusOne = shiftIsoDate(exact, 1);
    if (typeof maxRaw !== 'string' || !ISO_DATE_RE.test(maxRaw.trim()) || plusOne < maxRaw.trim()) {
      pushDate('DATE_MIN_PLUS_1', 'date_min_plus_1', plusOne, 'accept', `Accept date just after minimum (${plusOne})`);
    }
  }

  if (!maxUnknown && typeof maxRaw === 'string' && ISO_DATE_RE.test(maxRaw.trim())) {
    const exact = maxRaw.trim();
    const minusOne = shiftIsoDate(exact, -1);
    if (typeof minRaw !== 'string' || !ISO_DATE_RE.test(minRaw.trim()) || minusOne > minRaw.trim()) {
      pushDate('DATE_MAX_MINUS_1', 'date_max_minus_1', minusOne, 'accept', `Accept date just before maximum (${minusOne})`);
    }
    pushDate('DATE_MAX', 'date_max', exact, 'accept', `Accept maximum date (${exact})`);
    pushDate('DATE_MAX_PLUS_1', 'date_max_plus_1', shiftIsoDate(exact, 1), 'reject', `Reject date after maximum (${exact})`);
  }

  return { scenarios, notes };
}

export function generateFileSizeBoundaries(spec = {}) {
  const featureId = normalizeFeatureId(spec);
  const field = cleanText(spec.field || spec.name || spec.label || 'file');
  const source = cleanText(spec.constraint_source) || 'dom';
  const minRaw = spec.minSize ?? spec.min_size_bytes;
  const maxRaw = spec.maxSize ?? spec.max_size_bytes;
  const maxFilesRaw = spec.maxFiles ?? spec.max_files;
  const notes = [];
  const scenarios = [];

  if (isUnknownBound(minRaw)) notes.push(makeUnknownNote(featureId, field, 'minSize', source));
  if (isUnknownBound(maxRaw)) notes.push(makeUnknownNote(featureId, field, 'maxSize', source));
  if (isUnknownBound(maxFilesRaw)) notes.push(makeUnknownNote(featureId, field, 'maxFiles', source));

  const minBytes = isUnknownBound(minRaw) ? null : toFiniteNumber(minRaw);
  const maxBytes = isUnknownBound(maxRaw) ? null : toFiniteNumber(maxRaw);
  const maxFiles = isUnknownBound(maxFilesRaw) ? null : toFiniteNumber(maxFilesRaw);

  scenarios.push(buildScenario({
    featureId,
    field,
    suffix: 'FILE_SIZE_ZERO',
    partitionKey: 'file_size_zero',
    title: `${field} 0-byte empty file`,
    value: { size_bytes: 0, filename: 'empty.txt' },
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
      value: { size_bytes: minBytes - 1, filename: 'under_min.bin' },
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
      value: { size_bytes: minBytes, filename: 'exact_min.bin' },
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
      value: { size_bytes: maxBytes, filename: 'exact_max.bin' },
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
      value: { size_bytes: maxBytes + 1, filename: 'oversize.bin' },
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

function detectBoundaryKind(control) {
  const type = cleanText(control.type || control.inputType || control.dataType).toLowerCase();
  const role = cleanText(control.role).toLowerCase();
  if (type === 'file' || control.accept !== undefined || control.maxSize !== undefined || control.max_size_bytes !== undefined) {
    return 'file';
  }
  if (type === 'date' || type === 'datetime' || type === 'datetime-local' || control.minDate !== undefined || control.maxDate !== undefined) {
    return 'date';
  }
  if (type === 'number' || type === 'integer' || type === 'decimal' || type === 'float' || type === 'quantity' || type === 'range' || role === 'spinbutton' || role === 'slider') {
    return 'numeric';
  }
  if (control.minlength !== undefined || control.maxlength !== undefined || control.minLength !== undefined || control.maxLength !== undefined) {
    return 'string_length';
  }
  if (control.min !== undefined || control.max !== undefined) {
    if (typeof control.min === 'string' && ISO_DATE_RE.test(control.min.trim())) return 'date';
    if (typeof control.max === 'string' && ISO_DATE_RE.test(control.max.trim())) return 'date';
    return 'numeric';
  }
  return null;
}

function normalizeBoundaryControl(control) {
  const c = isRecord(control.constraints) ? control.constraints : {};
  const merged = { ...c, ...control };
  if (!merged.type && merged.input_type) merged.type = merged.input_type;
  return merged;
}

export function generateBoundaryScenarios(control) {
  if (!isRecord(control)) return { scenarios: [], notes: [] };
  const normalized = normalizeBoundaryControl(control);
  const kind = detectBoundaryKind(normalized);
  if (kind === 'numeric') return generateNumericBoundaries(normalized);
  if (kind === 'string_length') return generateStringLengthBoundaries(normalized);
  if (kind === 'date') return generateDateBoundaries(normalized);
  if (kind === 'file') return generateFileSizeBoundaries(normalized);
  return { scenarios: [], notes: [] };
}
