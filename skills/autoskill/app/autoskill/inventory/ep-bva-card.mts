// Low-context EP/BVA Task Card generator and deterministic constraint-snapshot hasher.
// Pure functions only: zero I/O, zero `any`, erasableSyntaxOnly-safe.

import { createHash } from 'node:crypto';

export type EpBvaSlotKind =
  | 'valid'
  | 'empty_required'
  | 'min_minus_step'
  | 'min'
  | 'max'
  | 'max_plus_step'
  | 'minlength_minus_1'
  | 'minlength'
  | 'maxlength'
  | 'maxlength_plus_1'
  | 'special_chars'
  | 'option_toggle'
  | 'disabled_readonly'
  | 'invalid_accept'
  | 'submit_negative';

export interface ControlCardInput {
  control_id: string;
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
  disabled?: boolean | null;
  readonly?: boolean | null;
  multiple?: boolean | null;
  options?: readonly string[] | null;
  frame_path?: string | null;
  shadow_path?: string | null;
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
    disabled: control.disabled === true,
    readonly: control.readonly === true,
    multiple: control.multiple === true,
    options: normalizeOptions(control.options),
    frame_path: normalizeNullableString(control.frame_path),
    shadow_path: normalizeNullableString(control.shadow_path),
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
    const validSample = min !== null && max !== null
      ? Math.round(((min + max) / 2) / step) * step
      : (min !== null ? min + step : (max !== null ? max - step : 1));
    slots.push({
      slot_kind: 'valid',
      expect: 'accept',
      sample: validSample,
      note: 'Valid in-range numeric value',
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
    slots.push({
      slot_kind: 'special_chars',
      expect: 'reject',
      sample: `<script>"'`,
      note: 'Special/escaping characters check',
    });
    return slots;
  }

  if (CHOICE_KINDS.has(kind)) {
    const opts = normalizeOptions(control.options);
    slots.push({
      slot_kind: 'option_toggle',
      expect: 'state',
      ...(opts.length > 0 ? { sample: opts[0] } : {}),
      note: control.multiple === true
        ? 'Toggle multiple options and verify downstream state'
        : 'Toggle option/state and verify non-self-echo effect',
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
    const framePath = normalizeNullableString(control.frame_path);
    const shadowPath = normalizeNullableString(control.shadow_path);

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
