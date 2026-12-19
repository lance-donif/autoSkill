// Shared text, path, and case-identifier helpers for regression modules.

import { cleanToken } from '../core/text.mts';

export { cleanToken };

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cleanText(value: unknown): string {
  return cleanToken(value);
}

export function normalizePath(value: unknown): string {
  const raw = cleanText(value).replaceAll('\\', '/');
  if (!raw) return '';
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split(/[?#]/, 1)[0] ?? '';
  return withoutQuery.replace(/\/+$/, '') || '/';
}

export function caseIdOf(caseObj: unknown, index: number): string {
  const rec = isRecord(caseObj) ? caseObj : null;
  return cleanText(rec?.case_id ?? rec?.id) || `case_${index + 1}`;
}

export function toLowerSet(
  values: unknown,
  transform: (v: unknown) => string = (v) => cleanText(v).toLowerCase(),
): Set<string> {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const set = new Set<string>();
  for (const item of items) {
    const token = transform(item);
    if (token) set.add(token);
  }
  return set;
}
