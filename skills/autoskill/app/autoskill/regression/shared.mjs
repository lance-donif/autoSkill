// Shared text, path, and case-identifier helpers for regression modules.

import { cleanToken } from '../core/text.mjs';

export { cleanToken };

export function cleanText(value) {
  return cleanToken(value);
}

export function normalizePath(value) {
  const raw = cleanText(value).replaceAll('\\', '/');
  if (!raw) return '';
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split(/[?#]/, 1)[0];
  return withoutQuery.replace(/\/+$/, '') || '/';
}

export function caseIdOf(caseObj, index) {
  return cleanText(caseObj?.case_id ?? caseObj?.id) || `case_${index + 1}`;
}

export function toLowerSet(values, transform = (v) => cleanText(v).toLowerCase()) {
  const items = Array.isArray(values) || values instanceof Set ? [...values] : (values ? [values] : []);
  const set = new Set();
  for (const item of items) {
    const token = transform(item);
    if (token) set.add(token);
  }
  return set;
}
