/**
 * Shared target, ref, sensitive-input, and form-control read semantics.
 * Reused across recorder, replay, codegen, and server routes to prevent drift.
 */

export interface SensitiveInputSpec {
  tagName?: string;
  type?: string;
  autocomplete?: string;
}

export interface RefMapEntry {
  locators?: unknown;
  [key: string]: unknown;
}

export interface FormControlOptionLike {
  textContent?: string | null;
  label?: string;
  value?: string;
}

export interface FormControlElementLike {
  tagName?: string;
  type?: string;
  autocomplete?: string;
  value?: string;
  checked?: boolean;
  innerText?: string;
  textContent?: string | null;
  selectedIndex?: number;
  selectedOptions?: ArrayLike<FormControlOptionLike>;
  options?: ArrayLike<FormControlOptionLike>;
  getAttribute?: (name: string) => string | null;
}

export const BARE_REF_RE = /^(?:f\d+)?e\d+$/i;
export const AT_REF_RE = /^@(?:f\d+)?e\d+$/i;

export const SENSITIVE_AUTOCOMPLETE_RE = /password|one-time-code|^cc-/i;

/**
 * Returns true when an input specification represents a sensitive credential/OTP/payment field.
 */
export function isSensitiveInputSpec({ tagName = '', type = '', autocomplete = '' }: SensitiveInputSpec = {}): boolean {
  const tag = String(tagName || '').toUpperCase();
  if (tag && tag !== 'INPUT') return false;
  if (String(type || '').toLowerCase() === 'password') return true;
  return SENSITIVE_AUTOCOMPLETE_RE.test(String(autocomplete || ''));
}

/**
 * Prefixes a bare ref token (e.g. "e3" or "f1e2") with "@" when that exact key exists in `refs`.
 * Leaves unknown tokens and already-prefixed tokens unchanged.
 */
export function normalizeBareRefToken(
  refs: Record<string, unknown> | null | undefined,
  token: unknown,
): unknown {
  const rawTrimmed = String(token ?? '').trim();
  if (BARE_REF_RE.test(rawTrimmed) && Object.hasOwn(refs ?? {}, rawTrimmed)) {
    return `@${rawTrimmed}`;
  }
  return token;
}

/**
 * Returns true when `token` is an `@ref` whose entry in `refs` carries custom `locators`
 * (e.g. a ref captured from a nested iframe rather than a native Playwright aria-ref).
 */
export function isNestedRef(
  refs: Record<string, RefMapEntry | unknown> | null | undefined,
  token: unknown,
): boolean {
  const raw = String(token ?? '').trim();
  if (!raw.startsWith('@')) return false;
  const key = raw.slice(1);
  if (!refs || !Object.hasOwn(refs, key)) return false;
  const entry = refs[key];
  return typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'locators');
}

/**
 * Self-contained browser function expression for reading text/value from DOM elements
 * with uniform form-control semantics:
 * - Never leaks password, OTP, or credit-card input values (returns '').
 * - Returns 'true' or 'false' for checkboxes and radios when fallback text is empty.
 * - Returns the selected option label/value for <select> instead of concatenating all options.
 * - Falls back to `el.value ?? ''` for empty text on <input>/<textarea>.
 */
export const readFormControlValueExpr = `(el, fallbackText) => {
  const tag = String(el?.tagName || '').toUpperCase();
  const text = fallbackText !== undefined ? fallbackText : (el?.innerText ?? el?.textContent ?? '');
  if (tag === 'SELECT') {
    const selected = el.selectedOptions && el.selectedOptions.length
      ? Array.from(el.selectedOptions)
      : (el.selectedIndex >= 0 && el.options ? [el.options[el.selectedIndex]] : []);
    if (selected.length) {
      return selected.map((opt) => String(opt?.textContent || opt?.label || opt?.value || '').trim()).filter(Boolean).join(', ');
    }
    return el.value ?? '';
  }
  if (!text && (tag === 'INPUT' || tag === 'TEXTAREA')) {
    if (tag === 'INPUT') {
      const type = String(el.type || '').toLowerCase();
      const autocomplete = String(el.getAttribute?.('autocomplete') || el.autocomplete || '');
      if (type === 'password' || ${SENSITIVE_AUTOCOMPLETE_RE.toString()}.test(autocomplete)) return '';
      if (type === 'checkbox' || type === 'radio') return el.checked ? 'true' : 'false';
    }
    return el.value ?? '';
  }
  return text;
}`;

/**
 * Compiled browser-safe evaluator matching `readFormControlValueExpr`.
 * Pass directly to Playwright `locator.evaluate(...)` / `handle.evaluate(...)`.
 */
export const READ_FORM_CONTROL_VALUE_FN = new Function(`return ${readFormControlValueExpr}`)() as (
  el: FormControlElementLike | null | undefined,
  fallbackText?: string,
) => string;

/**
 * Self-contained browser function expression for reading an input/textarea/select value
 * while masking sensitive credential, OTP, or payment fields (returns '').
 */
export const readSafeInputValueExpr = `(el) => {
  const isSensitive = ${isSensitiveInputSpec.toString().replace('SENSITIVE_AUTOCOMPLETE_RE', SENSITIVE_AUTOCOMPLETE_RE.toString())};
  if (isSensitive({
    tagName: el?.tagName,
    type: el?.type,
    autocomplete: el?.getAttribute?.('autocomplete') || el?.autocomplete || '',
  })) {
    return '';
  }
  return el?.value ?? '';
}`;

/**
 * Compiled browser-safe evaluator matching `readSafeInputValueExpr`.
 * Pass directly to Playwright `locator.evaluate(...)` / `handle.evaluate(...)`.
 */
export const READ_SAFE_INPUT_VALUE_FN = new Function(`return ${readSafeInputValueExpr}`)() as (
  el: FormControlElementLike | null | undefined,
) => string;
