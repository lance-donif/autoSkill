// This cache records transport observations; it never schedules or owns business work.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { truncateText } from './context-budget.mts';

export const LIFECYCLE_FIELDS = Object.freeze([
  'phase',
  'coverage_mode',
  'frozen_case_ids',
  'design_version',
  'design_hash',
  'active_case_id',
  'coverage_summary',
  'next_pending_feature',
]);

const COVERAGE_METRIC_KEYS = Object.freeze([
  'total', 'covered', 'uncovered', 'passed', 'failed', 'blocked', 'pending',
  'total_features', 'covered_features', 'total_cases', 'executed_cases',
  'passed_cases', 'failed_cases', 'gap_count', 'coverage_rate', 'rate', 'percent', 'status',
]);

export type LifecycleRecord = Record<string, unknown>;

type ExtrasExtractor = (
  source: Record<string, unknown>,
  data: Record<string, unknown> | null,
) => unknown[];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, ordered(record[key])]));
}

export const hash = (value: unknown): string =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(ordered(value)))
    .digest('hex');

export async function readJsonOrNull(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeJsonAtomic<T>(file: string, value: T): Promise<T> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  let moved = false;
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    moved = true;
  } finally {
    if (!moved) await rm(temporary, { force: true });
  }
  return value;
}

export function scopeKeyFor(hostSessionId: string, agentId: string = 'main'): string {
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  return cleanAgent && cleanAgent !== 'main'
    ? JSON.stringify([hostSessionId, cleanAgent])
    : hostSessionId;
}

export function compactCoverageSummary(raw: unknown): Record<string, string | number | boolean> | null {
  if (!isPlainRecord(raw)) return null;
  const compact: Record<string, string | number | boolean> = {};
  for (const key of COVERAGE_METRIC_KEYS) {
    const val = raw[key];
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      compact[key] = typeof val === 'string' ? truncateText(val, 80) : val;
    }
  }
  return Object.keys(compact).length ? compact : null;
}

export function compactFeatureRef(raw: unknown): string | Record<string, string | number> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? truncateText(trimmed, 120) : null;
  }
  if (!isPlainRecord(raw)) return null;
  const compact: Record<string, string | number> = {};
  for (const key of ['id', 'feature_id', 'module', 'title', 'name', 'status', 'priority']) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) compact[key] = truncateText(val.trim(), 100);
    else if (typeof val === 'number') compact[key] = val;
  }
  return Object.keys(compact).length ? compact : null;
}

function firstDefined(sources: ReadonlyArray<Record<string, unknown>>, keys: ReadonlyArray<string>): unknown {
  for (const src of sources) {
    for (const key of keys) {
      if (src[key] !== undefined && src[key] !== null) return src[key];
    }
  }
  return undefined;
}

export function candidateObjects(
  source: unknown,
  extras: ExtrasExtractor | null = null,
): Record<string, unknown>[] {
  if (!isPlainRecord(source)) return [];
  const data = isPlainRecord(source.data) ? source.data : null;
  const middle = extras
    ? extras(source, data)
    : [data?.summary, source.summary, data?.design, source.workflow];
  return [
    source.lifecycle,
    data?.lifecycle,
    data?.step_status,
    source._step_status,
    source.step_status,
    ...middle,
    data,
    source,
  ].filter((item): item is Record<string, unknown> => isPlainRecord(item));
}

function assignTextField(target: Record<string, unknown>, key: string, value: unknown, maxChars: number): void {
  if (typeof value === 'string' && value.trim()) target[key] = truncateText(value.trim(), maxChars);
}

export function extractLifecycleState(source: unknown): LifecycleRecord | null {
  const sources = candidateObjects(source);
  if (!sources.length) return null;
  const sourceRecord = isPlainRecord(source) ? source : null;
  const dataRecord = sourceRecord && isPlainRecord(sourceRecord.data) ? sourceRecord.data : null;
  const dataDesign = (dataRecord && isPlainRecord(dataRecord.design) ? dataRecord.design : null)
    ?? (sourceRecord && isPlainRecord(sourceRecord.design) ? sourceRecord.design : null);
  const identityRecord = sourceRecord && isPlainRecord(sourceRecord.identity) ? sourceRecord.identity : null;
  const bindingRecord = sourceRecord && isPlainRecord(sourceRecord.binding) ? sourceRecord.binding : null;
  const result: LifecycleRecord = {};

  const projectId = firstDefined(sources, ['project_id']) ?? identityRecord?.project_id ?? bindingRecord?.project_id;
  assignTextField(result, 'project_id', projectId, 120);
  const agentId = firstDefined(sources, ['agent_id']) ?? identityRecord?.agent_id;
  assignTextField(result, 'agent_id', agentId, 120);
  assignTextField(result, 'phase', firstDefined(sources, ['phase', 'current_phase', 'lifecycle_phase']), 60);

  let coverageMode: 'targeted' | 'full_coverage' | null = null;
  const frozenIds = new Set<string>();
  for (const src of sources) {
    if (src.coverage_mode === 'full_coverage') coverageMode = 'full_coverage';
    else if (src.coverage_mode === 'targeted' && coverageMode === null) coverageMode = 'targeted';
    if (Array.isArray(src.frozen_case_ids)) {
      for (const item of src.frozen_case_ids) {
        if (typeof item === 'string' && item.trim()) frozenIds.add(truncateText(item.trim(), 120));
      }
    }
  }
  if (coverageMode) result.coverage_mode = coverageMode;
  if (frozenIds.size) result.frozen_case_ids = [...frozenIds];
  if (sourceRecord?.replace_frozen_case_ids === true) result.replace_frozen_case_ids = true;

  const designVersion = firstDefined(sources, ['design_version']) ?? dataDesign?.version;
  if (typeof designVersion === 'number' || (typeof designVersion === 'string' && designVersion.trim())) {
    result.design_version = designVersion;
  }

  assignTextField(result, 'design_hash', firstDefined(sources, ['design_hash']) ?? dataDesign?.hash, 80);
  assignTextField(result, 'active_case_id', firstDefined(sources, ['active_case_id', 'current_case_id']), 80);

  const coverage = compactCoverageSummary(firstDefined(sources, ['coverage_summary', 'coverage']));
  if (coverage) result.coverage_summary = coverage;

  const nextFeature = compactFeatureRef(firstDefined(sources, ['next_pending_feature', 'next_feature']));
  if (nextFeature) result.next_pending_feature = nextFeature;

  return LIFECYCLE_FIELDS.some((field) => result[field] !== undefined) || result.replace_frozen_case_ids === true
    ? result
    : null;
}

export function mergeLifecycleState(saved: unknown, incoming: unknown): LifecycleRecord | null {
  const base = isPlainRecord(saved) ? saved : null;
  const patch = isPlainRecord(incoming) ? incoming : null;
  if (!base && !patch) return null;
  if (!patch) return { ...base };
  const differentProject = Boolean(patch.project_id && base?.project_id && patch.project_id !== base.project_id);
  const differentAgent = Boolean(patch.agent_id && base?.agent_id && patch.agent_id !== base.agent_id);
  if (!base || differentProject || differentAgent) {
    const clean: LifecycleRecord = { ...patch };
    Reflect.deleteProperty(clean, 'replace_frozen_case_ids');
    return clean;
  }
  const merged: LifecycleRecord = { ...base };
  if (patch.project_id) merged.project_id = patch.project_id;
  if (patch.agent_id) merged.agent_id = patch.agent_id;
  const toVersion = (raw: unknown): number =>
    raw !== null && raw !== undefined && raw !== '' && (typeof raw !== 'string' || raw.trim() !== '')
      ? Number(raw)
      : Number.NaN;
  const baseVer = toVersion(base.design_version);
  const patchVer = toVersion(patch.design_version);
  const isStaleFrozenReplace =
    patch.replace_frozen_case_ids === true
    && Number.isFinite(baseVer)
    && Number.isFinite(patchVer)
    && patchVer < baseVer;
  for (const field of LIFECYCLE_FIELDS) {
    if (field === 'coverage_mode') {
      if (base.coverage_mode === 'full_coverage' || patch.coverage_mode === 'full_coverage') {
        merged.coverage_mode = 'full_coverage';
      } else if (patch.coverage_mode === 'targeted') {
        merged.coverage_mode = 'targeted';
      }
      continue;
    }
    if (field === 'frozen_case_ids') {
      const prevIds = Array.isArray(base.frozen_case_ids)
        ? base.frozen_case_ids.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        : [];
      const nextIds = Array.isArray(patch.frozen_case_ids)
        ? patch.frozen_case_ids.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        : [];
      if (patch.replace_frozen_case_ids === true) {
        if (!isStaleFrozenReplace) {
          if (nextIds.length) merged.frozen_case_ids = [...new Set(nextIds)];
          else Reflect.deleteProperty(merged, 'frozen_case_ids');
        }
        continue;
      }
      if (prevIds.length || nextIds.length) merged.frozen_case_ids = [...new Set([...prevIds, ...nextIds])];
      continue;
    }
    if (isStaleFrozenReplace && (field === 'design_version' || field === 'design_hash')) {
      continue;
    }
    if (field === 'design_version' && typeof patch[field] === 'string' && !patch[field].trim()) {
      continue;
    }
    if (patch[field] !== undefined && patch[field] !== null) merged[field] = patch[field];
  }
  return merged;
}

export class HostJournal {
  folder: string;
  pending: Map<string, Promise<unknown>>;

  constructor(workspace: string) {
    this.folder = join(workspace, '.local', 'host-operations', 'dsh');
    this.pending = new Map<string, Promise<unknown>>();
  }

  path(scopeKey: string, requestId: string): string {
    return join(this.folder, hash([scopeKey, requestId]) + '.json');
  }

  lifecyclePath(scopeKey: string): string {
    return join(this.folder, 'lifecycle-' + hash(scopeKey) + '.json');
  }

  async get(scopeKey: string, requestId: string): Promise<unknown> {
    return await readJsonOrNull(this.path(scopeKey, requestId));
  }

  async save<T>(scopeKey: string, requestId: string, value: T): Promise<T> {
    return await writeJsonAtomic(this.path(scopeKey, requestId), value);
  }

  async getLifecycle(scopeKey: string): Promise<unknown> {
    return await readJsonOrNull(this.lifecyclePath(scopeKey));
  }

  saveLifecycle(scopeKey: string, patch: unknown): Promise<LifecycleRecord | null> {
    const extracted = extractLifecycleState(patch);
    if (!extracted) return Promise.resolve(null);
    return this.serial(scopeKey, '__lifecycle__', async () => {
      const existing = await this.getLifecycle(scopeKey);
      const merged: LifecycleRecord = { ...mergeLifecycleState(existing, extracted), updated_at: new Date().toISOString() };
      return writeJsonAtomic(this.lifecyclePath(scopeKey), merged);
    });
  }

  async serial<T>(scopeKey: string, requestId: string, action: () => Promise<T> | T): Promise<T> {
    const key = hash([scopeKey, requestId]);
    const before = this.pending.get(key);
    const promise = (before ? before.catch(() => undefined) : Promise.resolve()).then(action);
    this.pending.set(key, promise);
    try { return await promise; }
    finally { if (this.pending.get(key) === promise) this.pending.delete(key); }
  }
}
