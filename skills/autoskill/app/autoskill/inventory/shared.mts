// Shared validation, text, deduplication, and transition ID helpers for inventory modules.
import { textOrEmpty } from '../core/text.mts';
import { isRecord, sha256 } from '../files.mts';
import { InventoryError } from './constraints.mts';

export interface UniqueStringsOptions {
  limit?: number;
  collapseWhitespace?: boolean;
  mapItem?: (item: unknown) => unknown;
}

export function requireProjectId(projectId: unknown): string {
  const clean = typeof projectId === 'string' ? projectId.trim() : '';
  if (!clean) {
    throw new InventoryError('INVALID_PROJECT_ID', 'projectId must be a non-empty string');
  }
  return clean;
}

export function pickText(preferred: unknown, fallback: unknown): string {
  return String(preferred || fallback || '');
}

export function uniqueStrings(
  values: unknown,
  optionsOrLimit: number | UniqueStringsOptions = Infinity,
): string[] {
  if (!Array.isArray(values)) return [];
  const opts: UniqueStringsOptions = typeof optionsOrLimit === 'number'
    ? { limit: optionsOrLimit }
    : (isRecord(optionsOrLimit) ? (optionsOrLimit as UniqueStringsOptions) : {});
  const maxItems = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? opts.limit : Infinity;
  const collapseWhitespace = opts.collapseWhitespace !== false;
  const mapItem: (item: unknown) => unknown = typeof opts.mapItem === 'function'
    ? opts.mapItem
    : (item: unknown): unknown => (
      typeof item === 'string'
        ? item
        : isRecord(item)
          ? (item as Record<string, unknown>).name ?? (item as Record<string, unknown>).event ?? ''
          : item
    );
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of values) {
    const raw = mapItem(item);
    const base = textOrEmpty(raw);
    const text = collapseWhitespace ? base.replace(/\s+/g, ' ').trim() : base.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function transitionId(key: unknown): string {
  return `trn-${sha256(textOrEmpty(key)).slice(0, 12)}`;
}
