// Shared validation, text, deduplication, and transition ID helpers for inventory modules.
import { isRecord, sha256 } from '../files.mjs';
import { InventoryError } from './constraints.mjs';

export function requireProjectId(projectId) {
  const clean = typeof projectId === 'string' ? projectId.trim() : '';
  if (!clean) {
    throw new InventoryError('INVALID_PROJECT_ID', 'projectId must be a non-empty string');
  }
  return clean;
}

export function pickText(preferred, fallback) {
  return preferred || fallback || '';
}

export function uniqueStrings(values, optionsOrLimit = Infinity) {
  if (!Array.isArray(values)) return [];
  const opts = typeof optionsOrLimit === 'number'
    ? { limit: optionsOrLimit }
    : (isRecord(optionsOrLimit) ? optionsOrLimit : {});
  const maxItems = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : Infinity;
  const collapseWhitespace = opts.collapseWhitespace !== false;
  const mapItem = typeof opts.mapItem === 'function'
    ? opts.mapItem
    : (item) => (typeof item === 'string' ? item : isRecord(item) ? item.name ?? item.event ?? '' : item);
  const seen = new Set();
  const result = [];
  for (const item of values) {
    const raw = mapItem(item);
    const base = String(raw ?? '');
    const text = collapseWhitespace ? base.replace(/\s+/g, ' ').trim() : base.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function transitionId(key) {
  return `trn-${sha256(String(key ?? '')).slice(0, 12)}`;
}
