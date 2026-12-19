// Leaf reader for plan execution bindings & registry (breaks plan-sheet <-> plan-execution cycle).
import { statSync } from 'node:fs';
import { join } from 'node:path';
import * as dataRefs from './data-refs.mts';
import { isFile, readJsonStrict } from './files.mts';
import { localPath, workspace } from './paths.mts';
import * as taskState from './task-state.mts';

type Rec = Record<string, unknown>;

export interface PlanStoreLike extends Rec {
  task_id: string;
  project_id: string;
  session?: string;
  requirement?: string;
}

export interface RegisteredPlanEntryLike extends Rec {
  project_id: string;
  session: string;
  task_id: string;
  folder: string;
  updated_at?: string;
}

export const DEFAULT_SESSION_SENTINEL = '__default__';
export const _folder = dataRefs.resolvePlanPath;

const _readCache = new Map<string, { mtimeMs: number; size: number; value: PlanStoreLike }>();

export function registryPath(root = workspace()): string {
  return join(localPath(root), 'case-plans', 'registered.json');
}

export function readBindingFile(file: string): PlanStoreLike | null {
  taskState._watch(file);
  try {
    if (!isFile(file)) {
      _readCache.delete(file);
      return null;
    }
    const st = statSync(file);
    const hit = _readCache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = readJsonStrict(file) as PlanStoreLike;
    _readCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    _readCache.delete(file);
    return null;
  }
}

export function readRegisteredPlans(
  projectId: string,
  session = '',
  { root = workspace() } = {},
): [RegisteredPlanEntryLike | null, RegisteredPlanEntryLike[]] {
  const file = registryPath(root);
  taskState._watch(file);
  const values = isFile(file) ? (readJsonStrict(file) as RegisteredPlanEntryLike[]) : [];
  const matches: RegisteredPlanEntryLike[] = [];
  for (const value of [...values].reverse()) {
    const folder = _folder(value.folder, root);
    const bindingFile = join(folder, 'execution-bindings.json');
    if (value.project_id !== projectId || !isFile(bindingFile)) continue;
    const stored = readJsonStrict(bindingFile) as PlanStoreLike;
    if (stored.task_id === value.task_id && stored.project_id === projectId) {
      matches.push({ ...value, folder });
    }
  }
  let chosen: RegisteredPlanEntryLike | null;
  if (session === DEFAULT_SESSION_SENTINEL) {
    chosen = matches.find((v) => v.session === '') ?? null;
  } else if (session) {
    chosen = matches.find((v) => v.session === session) ?? null;
  } else {
    chosen = matches[0] ?? null;
  }
  return [chosen, matches];
}
