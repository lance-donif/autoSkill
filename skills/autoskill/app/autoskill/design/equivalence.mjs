// Deterministic equivalence partitioning generator.
// Produces valid and invalid equivalence classes for numeric, text, email, url, pattern, select, boolean, date, and file controls.

import { isUnknownBound, normalizeFeatureId } from './boundary.mjs';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && !isUnknownBound(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function buildEqScenario({ featureId, field, suffix, partitionKey, title, value, expected, outcome, source }) {
  return {
    scenario_id: `${featureId}.EQUIVALENCE.${suffix}`,
    feature_id: featureId,
    method: 'equivalence',
    partition_key: partitionKey,
    title,
    input: { [field]: value },
    expected,
    expect_outcome: outcome,
    priority: outcome === 'reject' ? 'P1' : 'P1',
    deterministic: true,
    constraint_source: source,
  };
}

function computeNumericMidpoint(min, max, isInteger) {
  if (min !== null && max !== null) {
    const rawMid = (min + max) / 2;
    if (!isInteger) return Math.round(rawMid * 100) / 100;
    const rounded = Math.round(rawMid);
    if (rounded > min && rounded < max) return rounded;
    return min;
  }
  if (min !== null) return isInteger ? Math.floor(min) + 10 : Math.round((min + 10) * 100) / 100;
  if (max !== null) return isInteger ? Math.ceil(max) - 10 : Math.round((max - 10) * 100) / 100;
  return 10;
}

function generateNumericEquivalence(control, featureId, field, source) {
  const scenarios = [];
  const notes = [];
  const type = cleanText(control.type || control.inputType || control.dataType).toLowerCase();
  const rawStep = toFiniteNumber(control.step);
  const isInteger = type === 'integer' || type === 'quantity' || (type !== 'decimal' && type !== 'float' && (rawStep === null || Number.isInteger(rawStep)));
  const min = isUnknownBound(control.min) ? null : toFiniteNumber(control.min);
  const max = isUnknownBound(control.max) ? null : toFiniteNumber(control.max);

  if (isUnknownBound(control.min) || isUnknownBound(control.max)) {
    notes.push({
      code: 'unknown_bound',
      feature_id: featureId,
      field,
      bound: isUnknownBound(control.min) ? 'min' : 'max',
      constraint_source: source,
      message: `Numeric range for "${field}" has an unknown bound; representative valid value chosen conservatively.`,
    });
  }

  const validValue = computeNumericMidpoint(min, max, isInteger);
  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'VALID_MID',
    partitionKey: 'valid_mid',
    title: `${field} valid representative value (${validValue})`,
    value: validValue,
    expected: `Accept valid ${isInteger ? 'integer' : 'numeric'} value (${validValue})`,
    outcome: 'accept',
    source,
  }));

  if (isInteger) {
    const decimalVal = (min !== null && max !== null && min + 1.5 < max) ? min + 1.5 : 1.5;
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'INVALID_DECIMAL',
      partitionKey: 'invalid_decimal',
      title: `${field} invalid decimal (${decimalVal})`,
      value: decimalVal,
      expected: 'Reject non-integer decimal input',
      outcome: 'reject',
      source,
    }));
  }

  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'INVALID_NON_NUMERIC',
    partitionKey: 'invalid_non_numeric',
    title: `${field} invalid non-numeric ('abc')`,
    value: 'abc',
    expected: 'Reject non-numeric text input',
    outcome: 'reject',
    source,
  }));

  return { scenarios, notes };
}

function generateEmailEquivalence(featureId, field, source) {
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'VALID_EMAIL',
        partitionKey: 'valid_email',
        title: `${field} valid email format`,
        value: 'mock-user@example.test',
        expected: 'Accept well-formed email address',
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_EMAIL_FORMAT',
        partitionKey: 'invalid_email_format',
        title: `${field} invalid email without @`,
        value: 'invalid-email-format',
        expected: 'Reject malformed email address',
        outcome: 'reject',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_EMAIL_DOMAIN',
        partitionKey: 'invalid_email_domain',
        title: `${field} invalid email missing domain`,
        value: 'user@',
        expected: 'Reject email missing domain part',
        outcome: 'reject',
        source,
      }),
    ],
    notes: [],
  };
}

function generateUrlEquivalence(featureId, field, source) {
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'VALID_URL',
        partitionKey: 'valid_url',
        title: `${field} valid HTTPS URL`,
        value: 'https://example.com/resource',
        expected: 'Accept valid HTTPS URL',
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_URL_FORMAT',
        partitionKey: 'invalid_url_format',
        title: `${field} invalid URL string`,
        value: 'not-a-valid-url',
        expected: 'Reject malformed URL',
        outcome: 'reject',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_URL_SCHEME',
        partitionKey: 'invalid_url_scheme',
        title: `${field} disallowed URL scheme`,
        value: 'javascript:alert(1)',
        expected: 'Reject unsafe URL scheme',
        outcome: 'reject',
        source,
      }),
    ],
    notes: [],
  };
}

function pickAcceptedExtension(accept) {
  const tokens = cleanText(accept).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  for (const tok of tokens) {
    if (tok.startsWith('.')) return tok;
    if (tok === 'image/*' || tok === 'image/png') return '.png';
    if (tok === 'image/jpeg' || tok === 'image/jpg') return '.jpg';
    if (tok === 'application/pdf') return '.pdf';
    if (tok === 'text/csv') return '.csv';
    if (tok === 'text/plain') return '.txt';
  }
  return '.png';
}

function pickRejectedExtension(accept) {
  const lower = cleanText(accept).toLowerCase();
  if (!lower.includes('.exe')) return '.exe';
  if (!lower.includes('.bat')) return '.bat';
  return '.unsupported';
}

function generateFileEquivalence(control, featureId, field, source) {
  const accept = cleanText(control.accept || '*');
  const validExt = pickAcceptedExtension(accept);
  const invalidExt = pickRejectedExtension(accept);
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'VALID_FILE_TYPE',
        partitionKey: 'valid_file_type',
        title: `${field} valid file type (${validExt})`,
        value: { filename: `sample${validExt}`, size_bytes: 1024 },
        expected: `Accept supported file type (${validExt})`,
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_FILE_TYPE',
        partitionKey: 'invalid_file_type',
        title: `${field} unsupported file type (${invalidExt})`,
        value: { filename: `invalid${invalidExt}`, size_bytes: 1024 },
        expected: `Reject unsupported file type (${invalidExt})`,
        outcome: 'reject',
        source,
      }),
    ],
    notes: [],
  };
}

function generateSelectEquivalence(control, featureId, field, source) {
  const rawOptions = Array.isArray(control.options) ? control.options : [];
  const options = rawOptions.map((opt) => (isRecord(opt) ? (opt.value ?? opt.label) : opt)).filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const scenarios = [];
  if (options.length > 0) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_OPTION',
      partitionKey: 'valid_option',
      title: `${field} valid option (${options[0]})`,
      value: options[0],
      expected: `Accept valid option "${options[0]}"`,
      outcome: 'accept',
      source,
    }));
  }
  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'INVALID_OPTION',
    partitionKey: 'invalid_option',
    title: `${field} invalid option outside allowed set`,
    value: '__INVALID_OPTION__',
    expected: 'Reject option not in allowed enum list',
    outcome: 'reject',
    source,
  }));
  return { scenarios, notes: [] };
}

function generateDateEquivalence(control, featureId, field, source) {
  const minStr = cleanText(control.minDate ?? control.min);
  const maxStr = cleanText(control.maxDate ?? control.max);
  let validDate = '2026-06-15';
  if (ISO_DATE_RE.test(minStr) && ISO_DATE_RE.test(maxStr)) {
    const start = Date.parse(`${minStr}T00:00:00Z`);
    const end = Date.parse(`${maxStr}T00:00:00Z`);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      validDate = new Date(Math.floor((start + end) / 2)).toISOString().slice(0, 10);
    }
  } else if (ISO_DATE_RE.test(minStr)) {
    validDate = minStr;
  } else if (ISO_DATE_RE.test(maxStr)) {
    validDate = maxStr;
  }
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'VALID_DATE',
        partitionKey: 'valid_date',
        title: `${field} valid ISO date (${validDate})`,
        value: validDate,
        expected: `Accept valid date (${validDate})`,
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'INVALID_DATE_FORMAT',
        partitionKey: 'invalid_date_format',
        title: `${field} invalid date format`,
        value: '2026-13-45',
        expected: 'Reject invalid calendar date',
        outcome: 'reject',
        source,
      }),
    ],
    notes: [],
  };
}

function generateTextAndRequiredEquivalence(control, featureId, field, source) {
  const scenarios = [];
  const minLen = toFiniteNumber(control.minlength ?? control.minLength);
  const maxLen = toFiniteNumber(control.maxlength ?? control.maxLength);
  let sample = cleanText(control.valid_sample) || 'valid_sample_text';
  if (minLen !== null && sample.length < minLen) {
    sample = sample.padEnd(minLen, 'x');
  }
  if (maxLen !== null && maxLen > 0 && sample.length > maxLen) {
    sample = sample.slice(0, maxLen);
  }

  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'VALID_TEXT',
    partitionKey: 'valid_text',
    title: `${field} valid text input`,
    value: sample,
    expected: 'Accept valid text input',
    outcome: 'accept',
    source,
  }));

  if (control.pattern) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'INVALID_PATTERN',
      partitionKey: 'invalid_pattern',
      title: `${field} non-matching pattern input`,
      value: '!@#$__INVALID_PATTERN__',
      expected: `Reject input violating pattern /${control.pattern}/`,
      outcome: 'reject',
      source,
    }));
  }

  return { scenarios, notes: [] };
}

function appendRequiredScenarios(scenarios, control, featureId, field, source) {
  if (!control.required) return;
  const type = cleanText(control.type || control.inputType || control.dataType).toLowerCase();
  if (type === 'checkbox' || type === 'boolean' || control.role === 'checkbox' || control.role === 'switch') {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_UNCHECKED',
      partitionKey: 'required_unchecked',
      title: `${field} required toggle unchecked`,
      value: false,
      expected: 'Reject submission when required toggle is unchecked',
      outcome: 'reject',
      source,
    }));
    return;
  }
  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'REQUIRED_EMPTY',
    partitionKey: 'required_empty',
    title: `${field} required empty string`,
    value: '',
    expected: 'Reject empty value for required field',
    outcome: 'reject',
    source,
  }));
  if (type !== 'file' && type !== 'select') {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_WHITESPACE',
      partitionKey: 'required_whitespace',
      title: `${field} required whitespace-only input`,
      value: '   ',
      expected: 'Reject whitespace-only value for required field',
      outcome: 'reject',
      source,
    }));
  }
}

function classifyControlType(control) {
  const type = cleanText(control.type || control.inputType || control.dataType).toLowerCase();
  const tag = cleanText(control.tag).toLowerCase();
  const role = cleanText(control.role).toLowerCase();
  if (type === 'file' || control.accept !== undefined) return 'file';
  if (type === 'email') return 'email';
  if (type === 'url') return 'url';
  if (type === 'date' || type === 'datetime' || type === 'datetime-local') return 'date';
  if (type === 'number' || type === 'integer' || type === 'decimal' || type === 'float' || type === 'quantity' || role === 'spinbutton') return 'numeric';
  if (tag === 'select' || type === 'select' || role === 'combobox' || role === 'listbox' || Array.isArray(control.options)) return 'select';
  if (tag === 'input' || tag === 'textarea' || role === 'textbox' || type === 'text' || type === 'password' || control.required || control.pattern) return 'text';
  return null;
}

export function generateEquivalenceScenarios(rawControl) {
  if (!isRecord(rawControl)) return { scenarios: [], notes: [] };
  const c = isRecord(rawControl.constraints) ? rawControl.constraints : {};
  const control = { ...c, ...rawControl };
  if (!control.type && control.input_type) control.type = control.input_type;
  const kind = classifyControlType(control);
  if (!kind) return { scenarios: [], notes: [] };

  const featureId = normalizeFeatureId(control);
  const field = cleanText(control.field || control.name || control.label || featureId.toLowerCase());
  const source = cleanText(control.constraint_source) || 'schema';

  let result = { scenarios: [], notes: [] };
  if (kind === 'numeric') result = generateNumericEquivalence(control, featureId, field, source);
  else if (kind === 'email') result = generateEmailEquivalence(featureId, field, source);
  else if (kind === 'url') result = generateUrlEquivalence(featureId, field, source);
  else if (kind === 'file') result = generateFileEquivalence(control, featureId, field, source);
  else if (kind === 'select') result = generateSelectEquivalence(control, featureId, field, source);
  else if (kind === 'date') result = generateDateEquivalence(control, featureId, field, source);
  else if (kind === 'text') result = generateTextAndRequiredEquivalence(control, featureId, field, source);

  appendRequiredScenarios(result.scenarios, control, featureId, field, source);
  return result;
}
