// Low-context EP/BVA Task Card generator and deterministic constraint-snapshot hasher.
// Pure functions only: zero I/O, zero `any`, erasableSyntaxOnly-safe.

import { createHash } from 'node:crypto';

export type EpBvaSlotKind =
  | 'valid'
  | 'empty_required'
  | 'whitespace_only'
  | 'min_minus_step'
  | 'min'
  | 'max'
  | 'max_plus_step'
  | 'minlength_minus_1'
  | 'minlength'
  | 'maxlength'
  | 'maxlength_plus_1'
  | 'special_chars'
  | 'format_invalid'
  | 'pattern_invalid'
  | 'date_before_min'
  | 'date_min'
  | 'date_max'
  | 'date_after_max'
  | 'date_invalid_format'
  | 'option_toggle'
  | 'option_toggle_off'
  | 'disabled_readonly'
  | 'invalid_accept'
  | 'file_empty'
  | 'file_oversize'
  | 'submit_negative';

export interface ControlCardInput {
  control_id: string;
  feature_id?: string | null;
  label?: string | null;
  selector?: string | null;
  kind?: string | null;
  type?: string | null;
  required?: boolean | null;
  min?: number | string | null;
  max?: number | string | null;
  step?: number | string | null;
  minlength?: number | null;
  maxlength?: number | null;
  pattern?: string | null;
  accept?: string | null;
  maxSize?: number | string | null;
  max_size?: number | string | null;
  maxFileSize?: number | string | null;
  max_size_bytes?: number | null;
  disabled?: boolean | null;
  readonly?: boolean | null;
  multiple?: boolean | null;
  options?: readonly string[] | null;
  frame_path?: string | readonly string[] | null;
  shadow_path?: string | readonly string[] | null;
  page_url?: string | null;
  url?: string | null;
  route?: string | null;
}

export interface EpBvaSlot {
  slot_kind: EpBvaSlotKind;
  expect: 'accept' | 'reject' | 'state';
  sample?: string | number | boolean;
  note: string;
}

export interface EpBvaControlCard {
  control_id: string;
  label?: string;
  selector?: string;
  kind: string;
  constraint_snapshot_hash: string;
  slots: EpBvaSlot[];
  frame_path?: string;
  shadow_path?: string;
}

export interface EpBvaBatchCard {
  page_url: string;
  recommended_container_selector: string | null;
  cards: EpBvaControlCard[];
  reused_control_ids: string[];
  remaining_count: number;
  total_changed_count: number;
  max_controls_per_card: number;
}

export interface EpBvaBatchOptions {
  maxControlsPerCard?: number;
  resultContainerSelector?: string | null;
  fallbackPageUrl?: string | null;
}

export interface EpBvaGapItem {
  control_id: string;
  feature_id: string;
  kind: string;
  slot_kind: EpBvaSlotKind;
  expect: 'accept' | 'reject' | 'state';
  sample?: string | number | boolean;
  suggested_scenario_id: string;
}

export interface PageEpBvaGapManifest {
  page_url: string;
  total_required_slots: number;
  covered_slots: number;
  coverage_ratio: number | null;
  missing_slots: EpBvaGapItem[];
}

export interface ComponentEpBvaRow {
  component_id: string;
  page_url: string;
  component_label: string;
  control_kind: string;
  dimension_type: 'EP' | 'BVA' | 'state' | 'permission' | 'flow';
  partition_or_bound_id: string;
  expected_behavior: string;
  case_id: string;
  display_id: string;
  execution_status: string;
  evidence_complete: boolean;
}

const MAX_OPTION_SLOTS = 30;

const BVA_SLOT_KINDS = new Set<EpBvaSlotKind>([
  'min_minus_step',
  'min',
  'max',
  'max_plus_step',
  'minlength_minus_1',
  'minlength',
  'maxlength',
  'maxlength_plus_1',
  'date_before_min',
  'date_min',
  'date_max',
  'date_after_max',
  'file_empty',
  'file_oversize',
]);

const STATE_SLOT_KINDS = new Set<EpBvaSlotKind>([
  'option_toggle',
  'option_toggle_off',
  'disabled_readonly',
]);

const DISPLAY_ONLY_KINDS = new Set([
  'display',
  'heading',
  'text_display',
  'static',
  'label',
  'caption',
  'paragraph',
]);

const NUMERIC_KINDS = new Set(['number', 'range', 'slider']);

const DATE_KINDS = new Set(['date', 'datetime-local', 'time', 'month', 'week']);

const FORMAT_KINDS = new Set(['email', 'url', 'tel']);

const TEXT_LIKE_KINDS = new Set([
  'text',
  'textbox',
  'search',
  'email',
  'password',
  'url',
  'tel',
  'textarea',
  'richtext',
]);

const CHOICE_KINDS = new Set([
  'select',
  'radio',
  'checkbox',
  'switch',
  'combobox',
  'multiselect',
  'enum',
]);

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeNullableString(value: unknown): string | null {
  const s = cleanString(value);
  return s ? s : null;
}

function normalizeScopeString(value: unknown): string | null {
  if (Array.isArray(value)) {
    const joined = value.map((part) => cleanString(part)).filter(Boolean).join(' >> ');
    return joined || null;
  }
  return normalizeNullableString(value);
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function resolveNormalizedKind(control: ControlCardInput): string {
  const rawKind = cleanString(control.kind).toLowerCase();
  const rawType = cleanString(control.type).toLowerCase();
  if (rawKind && rawKind !== 'input') return rawKind;
  if (rawType) return rawType;
  return rawKind || 'unknown';
}

function isDisplayOnly(control: ControlCardInput): boolean {
  const kind = cleanString(control.kind).toLowerCase();
  const type = cleanString(control.type).toLowerCase();
  if (!type && DISPLAY_ONLY_KINDS.has(kind)) return true;
  if (kind === 'display' && !type) return true;
  return false;
}

function normalizeOptions(options: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(options)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of options) {
    const s = cleanString(item);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    normalized.push(s);
  }
  return normalized.sort();
}

function resolveDeclaredFileSizeLimit(control: ControlCardInput): number | string | null {
  const bytes = toFiniteNumber(control.max_size_bytes);
  if (bytes !== null && bytes > 0) return bytes;
  const raw = normalizeNullableString(control.maxSize ?? control.max_size ?? control.maxFileSize);
  return raw;
}

function shiftDateSample(kind: string, raw: string, delta: -1 | 1): string {
  if (kind === 'date') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    if (match) {
      const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + delta));
      return dt.toISOString().slice(0, 10);
    }
  }
  if (kind === 'month') {
    const match = /^(\d{4})-(\d{2})$/.exec(raw);
    if (match) {
      const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1 + delta, 1));
      return dt.toISOString().slice(0, 7);
    }
  }
  if (kind === 'time') {
    const match = /^(\d{2}):(\d{2})$/.exec(raw);
    if (match) {
      const total = Number(match[1]) * 60 + Number(match[2]) + delta;
      if (total >= 0 && total < 1440) {
        const hh = String(Math.floor(total / 60)).padStart(2, '0');
        const mm = String(total % 60).padStart(2, '0');
        return `${hh}:${mm}`;
      }
    }
  }
  if (kind === 'week') {
    const match = /^(\d{4})-W(\d{2})$/i.exec(raw);
    if (match) {
      const next = Number(match[2]) + delta;
      if (next >= 1 && next <= 52) {
        return `${match[1]}-W${String(next).padStart(2, '0')}`;
      }
    }
  }
  return delta < 0 ? `<${raw}` : `>${raw}`;
}

function invalidDateSample(kind: string): string {
  if (kind === 'time') return '99:99';
  if (kind === 'month') return '2026-13';
  if (kind === 'week') return '2026-W99';
  if (kind === 'datetime-local') return '2026-13-45T99:99';
  return '2026-13-45';
}

function invalidFormatSample(kind: string): string {
  if (kind === 'email') return 'not-an-email';
  if (kind === 'url') return 'not-a-url';
  if (kind === 'tel') return 'abc';
  return 'invalid';
}

function sanitizeScenarioToken(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function computeConstraintSnapshotHash(control: ControlCardInput): string {
  const payload = {
    control_id: cleanString(control.control_id),
    kind: cleanString(control.kind).toLowerCase() || null,
    type: cleanString(control.type).toLowerCase() || null,
    required: control.required === true,
    min: toFiniteNumber(control.min) ?? normalizeNullableString(control.min),
    max: toFiniteNumber(control.max) ?? normalizeNullableString(control.max),
    step: toFiniteNumber(control.step) ?? normalizeNullableString(control.step),
    minlength: toFiniteNumber(control.minlength),
    maxlength: toFiniteNumber(control.maxlength),
    pattern: normalizeNullableString(control.pattern),
    accept: normalizeNullableString(control.accept),
    max_size: resolveDeclaredFileSizeLimit(control),
    disabled: control.disabled === true,
    readonly: control.readonly === true,
    multiple: control.multiple === true,
    options: normalizeOptions(control.options),
    frame_path: normalizeScopeString(control.frame_path),
    shadow_path: normalizeScopeString(control.shadow_path),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

export function deriveEpBvaSlots(control: ControlCardInput): EpBvaSlot[] {
  if (isDisplayOnly(control)) return [];

  const slots: EpBvaSlot[] = [];
  const kind = resolveNormalizedKind(control);
  const rawType = cleanString(control.type).toLowerCase();

  if (control.disabled === true || control.readonly === true) {
    slots.push({
      slot_kind: 'disabled_readonly',
      expect: 'state',
      note: control.disabled === true
        ? 'Verify control is disabled and rejects mutation'
        : 'Verify control is readonly and rejects mutation',
    });
    if (control.disabled === true) return slots;
  }

  if (control.required === true) {
    slots.push({
      slot_kind: 'empty_required',
      expect: 'reject',
      sample: '',
      note: 'Submit/blur empty required value and assert rejection',
    });
  }

  if (NUMERIC_KINDS.has(kind)) {
    const min = toFiniteNumber(control.min);
    const max = toFiniteNumber(control.max);
    const rawStep = toFiniteNumber(control.step);
    const step = rawStep !== null && rawStep > 0 ? rawStep : 1;

    if (min !== null) {
      slots.push({
        slot_kind: 'min_minus_step',
        expect: 'reject',
        sample: min - step,
        note: `Below min (${min} - ${step})`,
      });
      slots.push({
        slot_kind: 'min',
        expect: 'accept',
        sample: min,
        note: `Lower bound (${min})`,
      });
    }
    if (max !== null) {
      slots.push({
        slot_kind: 'max',
        expect: 'accept',
        sample: max,
        note: `Upper bound (${max})`,
      });
      slots.push({
        slot_kind: 'max_plus_step',
        expect: 'reject',
        sample: max + step,
        note: `Above max (${max} + ${step})`,
      });
    }
    let validSample: number;
    if (min !== null && max !== null) {
      const mid = (min + max) / 2;
      if (step > 0) {
        const lo = Math.ceil(min / step) * step;
        const hi = Math.floor(max / step) * step;
        if (lo <= hi) {
          const snapped = Math.round(mid / step) * step;
          validSample = Math.min(hi, Math.max(lo, snapped));
        } else {
          validSample = Math.min(max, Math.max(min, mid));
        }
      } else {
        validSample = Math.min(max, Math.max(min, mid));
      }
    } else {
      validSample = min !== null ? min + step : (max !== null ? max - step : 1);
    }
    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      sample: validSample,
      note: 'Valid in-range numeric value',
    });
    return slots;
  }

  if (DATE_KINDS.has(kind)) {
    const minDate = normalizeNullableString(control.min);
    const maxDate = normalizeNullableString(control.max);
    if (minDate) {
      slots.push({
        slot_kind: 'date_before_min',
        expect: 'reject',
        sample: shiftDateSample(kind, minDate, -1),
        note: `Before min (${minDate})`,
      });
      slots.push({
        slot_kind: 'date_min',
        expect: 'accept',
        sample: minDate,
        note: `At min (${minDate})`,
      });
    }
    if (maxDate) {
      slots.push({
        slot_kind: 'date_max',
        expect: 'accept',
        sample: maxDate,
        note: `At max (${maxDate})`,
      });
      slots.push({
        slot_kind: 'date_after_max',
        expect: 'reject',
        sample: shiftDateSample(kind, maxDate, 1),
        note: `After max (${maxDate})`,
      });
    }
    slots.push({
      slot_kind: 'date_invalid_format',
      expect: 'reject',
      sample: invalidDateSample(kind),
      note: `Invalid ${kind} format`,
    });
    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      ...(minDate || maxDate ? { sample: minDate ?? maxDate ?? undefined } : {}),
      note: `Valid ${kind} value`,
    });
    return slots;
  }

  if (TEXT_LIKE_KINDS.has(kind)) {
    const minLen = toFiniteNumber(control.minlength);
    const maxLen = toFiniteNumber(control.maxlength);

    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      note: 'Valid representative input',
    });
    if (control.required === true) {
      slots.push({
        slot_kind: 'whitespace_only',
        expect: 'reject',
        sample: '   ',
        note: 'Whitespace-only rejected',
      });
    }
    if (minLen !== null && minLen > 0) {
      slots.push({
        slot_kind: 'minlength_minus_1',
        expect: 'reject',
        sample: Math.max(0, minLen - 1),
        note: `Length ${minLen - 1} (< minlength ${minLen})`,
      });
      slots.push({
        slot_kind: 'minlength',
        expect: 'accept',
        sample: minLen,
        note: `Length ${minLen} (exact minlength)`,
      });
    }
    if (maxLen !== null && maxLen > 0) {
      slots.push({
        slot_kind: 'maxlength',
        expect: 'accept',
        sample: maxLen,
        note: `Length ${maxLen} (exact maxlength)`,
      });
      slots.push({
        slot_kind: 'maxlength_plus_1',
        expect: 'reject',
        sample: maxLen + 1,
        note: `Length ${maxLen + 1} (> maxlength ${maxLen})`,
      });
    }
    if (FORMAT_KINDS.has(kind)) {
      slots.push({
        slot_kind: 'format_invalid',
        expect: 'reject',
        sample: invalidFormatSample(kind),
        note: `Invalid ${kind} format`,
      });
    }
    const pattern = normalizeNullableString(control.pattern);
    if (pattern) {
      slots.push({
        slot_kind: 'pattern_invalid',
        expect: 'reject',
        sample: '___invalid_pattern___',
        note: 'Violates pattern',
      });
      slots.push({
        slot_kind: 'special_chars',
        expect: 'reject',
        sample: `<script>"'`,
        note: 'Special/escaping characters check against pattern',
      });
    }
    return slots;
  }

  if (CHOICE_KINDS.has(kind)) {
    const opts = normalizeOptions(control.options);
    if (kind === 'checkbox' || kind === 'switch') {
      slots.push({
        slot_kind: 'option_toggle',
        expect: 'state',
        sample: opts.length > 0 ? opts[0] : true,
        note: 'Toggle on',
      });
      slots.push({
        slot_kind: 'option_toggle_off',
        expect: 'state',
        sample: false,
        note: 'Toggle off',
      });
      return slots;
    }

    const representative = opts.slice(0, MAX_OPTION_SLOTS);
    if (representative.length > 0) {
      for (const opt of representative) {
        slots.push({
          slot_kind: 'option_toggle',
          expect: 'state',
          sample: opt,
          note: control.multiple === true ? `Select "${opt}"` : `Pick "${opt}"`,
        });
      }
      return slots;
    }

    slots.push({
      slot_kind: 'option_toggle',
      expect: 'state',
      note: control.multiple === true
        ? 'Toggle multiple options'
        : 'Toggle option/state',
    });
    return slots;
  }

  if (kind === 'file') {
    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      note: 'Valid accepted file type',
    });
    const accept = normalizeNullableString(control.accept);
    if (accept) {
      const tokens = accept.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
      const acceptsAll = tokens.some((t) => t === '*' || t === '*/*');
      if (!acceptsAll) {
        slots.push({
          slot_kind: 'invalid_accept',
          expect: 'reject',
          sample: accept,
          note: `Reject file outside accept="${accept}"`,
        });
      }
    }
    slots.push({
      slot_kind: 'file_empty',
      expect: 'reject',
      sample: 0,
      note: 'Reject 0-byte file',
    });
    const sizeLimit = resolveDeclaredFileSizeLimit(control);
    if (sizeLimit !== null) {
      slots.push({
        slot_kind: 'file_oversize',
        expect: 'reject',
        sample: sizeLimit,
        note: `Reject file over ${sizeLimit}`,
      });
    }
    return slots;
  }

  if (kind === 'submit' || rawType === 'submit' || kind === 'button') {
    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      note: 'Primary action succeeds with scoped postcondition',
    });
    if (kind === 'submit' || rawType === 'submit') {
      slots.push({
        slot_kind: 'submit_negative',
        expect: 'reject',
        note: 'Negative/blocked submit path shows validation error',
      });
    }
    return slots;
  }

  slots.push({
    slot_kind: 'valid',
    expect: 'accept',
    note: `Valid interaction for ${kind}`,
  });
  return slots;
}

export function buildEpBvaBatchCard(
  pageUrl: string,
  controls: readonly ControlCardInput[],
  previousHashes: Readonly<Record<string, string>> = {},
  options: EpBvaBatchOptions = {},
): EpBvaBatchCard {
  const maxControlsPerCard =
    typeof options.maxControlsPerCard === 'number'
    && Number.isFinite(options.maxControlsPerCard)
    && options.maxControlsPerCard > 0
      ? Math.floor(options.maxControlsPerCard)
      : 5;
  const resultContainerSelector = normalizeNullableString(options.resultContainerSelector);

  const reusedControlIds: string[] = [];
  const changedCards: EpBvaControlCard[] = [];

  for (const control of controls) {
    const controlId = cleanString(control.control_id);
    if (!controlId) continue;

    const hash = computeConstraintSnapshotHash(control);
    if (previousHashes[controlId] === hash) {
      reusedControlIds.push(controlId);
      continue;
    }

    const slots = deriveEpBvaSlots(control);
    if (slots.length === 0) continue;

    const label = normalizeNullableString(control.label);
    const selector = normalizeNullableString(control.selector);
    const framePath = normalizeScopeString(control.frame_path);
    const shadowPath = normalizeScopeString(control.shadow_path);

    changedCards.push({
      control_id: controlId,
      ...(label ? { label } : {}),
      ...(selector ? { selector } : {}),
      kind: resolveNormalizedKind(control),
      constraint_snapshot_hash: hash,
      slots,
      ...(framePath ? { frame_path: framePath } : {}),
      ...(shadowPath ? { shadow_path: shadowPath } : {}),
    });
  }

  const batchCards = changedCards.slice(0, maxControlsPerCard);
  const remainingCount = Math.max(0, changedCards.length - batchCards.length);

  const resolvedPageUrl =
    cleanString(pageUrl)
    || controls.map((c) => cleanString(c.page_url) || cleanString(c.url) || cleanString(c.route)).find(Boolean)
    || cleanString(options.fallbackPageUrl);

  return {
    page_url: resolvedPageUrl,
    recommended_container_selector: resultContainerSelector,
    cards: batchCards,
    reused_control_ids: reusedControlIds,
    remaining_count: remainingCount,
    total_changed_count: changedCards.length,
    max_controls_per_card: maxControlsPerCard,
  };
}

export function buildPageEpBvaGapManifest(
  pageUrl: string,
  controls: readonly ControlCardInput[],
  coveredKeys: ReadonlySet<string> | readonly string[] = [],
): PageEpBvaGapManifest {
  const coveredSet = coveredKeys instanceof Set ? coveredKeys : new Set(coveredKeys);
  const resolvedPageUrl =
    cleanString(pageUrl)
    || controls.map((c) => cleanString(c.page_url) || cleanString(c.url) || cleanString(c.route)).find(Boolean)
    || '';

  let totalRequiredSlots = 0;
  let coveredSlots = 0;
  const missingSlots: EpBvaGapItem[] = [];

  for (const control of controls) {
    const controlId = cleanString(control.control_id);
    if (!controlId) continue;
    const slots = deriveEpBvaSlots(control);
    if (slots.length === 0) continue;

    const featureId = cleanString(control.feature_id) || controlId;
    const kind = resolveNormalizedKind(control);
    const kindCounts = new Map<EpBvaSlotKind, number>();
    for (const slot of slots) {
      kindCounts.set(slot.slot_kind, (kindCounts.get(slot.slot_kind) ?? 0) + 1);
    }

    for (const slot of slots) {
      totalRequiredSlots += 1;
      const baseKey = `${controlId}:${slot.slot_kind}`;
      const sampleKey = slot.sample !== undefined ? `${baseKey}:${String(slot.sample)}` : '';
      const featureBaseKey = featureId && featureId !== controlId ? `${featureId}:${slot.slot_kind}` : '';
      const isRepeatedKind = (kindCounts.get(slot.slot_kind) ?? 0) > 1;
      const fidToken = sanitizeScenarioToken(featureId) || 'CTRL';
      const slotToken = sanitizeScenarioToken(slot.slot_kind);
      const sampleToken = isRepeatedKind && slot.sample !== undefined
        ? sanitizeScenarioToken(String(slot.sample))
        : '';
      const methodToken = BVA_SLOT_KINDS.has(slot.slot_kind) ? 'BOUNDARY' : 'EQUIVALENCE';
      const suggestedScenarioId = sampleToken
        ? `${fidToken}.${methodToken}.${slotToken}.${sampleToken}`
        : `${fidToken}.${methodToken}.${slotToken}`;

      const isCovered = isRepeatedKind
        ? ((sampleKey !== '' && coveredSet.has(sampleKey)) || coveredSet.has(suggestedScenarioId))
        : (
          coveredSet.has(baseKey)
          || (sampleKey !== '' && coveredSet.has(sampleKey))
          || (featureBaseKey !== '' && coveredSet.has(featureBaseKey))
          || coveredSet.has(suggestedScenarioId)
        );

      if (isCovered) {
        coveredSlots += 1;
        continue;
      }

      missingSlots.push({
        control_id: controlId,
        feature_id: featureId,
        kind,
        slot_kind: slot.slot_kind,
        expect: slot.expect,
        ...(slot.sample !== undefined ? { sample: slot.sample } : {}),
        suggested_scenario_id: suggestedScenarioId,
      });
    }
  }

  const coverageRatio = totalRequiredSlots === 0
    ? null
    : Number((coveredSlots / totalRequiredSlots).toFixed(4));

  return {
    page_url: resolvedPageUrl,
    total_required_slots: totalRequiredSlots,
    covered_slots: coveredSlots,
    coverage_ratio: coverageRatio,
    missing_slots: missingSlots,
  };
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toStringTokens(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const text = cleanString(raw);
    return text ? [text] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const text = cleanString(item);
    if (text) out.push(text);
  }
  return out;
}

function resolveDimensionType(
  controlKind: string,
  slotKind: EpBvaSlotKind,
): ComponentEpBvaRow['dimension_type'] {
  if (controlKind === 'permission' || controlKind === 'permission_gate') return 'permission';
  if (controlKind === 'state_transition' || controlKind === 'state_action' || STATE_SLOT_KINDS.has(slotKind)) {
    return 'state';
  }
  if (controlKind === 'link' || controlKind === 'flow' || controlKind === 'navigation') return 'flow';
  if (BVA_SLOT_KINDS.has(slotKind)) return 'BVA';
  return 'EP';
}

function hasVerifiedAssertionSignal(exec: Record<string, unknown> | null): boolean {
  if (!exec) return false;
  const detail = asPlainRecord(exec.detail);
  const totalRaw = exec.assertions_total ?? detail?.assertions_total;
  const passedRaw = exec.assertions_passed ?? detail?.assertions_passed;
  if (totalRaw !== undefined || passedRaw !== undefined) {
    const total = toFiniteNumber(totalRaw) ?? 0;
    const passed = toFiniteNumber(passedRaw) ?? 0;
    return total > 0 && passed === total;
  }
  const rows = Array.isArray(detail?.assertions)
    ? detail.assertions
    : (Array.isArray(exec.assertions) ? exec.assertions : null);
  if (rows && rows.length > 0) {
    const judged = rows.filter((item): item is Record<string, unknown> => {
      const rec = asPlainRecord(item);
      return rec !== null && typeof rec.passed === 'boolean';
    });
    if (judged.length > 0) return judged.every((item) => item.passed === true);
  }
  if (exec.assertion_verified === true && detail === null) return true;
  if (exec.evidence_complete === true || detail?.evidence_complete === true) return true;
  return false;
}

function normalizeComponentExecStatus(rawStatus: unknown, exec: Record<string, unknown> | null): string {
  const status = cleanString(rawStatus).toLowerCase();
  if (!status) return 'not_run';
  if (status === 'pass' || status === 'passed' || status === '通过') {
    if (!exec || exec.stale_evidence === true || exec.evidence_valid === false) return 'unverified';
    return hasVerifiedAssertionSignal(exec) ? 'passed' : 'unverified';
  }
  if (status === 'fail' || status === 'failed' || status === '失败' || status === 'error') return 'failed';
  if (status === 'blocked' || status === '阻塞') return 'blocked';
  if (status === 'unverified' || status === '未验证' || status === 'stale') return 'unverified';
  return 'not_run';
}

function resolveCaseDisplayId(caseItem: Record<string, unknown>): string {
  const ext = asPlainRecord(caseItem.extensions);
  return cleanString(caseItem.display_id ?? ext?.display_id);
}

interface IndexedCaseBinding {
  case_id: string;
  display_id: string;
  execution_status: string;
  evidence_complete: boolean;
  keys: Set<string>;
  scenario_ids: Set<string>;
}

function collectCaseEpBvaKeys(caseItem: Record<string, unknown>, exec: Record<string, unknown> | null): Set<string> {
  const keys = new Set<string>();
  const ext = asPlainRecord(caseItem.extensions);
  const binding = asPlainRecord(ext?.design_binding);
  const planned = asPlainRecord(caseItem.planned_links);
  const detail = asPlainRecord(exec?.detail);
  const sources = [caseItem, ext, binding, planned, exec, detail];
  for (const src of sources) {
    if (!src) continue;
    for (const token of toStringTokens(src.ep_bva_keys)) {
      keys.add(token);
    }
    for (const token of toStringTokens(src.ep_bva_slots)) {
      keys.add(token);
    }
    for (const token of toStringTokens(src.covered_slots)) {
      keys.add(token);
    }
    const controlId = cleanString(src.control_id);
    const slotKind = cleanString(src.slot_kind ?? src.ep_bva_slot);
    if (controlId && slotKind) {
      const base = `${controlId}:${slotKind}`;
      keys.add(base);
      const sample = src.slot_sample ?? src.sample;
      if (sample !== undefined && sample !== null && String(sample) !== '') {
        keys.add(`${base}:${String(sample)}`);
      }
    }
    const bindings = Array.isArray(src.ep_bva_bindings) ? src.ep_bva_bindings : [];
    for (const rawBinding of bindings) {
      const rec = asPlainRecord(rawBinding);
      if (!rec) continue;
      const cid = cleanString(rec.control_id);
      const sk = cleanString(rec.slot_kind);
      if (!cid || !sk) continue;
      const base = `${cid}:${sk}`;
      keys.add(base);
      if (rec.sample !== undefined && rec.sample !== null && String(rec.sample) !== '') {
        keys.add(`${base}:${String(rec.sample)}`);
      }
    }
  }
  return keys;
}

function collectCaseScenarioIds(caseItem: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const ext = asPlainRecord(caseItem.extensions);
  const binding = asPlainRecord(ext?.design_binding);
  const planned = asPlainRecord(caseItem.planned_links);
  const sources = [caseItem, ext, binding, planned];
  for (const src of sources) {
    if (!src) continue;
    for (const field of ['scenario_id', 'scenario', 'covers', 'scenarios']) {
      for (const token of toStringTokens(src[field])) {
        ids.add(token);
      }
    }
  }
  return ids;
}

function isComponentExecutionStale(
  caseItem: Record<string, unknown>,
  exec: Record<string, unknown> | null,
): boolean {
  if (!exec) return false;
  const detail = asPlainRecord(exec.detail);
  if (exec.stale_evidence === true || detail?.stale_evidence === true) return true;
  const caseVer = toFiniteNumber(caseItem.design_version);
  const execVer = toFiniteNumber(exec.design_version ?? detail?.design_version);
  if (caseVer !== null && execVer !== null && caseVer > execVer) return true;
  const caseRev = toFiniteNumber(caseItem.revision);
  const execRev = toFiniteNumber(exec.case_revision ?? detail?.case_revision);
  if (caseRev !== null && execRev !== null && caseRev > execRev) return true;
  const ext = asPlainRecord(caseItem.extensions);
  const binding = asPlainRecord(ext?.design_binding);
  const expectedHash = cleanString(
    exec.expected_case_content_hash
    ?? exec.bound_case_content_hash
    ?? exec.candidate_hash
    ?? detail?.expected_case_content_hash
    ?? detail?.bound_case_content_hash
    ?? detail?.candidate_hash
    ?? caseItem.expected_case_content_hash
    ?? caseItem.bound_case_content_hash
    ?? caseItem.candidate_hash
    ?? binding?.candidate_hash
    ?? caseItem.case_content_hash
    ?? caseItem.content_hash,
  );
  const evHash = cleanString(exec.case_content_hash ?? detail?.case_content_hash);
  if (expectedHash && evHash !== expectedHash) return true;
  return false;
}

function buildIndexedCaseBindings(
  cases: ReadonlyArray<Record<string, unknown>>,
  executions: ReadonlyArray<Record<string, unknown>>,
): IndexedCaseBinding[] {
  const execByCaseId = new Map<string, Record<string, unknown>>();
  for (const rawExec of executions) {
    const exec = asPlainRecord(rawExec);
    if (!exec) continue;
    const cid = cleanString(exec.case_id ?? exec.id);
    if (cid) execByCaseId.set(cid, exec);
  }
  const out: IndexedCaseBinding[] = [];
  for (const rawCase of cases) {
    const caseItem = asPlainRecord(rawCase);
    if (!caseItem) continue;
    const caseId = cleanString(caseItem.id ?? caseItem.case_id);
    if (!caseId) continue;
    const exec = execByCaseId.get(caseId) ?? null;
    const detail = asPlainRecord(exec?.detail);
    const stale = isComponentExecutionStale(caseItem, exec);
    const executionStatus = stale
      ? 'unverified'
      : normalizeComponentExecStatus(
        exec?.execution ?? exec?.status ?? detail?.execution ?? detail?.status ?? caseItem.execution_status ?? caseItem.status,
        exec,
      );
    const explicitComplete = exec?.evidence_complete ?? detail?.evidence_complete;
    const evidenceComplete = executionStatus === 'passed'
      && !stale
      && exec?.evidence_valid !== false
      && (typeof explicitComplete === 'boolean' ? explicitComplete : true);
    out.push({
      case_id: caseId,
      display_id: resolveCaseDisplayId(caseItem),
      execution_status: executionStatus,
      evidence_complete: evidenceComplete,
      keys: collectCaseEpBvaKeys(caseItem, exec),
      scenario_ids: collectCaseScenarioIds(caseItem),
    });
  }
  return out;
}

function pickBestMatchingCase(
  bindings: readonly IndexedCaseBinding[],
  baseKey: string,
  sampleKey: string,
  isRepeatedKind: boolean,
  suggestedScenarioId: string,
): IndexedCaseBinding | null {
  const matches = bindings.filter((b) => {
    if (isRepeatedKind) {
      return (sampleKey !== '' && b.keys.has(sampleKey)) || b.scenario_ids.has(suggestedScenarioId);
    }
    return b.keys.has(baseKey)
      || (sampleKey !== '' && b.keys.has(sampleKey))
      || b.scenario_ids.has(suggestedScenarioId);
  });
  if (matches.length === 0) return null;
  const completePass = matches.find((m) => m.execution_status === 'passed' && m.evidence_complete);
  if (completePass) return completePass;
  const passed = matches.find((m) => m.execution_status === 'passed');
  if (passed) return passed;
  const failed = matches.find((m) => m.execution_status === 'failed');
  if (failed) return failed;
  return matches[0] ?? null;
}

export function buildComponentEpBvaTable(input: {
  controls: readonly ControlCardInput[];
  manifests: readonly PageEpBvaGapManifest[];
  cases: ReadonlyArray<Record<string, unknown>>;
  executions: ReadonlyArray<Record<string, unknown>>;
}): ComponentEpBvaRow[] {
  const controls = Array.isArray(input.controls) ? input.controls : [];
  if (controls.length === 0) return [];
  const manifests = Array.isArray(input.manifests) ? input.manifests : [];
  const bindings = buildIndexedCaseBindings(
    Array.isArray(input.cases) ? input.cases : [],
    Array.isArray(input.executions) ? input.executions : [],
  );

  const pageUrlByControl = new Map<string, string>();
  const uniqueManifestUrls = new Set<string>();
  for (const manifest of manifests) {
    const url = cleanString(manifest.page_url);
    if (!url) continue;
    uniqueManifestUrls.add(url);
    for (const gap of manifest.missing_slots || []) {
      const cid = cleanString(gap.control_id);
      if (cid && !pageUrlByControl.has(cid)) pageUrlByControl.set(cid, url);
    }
  }
  const soleManifestUrl = uniqueManifestUrls.size === 1 ? ([...uniqueManifestUrls][0] ?? '') : '';

  const rows: ComponentEpBvaRow[] = [];
  for (const control of controls) {
    const controlId = cleanString(control.control_id);
    if (!controlId) continue;
    const slots = deriveEpBvaSlots(control);
    if (slots.length === 0) continue;

    const controlKind = resolveNormalizedKind(control);
    const featureId = cleanString(control.feature_id) || controlId;
    const componentLabel = cleanString(control.label) || controlId;
    const pageUrl = cleanString(control.page_url)
      || cleanString(control.url)
      || cleanString(control.route)
      || pageUrlByControl.get(controlId)
      || soleManifestUrl
      || '';

    const kindCounts = new Map<EpBvaSlotKind, number>();
    for (const slot of slots) {
      kindCounts.set(slot.slot_kind, (kindCounts.get(slot.slot_kind) ?? 0) + 1);
    }

    for (const slot of slots) {
      const baseKey = `${controlId}:${slot.slot_kind}`;
      const sampleKey = slot.sample !== undefined ? `${baseKey}:${String(slot.sample)}` : '';
      const isRepeatedKind = (kindCounts.get(slot.slot_kind) ?? 0) > 1;
      const partitionOrBoundId = isRepeatedKind && sampleKey ? sampleKey : baseKey;
      const fidToken = sanitizeScenarioToken(featureId) || 'CTRL';
      const slotToken = sanitizeScenarioToken(slot.slot_kind);
      const sampleToken = isRepeatedKind && slot.sample !== undefined
        ? sanitizeScenarioToken(String(slot.sample))
        : '';
      const methodToken = BVA_SLOT_KINDS.has(slot.slot_kind) ? 'BOUNDARY' : 'EQUIVALENCE';
      const suggestedScenarioId = sampleToken
        ? `${fidToken}.${methodToken}.${slotToken}.${sampleToken}`
        : `${fidToken}.${methodToken}.${slotToken}`;

      const matched = pickBestMatchingCase(bindings, baseKey, sampleKey, isRepeatedKind, suggestedScenarioId);
      rows.push({
        component_id: controlId,
        page_url: pageUrl,
        component_label: componentLabel,
        control_kind: controlKind,
        dimension_type: resolveDimensionType(controlKind, slot.slot_kind),
        partition_or_bound_id: partitionOrBoundId,
        expected_behavior: `${slot.expect}: ${slot.note}`,
        case_id: matched?.case_id ?? '',
        display_id: matched?.display_id ?? '',
        execution_status: matched?.execution_status ?? 'not_run',
        evidence_complete: matched?.evidence_complete ?? false,
      });
    }
  }
  return rows;
}
