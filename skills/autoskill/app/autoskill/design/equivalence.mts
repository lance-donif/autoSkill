// Deterministic equivalence partitioning and known-rule permission scenario generator.
// Covers all 12 control mechanisms without fabricating unknown bounds or role rules.

import {
  cleanText,
  detectControlDesignKind,
  hasKnownPermissionRules,
  isRecord,
  makeUnknownNote,
  normalizeDesignControl,
  normalizeOptionsList,
  toFiniteNumber,
} from './boundary.mts';
import type {
  DesignMethod,
  DesignOption,
  DesignScenario,
  ExpectOutcome,
  GenerationResult,
  NormalizedDesignControl,
  UnknownBoundNote,
} from './boundary.mts';

const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})/;

interface BuildEqScenarioInput {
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
  method?: DesignMethod;
}

interface FilterDimension {
  name: string;
  options: DesignOption[];
}

interface RoleRule {
  role: string;
  visible: boolean;
  writable: boolean;
}

function upperSlug(value: unknown): string {
  return cleanText(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'ITEM';
}

function buildEqScenario({ featureId, field, suffix, partitionKey, title, value, expected, outcome, source, meta, rawInput, method = 'equivalence' }: BuildEqScenarioInput): DesignScenario {
  const tag = method === 'decision_table' ? 'DECISION_TABLE' : 'EQUIVALENCE';
  return {
    scenario_id: `${featureId}.${tag}.${suffix}`,
    feature_id: featureId,
    method,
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

export function computeNumericMidpoint(min: number | null, max: number | null, isInteger: boolean): number {
  if (min !== null && max !== null) {
    const rawMid = (min + max) / 2;
    if (!isInteger) return Math.round(rawMid * 100) / 100;
    const rounded = Math.round(rawMid);
    if (rounded >= min && rounded <= max) return rounded;
    return min;
  }
  if (min !== null) return isInteger ? Math.floor(min) + 10 : Math.round((min + 10) * 100) / 100;
  if (max !== null) return isInteger ? Math.ceil(max) - 10 : Math.round((max - 10) * 100) / 100;
  return 10;
}

function isIntegerNumericControl(ctrl: NormalizedDesignControl, min: number | null, max: number | null): boolean {
  const type = ctrl.input_type;
  if (type === 'decimal' || type === 'float') return false;
  if (type === 'integer' || type === 'quantity') return true;
  const rawStep = toFiniteNumber(ctrl.step);
  if (rawStep !== null && !Number.isInteger(rawStep)) return false;
  if (min !== null && !Number.isInteger(min)) return false;
  if (max !== null && !Number.isInteger(max)) return false;
  return true;
}

function pickInvalidDecimalSample(min: number | null, max: number | null): number {
  if ((min === null || min <= 1.5) && (max === null || max >= 1.5)) return 1.5;
  if (min !== null) return min + 0.5;
  if (max !== null) return max - 0.5;
  return 1.5;
}

function appendEmptyAndWhitespaceScenarios(
  scenarios: DesignScenario[],
  ctrl: NormalizedDesignControl,
  { includeWhitespace = true, rejectOptionalWhitespace = false }: { includeWhitespace?: boolean; rejectOptionalWhitespace?: boolean } = {},
): void {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  if (ctrl.required) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_EMPTY',
      partitionKey: 'required_empty',
      title: `${field} required empty value`,
      value: '',
      expected: 'Reject empty value for required field',
      outcome: 'reject',
      source,
    }));
    if (includeWhitespace) {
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
    return;
  }

  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'OPTIONAL_EMPTY',
    partitionKey: 'optional_empty',
    title: `${field} optional empty value`,
    value: '',
    expected: 'Accept empty value when field is optional',
    outcome: 'accept',
    source,
  }));

  if (includeWhitespace) {
    const wsOutcome: ExpectOutcome = rejectOptionalWhitespace ? 'reject' : 'accept';
    const wsExpected = rejectOptionalWhitespace
      ? 'Reject whitespace-only input violating format or minimum length constraint'
      : 'Trim or accept whitespace-only input on optional text field';
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'WHITESPACE_ONLY',
      partitionKey: 'whitespace_only',
      title: `${field} whitespace-only input`,
      value: '   ',
      expected: wsExpected,
      outcome: wsOutcome,
      source,
    }));
  }
}

function generateNumericEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const min = toFiniteNumber(ctrl.min);
  const max = toFiniteNumber(ctrl.max);
  const isInteger = isIntegerNumericControl(ctrl, min, max);
  const validValue = computeNumericMidpoint(min, max, isInteger);
  const scenarios: DesignScenario[] = [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_MID',
      partitionKey: 'valid_mid',
      title: `${field} valid representative value (${validValue})`,
      value: validValue,
      expected: `Accept valid ${isInteger ? 'integer' : 'numeric'} value (${validValue})`,
      outcome: 'accept',
      source,
    }),
  ];

  if (isInteger) {
    const decimalVal = pickInvalidDecimalSample(min, max);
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

  appendEmptyAndWhitespaceScenarios(scenarios, ctrl, { includeWhitespace: Boolean(ctrl.required) });
  return { scenarios, notes: [] };
}

function buildEmailFormatScenarios(featureId: string, field: string, source: string): DesignScenario[] {
  return [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_EMAIL',
      partitionKey: 'valid_email',
      title: `${field} valid email format`,
      value: 'mock-user@autoskill.test',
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
      value: 'mock-user@',
      expected: 'Reject email missing domain part',
      outcome: 'reject',
      source,
    }),
  ];
}

function buildUrlFormatScenarios(featureId: string, field: string, source: string): DesignScenario[] {
  return [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_URL',
      partitionKey: 'valid_url',
      title: `${field} valid HTTPS URL`,
      value: 'https://app.autoskill.test/resource',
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
  ];
}

function buildTelFormatScenarios(featureId: string, field: string, source: string): DesignScenario[] {
  return [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_TEL',
      partitionKey: 'valid_tel',
      title: `${field} valid phone number format`,
      value: '13800138000',
      expected: 'Accept well-formed phone number',
      outcome: 'accept',
      source,
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'INVALID_TEL_FORMAT',
      partitionKey: 'invalid_tel_format',
      title: `${field} invalid alphabetic phone number`,
      value: 'tel-abc-invalid',
      expected: 'Reject malformed phone number input',
      outcome: 'reject',
      source,
    }),
  ];
}

function buildPlainTextSample(ctrl: NormalizedDesignControl): string {
  const minLen = toFiniteNumber(ctrl.minlength);
  const maxLen = toFiniteNumber(ctrl.maxlength);
  let sample = cleanText(ctrl.valid_sample) || 'valid_sample_text';
  if (minLen !== null && sample.length < minLen) {
    sample = sample.padEnd(minLen, 'x');
  }
  if (maxLen !== null && maxLen > 0 && sample.length > maxLen) {
    sample = sample.slice(0, maxLen);
  }
  return sample;
}

function generateTextboxEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source, input_type: subtype } = ctrl;
  let scenarios: DesignScenario[] = [];
  let hasStrictFormat = Boolean(ctrl.pattern);

  if (subtype === 'email') {
    scenarios = buildEmailFormatScenarios(featureId, field, source);
    hasStrictFormat = true;
  } else if (subtype === 'url') {
    scenarios = buildUrlFormatScenarios(featureId, field, source);
    hasStrictFormat = true;
  } else if (subtype === 'tel') {
    scenarios = buildTelFormatScenarios(featureId, field, source);
    hasStrictFormat = true;
  } else {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_TEXT',
      partitionKey: 'valid_text',
      title: `${field} valid text input`,
      value: buildPlainTextSample(ctrl),
      expected: 'Accept valid text input',
      outcome: 'accept',
      source,
    }));
  }

  if (ctrl.pattern) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'INVALID_PATTERN',
      partitionKey: 'invalid_pattern',
      title: `${field} non-matching pattern input`,
      value: '!@#$__INVALID_PATTERN__',
      expected: `Reject input violating pattern /${ctrl.pattern}/`,
      outcome: 'reject',
      source,
    }));
  }

  const minLen = toFiniteNumber(ctrl.minlength);
  const rejectOptionalWs = hasStrictFormat || (minLen !== null && minLen > 3);
  appendEmptyAndWhitespaceScenarios(scenarios, ctrl, { includeWhitespace: true, rejectOptionalWhitespace: rejectOptionalWs });
  return { scenarios, notes: [] };
}

function computeRepresentativeDate(ctrl: NormalizedDesignControl): string {
  const minStr = cleanText(ctrl.minDate ?? ctrl.min);
  const maxStr = cleanText(ctrl.maxDate ?? ctrl.max);
  const isDateTime = ctrl.input_type === 'datetime-local' || ctrl.input_type === 'datetime' || minStr.includes('T') || maxStr.includes('T');
  let baseDay = '2026-06-15';

  if (ISO_DATE_PREFIX_RE.test(minStr) && ISO_DATE_PREFIX_RE.test(maxStr)) {
    const start = Date.parse(`${minStr.slice(0, 10)}T00:00:00Z`);
    const end = Date.parse(`${maxStr.slice(0, 10)}T00:00:00Z`);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      baseDay = new Date(Math.floor((start + end) / 2)).toISOString().slice(0, 10);
    }
  } else if (ISO_DATE_PREFIX_RE.test(minStr)) {
    return minStr;
  } else if (ISO_DATE_PREFIX_RE.test(maxStr)) {
    return maxStr;
  }

  return isDateTime ? `${baseDay}T10:00` : baseDay;
}

function generateDateEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const validDate = computeRepresentativeDate(ctrl);
  const scenarios: DesignScenario[] = [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_DATE',
      partitionKey: 'valid_date',
      title: `${field} valid date (${validDate})`,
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
      title: `${field} invalid calendar date`,
      value: '2026-13-45',
      expected: 'Reject invalid calendar date',
      outcome: 'reject',
      source,
    }),
  ];
  appendEmptyAndWhitespaceScenarios(scenarios, ctrl, { includeWhitespace: false });
  return { scenarios, notes: [] };
}

function appendUnknownEnumFallback(scenarios: DesignScenario[], notes: UnknownBoundNote[], ctrl: NormalizedDesignControl): void {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  notes.push(makeUnknownNote(featureId, field, 'options', source));
  if (ctrl.input_type === 'radio' || ctrl.role === 'radio') {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_RADIO_CHECK',
      partitionKey: 'valid_option:checked',
      title: `${field} select radio option`,
      value: true,
      expected: `Select radio option "${ctrl.label || field}" and update active group value`,
      outcome: 'accept',
      source,
    }));
  }
}

function generateEnumEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const options = ctrl.options || [];
  const scenarios: DesignScenario[] = [];
  const notes: UnknownBoundNote[] = [];
  const usedSlugs = new Set<string>();

  if (options.length === 0) {
    appendUnknownEnumFallback(scenarios, notes, ctrl);
  }

  for (let idx = 0; idx < options.length; idx += 1) {
    const opt = options[idx]!;
    const baseSlug = upperSlug(opt.value);
    const slug = usedSlugs.has(baseSlug) ? `${baseSlug}_${idx + 1}` : baseSlug;
    usedSlugs.add(slug);
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: idx === 0 && options.length === 1 ? 'VALID_OPTION' : `VALID_OPTION_${slug}`,
      partitionKey: `valid_option:${opt.value}`,
      title: `${field} valid option (${opt.label})`,
      value: opt.value,
      expected: `Accept valid enum option "${opt.label}"`,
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

  if (ctrl.required) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_EMPTY',
      partitionKey: 'required_empty',
      title: `${field} required enum empty/cleared`,
      value: '',
      expected: 'Reject clearing or submitting empty value on required enum field',
      outcome: 'reject',
      source,
    }));
  } else {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'ENUM_CLEAR_RESET',
      partitionKey: 'enum_clear_reset',
      title: `${field} clear selection resets state`,
      value: '',
      expected: 'Clearing optional enum selection resets field cleanly',
      outcome: 'accept',
      source,
    }));
  }

  const expectedDefault = ctrl.defaultValue !== undefined ? ctrl.defaultValue : null;
  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'DEFAULT_VALUE_CHECK',
    partitionKey: 'default_value_check',
    title: `${field} default selection verification`,
    value: { action: 'verify_default', expected_default: expectedDefault },
    expected: expectedDefault !== null
      ? `Verify initial default option is "${String(expectedDefault)}"`
      : 'Verify initial default option matches specification before user interaction',
    outcome: 'accept',
    source,
  }));

  return { scenarios, notes };
}

function generateSwitchEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const scenarios: DesignScenario[] = [
    buildEqScenario({
      featureId,
      field,
      suffix: 'TOGGLE_ON',
      partitionKey: 'toggle_on',
      title: `${field} switch turn on`,
      value: true,
      expected: 'Switch turns ON and applies enabled state',
      outcome: 'accept',
      source,
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'TOGGLE_OFF',
      partitionKey: 'toggle_off',
      title: `${field} switch turn off`,
      value: false,
      expected: 'Switch turns OFF and applies disabled state',
      outcome: 'accept',
      source,
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'TOGGLE_REPEAT_IDEMPOTENT',
      partitionKey: 'toggle_repeat_idempotent',
      title: `${field} repeated identical toggle is debounced/idempotent`,
      value: { action: 'repeat_toggle', sequence: [true, true] },
      expected: 'Repeated identical toggle action is idempotent/debounced without duplicate side effects',
      outcome: 'accept',
      source,
      meta: { idempotent: true },
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'TOGGLE_REFRESH_PERSISTED',
      partitionKey: 'toggle_refresh_persisted',
      title: `${field} state persisted after page reload`,
      value: { action: 'toggle_and_reload', expect_persisted: true, value: true },
      expected: 'persisted: switch state remains true after page refresh',
      outcome: 'accept',
      source,
      meta: { persisted: true },
    }),
  ];

  if (ctrl.required) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_UNCHECKED',
      partitionKey: 'required_unchecked',
      title: `${field} required toggle unchecked on submit`,
      value: false,
      expected: 'Reject submission when required toggle is unchecked',
      outcome: 'reject',
      source,
    }));
  }

  return { scenarios, notes: [] };
}

function generateSearchEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const keyword = cleanText(ctrl.valid_sample) || '{{existing_keyword}}';
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'SEARCH_HIT',
        partitionKey: 'search_hit',
        title: `${field} matching keyword search`,
        value: keyword,
        expected: 'Return records matching the search keyword',
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'SEARCH_MISS_EMPTY',
        partitionKey: 'search_miss_empty',
        title: `${field} non-matching keyword shows empty state`,
        value: '__NO_MATCH_KEYWORD_9999__',
        expected: 'Display empty-result state with zero mismatched records when keyword has no match',
        outcome: 'accept',
        source,
        meta: { empty_state: true },
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'SEARCH_CLEAR_RESTORE',
        partitionKey: 'search_clear_restore',
        title: `${field} clear search restores full list`,
        value: '',
        expected: 'Clearing search input restores the full unfiltered dataset',
        outcome: 'accept',
        source,
        meta: { restores_full_list: true },
      }),
    ],
    notes: [],
  };
}

function extractFilterDimensions(ctrl: NormalizedDesignControl): FilterDimension[] {
  const rawList = ctrl.filters || ctrl.parameters;
  if (!Array.isArray(rawList)) return [];
  const dims: FilterDimension[] = [];
  for (const item of rawList) {
    if (!isRecord(item)) continue;
    const dimName = cleanText(item.name || item.field || item.id);
    const opts = normalizeOptionsList(item.values ?? item.options);
    if (dimName && opts && opts.length > 0) {
      dims.push({ name: dimName, options: opts });
    }
  }
  return dims;
}

function generateFilterEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const scenarios: DesignScenario[] = [];
  const notes: UnknownBoundNote[] = [];
  const dims = extractFilterDimensions(ctrl);

  if (dims.length > 0) {
    for (const dim of dims) {
      const first = dim.options[0]!;
      scenarios.push(buildEqScenario({
        featureId,
        field: dim.name,
        suffix: `FILTER_SINGLE_${upperSlug(dim.name)}`,
        partitionKey: `filter_single:${dim.name}=${first.value}`,
        title: `Single filter by ${dim.name}=${first.label}`,
        rawInput: { [dim.name]: first.value },
        expected: `Filter list records matching ${dim.name}="${first.label}"`,
        outcome: 'accept',
        source,
      }));
    }
  } else if (ctrl.options && ctrl.options.length > 0) {
    for (const opt of ctrl.options) {
      scenarios.push(buildEqScenario({
        featureId,
        field,
        suffix: `FILTER_SINGLE_${upperSlug(opt.value)}`,
        partitionKey: `filter_single:${field}=${opt.value}`,
        title: `${field} single condition filter (${opt.label})`,
        value: opt.value,
        expected: `Filter list records matching ${field}="${opt.label}"`,
        outcome: 'accept',
        source,
      }));
    }
  } else {
    notes.push(makeUnknownNote(featureId, field, 'options', source));
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'FILTER_SINGLE_CONDITION',
      partitionKey: 'filter_single_condition',
      title: `${field} single filter condition`,
      value: '{{valid_filter_value}}',
      expected: 'Apply single filter condition and show only matching records',
      outcome: 'accept',
      source,
    }));
  }

  scenarios.push(buildEqScenario({
    featureId,
    field,
    suffix: 'FILTER_RESET_RESTORE',
    partitionKey: 'filter_reset_restore',
    title: `${field} reset filters restores full dataset`,
    value: { action: 'reset' },
    expected: 'Resetting filter conditions clears selections and restores full dataset',
    outcome: 'accept',
    source,
    meta: { restores_full_list: true },
  }));

  return { scenarios, notes };
}

function generateSortEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const sortKey = cleanText(ctrl.sortField) || field;
  return {
    scenarios: [
      buildEqScenario({
        featureId,
        field,
        suffix: 'SORT_ASC',
        partitionKey: 'sort_asc',
        title: `${sortKey} ascending sort`,
        value: { field: sortKey, order: 'asc' },
        expected: `Sort records by "${sortKey}" in ascending order`,
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'SORT_DESC',
        partitionKey: 'sort_desc',
        title: `${sortKey} descending sort`,
        value: { field: sortKey, order: 'desc' },
        expected: `Sort records by "${sortKey}" in descending order`,
        outcome: 'accept',
        source,
      }),
      buildEqScenario({
        featureId,
        field,
        suffix: 'SORT_TIE_STABILITY',
        partitionKey: 'sort_tie_stability',
        title: `${sortKey} stable order for identical values`,
        value: { duplicate_values: true, field: sortKey, order: 'asc' },
        expected: `Records with identical "${sortKey}" values preserve deterministic stable relative order`,
        outcome: 'accept',
        source,
        meta: { stable_sort: true },
      }),
    ],
    notes: [],
  };
}

function pickAcceptedExtension(accept: unknown): string {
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

function pickRejectedExtension(accept: unknown): string {
  const lower = cleanText(accept).toLowerCase();
  if (!lower.includes('.exe')) return '.exe';
  if (!lower.includes('.bat')) return '.bat';
  return '.unsupported';
}

function generateFileEquivalence(ctrl: NormalizedDesignControl): GenerationResult {
  const { feature_id: featureId, field, constraint_source: source } = ctrl;
  const rawAccept = cleanText(ctrl.accept);
  const hasSpecificAccept = Boolean(rawAccept && rawAccept !== '*' && rawAccept !== '*/*');
  const notes: UnknownBoundNote[] = [];

  if (!hasSpecificAccept) {
    notes.push(makeUnknownNote(featureId, field, 'accept', source));
  }

  const validExt = hasSpecificAccept ? pickAcceptedExtension(rawAccept) : '.txt';
  const invalidExt = pickRejectedExtension(rawAccept || '*');
  const validFilename = hasSpecificAccept ? `sample${validExt}` : `synthetic-sample${validExt}`;

  const scenarios: DesignScenario[] = [
    buildEqScenario({
      featureId,
      field,
      suffix: 'VALID_FILE_TYPE',
      partitionKey: 'valid_file_type',
      title: hasSpecificAccept
        ? `${field} valid file type (${validExt})`
        : `${field} synthetic safe file sample (unknown accept constraint)`,
      value: hasSpecificAccept
        ? { filename: validFilename, size_bytes: 1024 }
        : { filename: validFilename, format_constraint: 'unknown', size_bytes: 256, synthetic: true },
      expected: hasSpecificAccept
        ? `Accept supported file type (${validExt}) matching accept="${rawAccept}"`
        : 'Accept safe synthetic sample file (allowed format constraint is unknown)',
      outcome: 'accept',
      source,
      ...(hasSpecificAccept ? {} : { meta: { accept_unknown: true } }),
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'INVALID_FILE_TYPE',
      partitionKey: 'invalid_file_type',
      title: `${field} unsupported file type (${invalidExt})`,
      value: { filename: `invalid${invalidExt}`, size_bytes: 1024 },
      expected: `Reject unsupported or disallowed file type (${invalidExt})`,
      outcome: 'reject',
      source,
    }),
    buildEqScenario({
      featureId,
      field,
      suffix: 'FILE_REMOVE_SELECTED',
      partitionKey: 'file_remove_selected',
      title: `${field} remove selected attachment`,
      value: { action: 'remove_selected', filename: validFilename },
      expected: 'Removing selected file clears attachment entry and prevents stale upload',
      outcome: 'accept',
      source,
    }),
  ];

  if (ctrl.required) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      suffix: 'REQUIRED_EMPTY',
      partitionKey: 'required_empty',
      title: `${field} required file missing on submit`,
      value: '',
      expected: 'Reject form submission when required file attachment is empty',
      outcome: 'reject',
      source,
    }));
  }

  return { scenarios, notes };
}

const ROLE_SHORTHAND_MODES = new Map<string, { visible: boolean; writable: boolean }>([
  ['write', { visible: true, writable: true }],
  ['allow', { visible: true, writable: true }],
  ['full', { visible: true, writable: true }],
  ['readonly', { visible: true, writable: false }],
  ['read', { visible: true, writable: false }],
  ['deny', { visible: false, writable: false }],
  ['none', { visible: false, writable: false }],
  ['403', { visible: false, writable: false }],
  ['forbidden', { visible: false, writable: false }],
]);

function resolveRoleWritable(item: Record<string, unknown>, allowList: readonly string[], denyList: readonly string[]): boolean {
  if (typeof item.writable === 'boolean') return item.writable;
  if (typeof item.can_write === 'boolean') return item.can_write;
  if (item.readonly === true || item.access === 'readonly') return false;
  if (denyList.includes('write') || denyList.includes('*')) return false;
  if (allowList.length > 0) return allowList.includes('write') || allowList.includes('*');
  return true;
}

function resolveRoleVisible(item: Record<string, unknown>, denyList: readonly string[]): boolean {
  if (typeof item.visible === 'boolean') return item.visible;
  if (typeof item.can_view === 'boolean') return item.can_view;
  if (item.access === 'none' || item.access === 'deny' || item.status === 403) return false;
  return !(denyList.includes('read') || denyList.includes('view') || denyList.includes('*'));
}

function parseRoleRuleEntry(item: unknown): RoleRule | null {
  if (typeof item === 'string' && cleanText(item)) {
    return { role: cleanText(item), visible: true, writable: true };
  }
  if (!isRecord(item)) return null;
  const role = cleanText(item.role || item.name || item.id);
  if (!role) return null;
  const allowList = Array.isArray(item.allow) ? item.allow.map((a) => cleanText(a).toLowerCase()) : [];
  const denyList = Array.isArray(item.deny) ? item.deny.map((a) => cleanText(a).toLowerCase()) : [];
  const visible = resolveRoleVisible(item, denyList);
  const writable = visible ? resolveRoleWritable(item, allowList, denyList) : false;
  return { role, visible, writable };
}

function addNamedRoleList(roleMap: Map<string, RoleRule>, list: unknown, visible: boolean, writable: boolean): void {
  if (!Array.isArray(list)) return;
  for (const r of list) {
    const name = cleanText(r);
    if (name) roleMap.set(name, { role: name, visible, writable });
  }
}

function applyKeyedRoleSpec(roleMap: Map<string, RoleRule>, key: string, val: unknown): void {
  if (typeof val === 'string') {
    const mode = ROLE_SHORTHAND_MODES.get(val.trim().toLowerCase());
    if (mode) roleMap.set(key, { role: key, ...mode });
    return;
  }
  if (isRecord(val)) {
    const parsed = parseRoleRuleEntry({ ...val, role: key });
    if (parsed) roleMap.set(key, parsed);
  }
}

function collectRoleRulesFromRecord(rec: Record<string, unknown>, roleMap: Map<string, RoleRule>): void {
  addNamedRoleList(roleMap, rec.allowed_roles ?? rec.allow, true, true);
  addNamedRoleList(roleMap, rec.readonly_roles ?? rec.readonly, true, false);
  addNamedRoleList(roleMap, rec.denied_roles ?? rec.deny, false, false);

  const reserved = new Set(['allowed_roles', 'allow', 'readonly_roles', 'readonly', 'denied_roles', 'deny', 'source']);
  for (const [key, val] of Object.entries(rec)) {
    if (!reserved.has(key)) applyKeyedRoleSpec(roleMap, key, val);
  }
}

function extractNormalizedRoleRules(ctrl: NormalizedDesignControl): RoleRule[] {
  const roleMap = new Map<string, RoleRule>();
  collectRoleRulesFromRecord(ctrl, roleMap);

  for (const field of [ctrl.permissions, ctrl.roles]) {
    if (Array.isArray(field)) {
      for (const entry of field) {
        const parsed = parseRoleRuleEntry(entry);
        if (parsed && !roleMap.has(parsed.role)) roleMap.set(parsed.role, parsed);
      }
    } else if (isRecord(field)) {
      collectRoleRulesFromRecord(field, roleMap);
    }
  }

  return [...roleMap.values()].sort((a, b) => a.role.localeCompare(b.role));
}

export function generatePermissionScenarios(rawControl: unknown): GenerationResult {
  const ctrl = normalizeDesignControl(rawControl);
  if (!ctrl) return { scenarios: [], notes: [] };
  const { feature_id: featureId, field, constraint_source: source } = ctrl;

  if (!hasKnownPermissionRules(ctrl)) {
    return {
      scenarios: [],
      notes: [makeUnknownNote(featureId, field, 'permissions', source)],
    };
  }

  const rules = extractNormalizedRoleRules(ctrl);
  if (rules.length === 0) {
    return {
      scenarios: [],
      notes: [makeUnknownNote(featureId, field, 'permissions', source)],
    };
  }

  const scenarios: DesignScenario[] = [];
  for (const rule of rules) {
    const slug = upperSlug(rule.role);
    if (rule.visible && rule.writable) {
      scenarios.push(buildEqScenario({
        featureId,
        field,
        method: 'decision_table',
        suffix: `ROLE_${slug}_ALLOW_WRITE`,
        partitionKey: `role:${rule.role}:write_allow`,
        title: `Role "${rule.role}" sees control and executes write operation`,
        rawInput: { operation: 'write', role: rule.role },
        expected: `Role "${rule.role}" has visible entry and write operation succeeds`,
        outcome: 'accept',
        source,
      }));
    } else if (rule.visible && !rule.writable) {
      scenarios.push(buildEqScenario({
        featureId,
        field,
        method: 'decision_table',
        suffix: `ROLE_${slug}_VISIBLE_READONLY`,
        partitionKey: `role:${rule.role}:visible_readonly`,
        title: `Role "${rule.role}" sees read-only state`,
        rawInput: { operation: 'view', role: rule.role },
        expected: `Role "${rule.role}" can view data in read-only mode with write controls disabled/hidden`,
        outcome: 'accept',
        source,
      }));
      scenarios.push(buildEqScenario({
        featureId,
        field,
        method: 'decision_table',
        suffix: `ROLE_${slug}_DENY_WRITE_403`,
        partitionKey: `role:${rule.role}:write_deny_403`,
        title: `Role "${rule.role}" write attempt rejected (403/read-only)`,
        rawInput: { operation: 'write', role: rule.role },
        expected: `Reject write operation by read-only role "${rule.role}" with 403 Forbidden or read-only guard`,
        outcome: 'reject',
        source,
      }));
    } else {
      scenarios.push(buildEqScenario({
        featureId,
        field,
        method: 'decision_table',
        suffix: `ROLE_${slug}_FORBIDDEN_403`,
        partitionKey: `role:${rule.role}:forbidden_403`,
        title: `Role "${rule.role}" hidden entry and 403 rejection`,
        rawInput: { operation: 'write', role: rule.role },
        expected: `Hide control for unauthorized role "${rule.role}" and reject direct access/write with 403 Forbidden`,
        outcome: 'reject',
        source,
      }));
    }
  }

  if (!scenarios.some((sc) => sc.expect_outcome === 'reject')) {
    scenarios.push(buildEqScenario({
      featureId,
      field,
      method: 'decision_table',
      suffix: 'UNAUTHORIZED_NON_MEMBER_403',
      partitionKey: 'role:unauthorized_non_member:forbidden_403',
      title: 'Caller without required role rejected with 403',
      rawInput: { operation: 'write', required_roles: rules.map((r) => r.role), role_authorized: false },
      expected: 'Reject unauthorized write operation with 403 Forbidden when caller lacks required role',
      outcome: 'reject',
      source,
    }));
  }

  return { scenarios, notes: [] };
}

export function generateEquivalenceScenarios(rawControl: unknown): GenerationResult {
  const ctrl = normalizeDesignControl(rawControl);
  if (!ctrl) return { scenarios: [], notes: [] };
  const kind = detectControlDesignKind(ctrl);
  if (!kind) return { scenarios: [], notes: [] };

  if (kind === 'number') return generateNumericEquivalence(ctrl);
  if (kind === 'textbox') return generateTextboxEquivalence(ctrl);
  if (kind === 'date') return generateDateEquivalence(ctrl);
  if (kind === 'enum') return generateEnumEquivalence(ctrl);
  if (kind === 'switch') return generateSwitchEquivalence(ctrl);
  if (kind === 'search') return generateSearchEquivalence(ctrl);
  if (kind === 'filter') return generateFilterEquivalence(ctrl);
  if (kind === 'sort') return generateSortEquivalence(ctrl);
  if (kind === 'file') return generateFileEquivalence(ctrl);
  if (kind === 'permission') return generatePermissionScenarios(ctrl);
  if (kind === 'pagination') {
    return {
      scenarios: [
        buildEqScenario({
          featureId: ctrl.feature_id,
          field: ctrl.field,
          suffix: 'PAGE_NAVIGATION_VALID',
          partitionKey: 'page_navigation_valid',
          title: `${ctrl.field} valid page navigation`,
          value: { action: 'goto_page', page: 1 },
          expected: 'Load requested valid page records and update active page indicator',
          outcome: 'accept',
          source: ctrl.constraint_source,
        }),
      ],
      notes: [],
    };
  }
  return { scenarios: [], notes: [] };
}
