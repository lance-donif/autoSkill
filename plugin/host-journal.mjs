// This cache records transport observations; it never schedules or owns business work.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { truncateText } from './context-budget.mjs';

export const LIFECYCLE_FIELDS = Object.freeze([
  'phase',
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

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
}

export const hash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(ordered(value))).digest('hex');

export function scopeKeyFor(hostSessionId, agentId = 'main') {
  const cleanAgent = typeof agentId === 'string' ? agentId.trim() : '';
  return cleanAgent && cleanAgent !== 'main'
    ? JSON.stringify([hostSessionId, cleanAgent])
    : hostSessionId;
}

export function compactCoverageSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const compact = {};
  for (const key of COVERAGE_METRIC_KEYS) {
    const val = raw[key];
    if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') {
      compact[key] = typeof val === 'string' ? truncateText(val, 80) : val;
    }
  }
  return Object.keys(compact).length ? compact : null;
}

export function compactFeatureRef(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? truncateText(trimmed, 120) : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const compact = {};
  for (const key of ['id', 'feature_id', 'module', 'title', 'name', 'status', 'priority']) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) compact[key] = truncateText(val.trim(), 100);
    else if (typeof val === 'number') compact[key] = val;
  }
  return Object.keys(compact).length ? compact : null;
}

function firstDefined(sources, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of keys) {
      if (src[key] !== undefined && src[key] !== null) return src[key];
    }
  }
  return undefined;
}

function candidateSources(source) {
  if (!source || typeof source !== 'object') return [];
  const data = source.data && typeof source.data === 'object' ? source.data : null;
  return [
    source.lifecycle,
    data?.lifecycle,
    data?.step_status,
    source._step_status,
    source.step_status,
    data?.summary,
    source.summary,
    data?.design,
    source.workflow,
    data,
    source,
  ].filter((item) => item && typeof item === 'object');
}

function assignTextField(target, key, value, maxChars) {
  if (typeof value === 'string' && value.trim()) target[key] = truncateText(value.trim(), maxChars);
}

export function extractLifecycleState(source) {
  const sources = candidateSources(source);
  if (!sources.length) return null;
  const dataDesign = source?.data?.design ?? source?.design ?? null;
  const result = {};

  const projectId = firstDefined(sources, ['project_id']) ?? source?.identity?.project_id ?? source?.binding?.project_id;
  assignTextField(result, 'project_id', projectId, 120);
  const agentId = firstDefined(sources, ['agent_id']) ?? source?.identity?.agent_id;
  assignTextField(result, 'agent_id', agentId, 120);
  assignTextField(result, 'phase', firstDefined(sources, ['phase', 'current_phase', 'lifecycle_phase']), 60);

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

  return LIFECYCLE_FIELDS.some((field) => result[field] !== undefined) ? result : null;
}

export function mergeLifecycleState(saved, incoming) {
  const base = saved && typeof saved === 'object' ? saved : null;
  const patch = incoming && typeof incoming === 'object' ? incoming : null;
  if (!base && !patch) return null;
  if (!patch) return { ...base };
  const differentProject = Boolean(patch.project_id && base?.project_id && patch.project_id !== base.project_id);
  const differentAgent = Boolean(patch.agent_id && base?.agent_id && patch.agent_id !== base.agent_id);
  if (!base || differentProject || differentAgent) {
    return { ...patch };
  }
  const merged = { ...base };
  if (patch.project_id) merged.project_id = patch.project_id;
  if (patch.agent_id) merged.agent_id = patch.agent_id;
  for (const field of LIFECYCLE_FIELDS) {
    if (patch[field] !== undefined && patch[field] !== null) merged[field] = patch[field];
  }
  return merged;
}

export class HostJournal {
  constructor(workspace) {
    this.folder = join(workspace, '.local', 'host-operations', 'dsh');
    this.pending = new Map();
  }

  path(scopeKey, requestId) {
    return join(this.folder, hash([scopeKey, requestId]) + '.json');
  }

  lifecyclePath(scopeKey) {
    return join(this.folder, 'lifecycle-' + hash(scopeKey) + '.json');
  }

  async get(scopeKey, requestId) {
    try { return JSON.parse(await readFile(this.path(scopeKey, requestId), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async save(scopeKey, requestId, value) {
    await mkdir(this.folder, { recursive: true });
    const file = this.path(scopeKey, requestId);
    const temporary = file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
    return value;
  }

  async getLifecycle(scopeKey) {
    try { return JSON.parse(await readFile(this.lifecyclePath(scopeKey), 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async saveLifecycle(scopeKey, patch) {
    const extracted = extractLifecycleState(patch);
    if (!extracted) return null;
    const existing = await this.getLifecycle(scopeKey);
    const merged = { ...mergeLifecycleState(existing, extracted), updated_at: new Date().toISOString() };
    await mkdir(this.folder, { recursive: true });
    const file = this.lifecyclePath(scopeKey);
    const temporary = file + '.' + randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(merged), { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
    return merged;
  }

  async serial(scopeKey, requestId, action) {
    const key = hash([scopeKey, requestId]);
    const before = this.pending.get(key);
    const promise = (before ? before.catch(() => undefined) : Promise.resolve()).then(action);
    this.pending.set(key, promise);
    try { return await promise; }
    finally { if (this.pending.get(key) === promise) this.pending.delete(key); }
  }
}
