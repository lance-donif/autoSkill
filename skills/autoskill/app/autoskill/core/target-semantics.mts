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

const CHAIN_RICH_PREFIX_RE = /^(?:xpath|css|testid|text|label|placeholder|role)=/i;

export interface ChainedShadowSplit {
  hostSelectors: string[];
  leafToken: string;
}

/**
 * Strips matching outer single or double quotes from a selector segment value.
 */
export function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Splits a selector chain on top-level `>>` separators while respecting quotes,
 * backslash escapes, attribute brackets `[...]`, and pseudo parentheses `(...)`.
 */
export function splitSelectorChain(raw: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote = '';
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? '';
    const next = raw[i + 1] ?? '';
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        buf += next;
        i += 1;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      buf += ch;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      buf += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      buf += ch;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      buf += ch;
      continue;
    }
    if (bracketDepth === 0 && parenDepth === 0 && ch === '>' && next === '>') {
      const seg = buf.trim();
      if (seg) parts.push(seg);
      buf = '';
      i += 1;
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Converts a `testid=...` chain segment into a CSS attribute selector for Playwright/DOM chaining.
 */
export function translateChainTestIdSegment(rawSeg: string): string {
  const seg = rawSeg.trim();
  if (!/^testid=/i.test(seg)) return seg;
  const id = stripOuterQuotes(seg.slice(7));
  const escaped = id.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `[data-testid="${escaped}"]`;
}

/**
 * Normalizes a single or chained selector token for Playwright locator APIs:
 * strips `css=` prefixes and converts `testid=` segments to `[data-testid="..."]`.
 */
export function normalizeAgentSelectorChain(rawToken: string): string {
  const trimmed = rawToken.trim();
  const unwrapped = /^css=/i.test(trimmed) ? trimmed.slice(4).trim() : trimmed;
  const parts = splitSelectorChain(unwrapped);
  if (parts.length <= 1) {
    if (/^testid=/i.test(trimmed)) return translateChainTestIdSegment(trimmed);
    if (/^css=/i.test(trimmed)) return unwrapped;
    return rawToken;
  }
  return parts
    .map((seg) => {
      const clean = /^css=/i.test(seg) ? seg.slice(4).trim() : seg;
      if (/^testid=/i.test(clean)) return translateChainTestIdSegment(clean);
      return clean;
    })
    .filter(Boolean)
    .join(' >> ');
}

/**
 * Splits a chained Shadow DOM selector (`host1 >> host2 >> leaf`) into shadow host CSS
 * selectors and a typed leaf token. Returns null for non-chained tokens, `@ref`,
 * `xpath=`/`text=`/`role=` prefixed tokens, and `css=... >> nth=N`.
 */
export function splitChainedShadowTarget(rawToken: string): ChainedShadowSplit | null {
  const trimmed = String(rawToken || '').trim();
  if (!trimmed || trimmed.startsWith('@') || !trimmed.includes('>>')) return null;
  if (/^(?:xpath|text|role)=/i.test(trimmed)) return null;
  if (/^css=/i.test(trimmed) && />>\s*nth\s*=\s*-?\d+\s*$/i.test(trimmed)) return null;
  const body = /^css=/i.test(trimmed) ? trimmed.slice(4).trim() : trimmed;
  const segments = splitSelectorChain(body);
  if (segments.length < 2) return null;
  const hostSelectors = segments.slice(0, -1).map((seg) => {
    const clean = /^css=/i.test(seg) ? seg.slice(4).trim() : seg;
    if (/^testid=/i.test(clean)) return translateChainTestIdSegment(clean);
    return clean;
  });
  if (hostSelectors.some((h) => !h)) return null;
  const rawLeaf = segments.at(-1) ?? '';
  if (!rawLeaf) return null;
  const leafToken = CHAIN_RICH_PREFIX_RE.test(rawLeaf) ? rawLeaf : `css=${rawLeaf}`;
  return { hostSelectors, leafToken };
}
