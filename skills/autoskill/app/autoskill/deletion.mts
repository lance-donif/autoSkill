// Safely delete cases, runs, or expired workspace artifacts under execution locks.
import { mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { now, rows, transaction, withConnection } from './database.mts';
import { isDirectory, isFile, isInside, } from './files.mts';
import { withProjectLock } from './locking.mts';
import { tryLock } from './native-locks.mts';
import { localPath, workspace } from './paths.mts';
import { cases as readProjectCases, deleteCase as deleteSingleCase, dependsOn, getProject, saveCases } from './projects.mts';

export const IDENTITY = 'autoskill.deletion.v1';

type DbConn = Parameters<typeof transaction>[0];

interface CaseLike {
  id: string;
  lifecycle?: string;
  extensions?: {
    depends_on?: string[];
    postconditions?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface RunRowLike {
  id: string;
  status?: string;
  created_at?: string;
}

function executionLockFile(projectId: string, rootDir = workspace()): string {
  const dir = join(localPath(rootDir), 'locks');
  mkdirSync(dir, { recursive: true });
  return join(dir, `exec-${projectId}.lock`);
}

export function executionGuard<T>(projectId: string, callback: () => T, { root = workspace() }: { root?: string } = {}): T {
  const lockFile = executionLockFile(projectId, root);
  const release = tryLock(lockFile, true);
  if (!release) {
    throw new Error(`项目 ${projectId} 正在执行中，暂不能执行删除或清理操作`);
  }
  try {
    return callback();
  } finally {
    try {
      release();
    } catch {
      // OS releases lock on handle close.
    }
  }
}

export function deleteCases(
  projectId: string,
  caseIds: string | string[],
  { root = workspace(), pruneDependencies = false }: { root?: string; pruneDependencies?: boolean } = {},
) {
  getProject(projectId, { root });
  const ids = new Set((Array.isArray(caseIds) ? caseIds : [caseIds]).map((id) => String(id || '').trim()).filter(Boolean));
  if (ids.size === 0) return { project_id: projectId, deleted: [] as string[], remaining: readProjectCases(projectId, { root }).length };

  return executionGuard(projectId, () => withProjectLock(projectId, () => {
    const existing = readProjectCases(projectId, { activeOnly: false, root }) as CaseLike[];
    const existingIds = new Set(existing.map((c) => c.id));
    // Validate the whole selection before deleting anything. An explicitly pruned
    // prerequisite is supported; outgoing postconditions have no pruning operation.
    const blockers: string[] = [];
    for (const item of existing) {
      if (ids.has(item.id) || item.lifecycle !== 'active') continue;
      const deps = pruneDependencies ? [] : (dependsOn(item) as string[]);
      const references = [...deps, ...(item.extensions?.postconditions ?? [])];
      const blocked = [...new Set(references.filter((id) => ids.has(id) && existingIds.has(id)))];
      if (blocked.length) blockers.push(`${item.id} 仍引用 ${blocked.join('、')}`);
    }
    if (blockers.length) throw new Error(`不能删除仍在使用的用例：${blockers.join('；')}。请先调整依赖，或一起选择需要删除的用例。`);
    const deleted: string[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      if (existingIds.has(id)) {
        deleteSingleCase(projectId, id, root);
        deleted.push(id);
      } else {
        notFound.push(id);
      }
    }
    let remaining = readProjectCases(projectId, { activeOnly: false, root }) as CaseLike[];
    if (pruneDependencies && deleted.length > 0) {
      const changed: CaseLike[] = [];
      for (const item of remaining) {
        const deps = item.extensions?.depends_on;
        if (Array.isArray(deps) && deps.some((d) => ids.has(d))) {
          const copy = structuredClone(item);
          copy.extensions = { ...copy.extensions, depends_on: deps.filter((d) => !ids.has(d)) };
          changed.push(copy);
        }
      }
      if (changed.length > 0) {
        saveCases(projectId, changed, { root });
        remaining = readProjectCases(projectId, { activeOnly: false, root }) as CaseLike[];
      }
    }
    return {
      project_id: projectId,
      deleted,
      not_found: notFound,
      remaining: remaining.length,
    };
  }, root), { root });
}

export function deleteRuns(projectId: string, runIds: string | string[], { root = workspace() }: { root?: string } = {}) {
  getProject(projectId, { root });
  const ids = [...new Set((Array.isArray(runIds) ? runIds : [runIds]).map((id) => String(id || '').trim()).filter(Boolean))];
  if (ids.length === 0) return { project_id: projectId, deleted: [] as string[], removed_dirs: [] as string[] };

  return executionGuard(projectId, () => withProjectLock(projectId, () => {
    const deleted: string[] = [];
    withConnection((connection: DbConn) => transaction(connection, () => {
      const stmt = connection.prepare('DELETE FROM runs WHERE id=? AND project_id=?');
      for (const runId of ids) {
        const res = stmt.run(runId, projectId);
        if (Number(res.changes) > 0) deleted.push(runId);
      }
    }), { root });

    const removedDirs: string[] = [];
    const runsRoot = resolvePath(join(localPath(root), 'runs'));
    for (const runId of deleted) {
      const target = join(runsRoot, runId);
      if (isInside(runsRoot, target) && isDirectory(target)) {
        rmSync(target, { recursive: true, force: true });
        removedDirs.push(target);
      }
      const pack = join(localPath(root), 'error-packs', `${runId}.zip`);
      if (isFile(pack)) unlinkSync(pack);
    }
    return { project_id: projectId, deleted, removed_dirs: removedDirs };
  }, root), { root });
}

export function cleanup(
  projectId: string,
  { keepRuns = 20, maxAgeDays = 30, root = workspace(), nowMs = Date.now() }: { keepRuns?: number; maxAgeDays?: number; root?: string; nowMs?: number } = {},
) {
  getProject(projectId, { root });
  const runRows = (rows as unknown as (sql: string, args: unknown[], root: string) => RunRowLike[])(
    'SELECT id, status, created_at FROM runs WHERE project_id=? ORDER BY created_at DESC',
    [projectId],
    root,
  );
  const cutoffMs = nowMs - maxAgeDays * 86400 * 1000;
  const expired: string[] = [];
  runRows.forEach((row, index) => {
    if (index < keepRuns) return;
    const ts = Date.parse(row.created_at || '');
    if (Number.isFinite(ts) && ts < cutoffMs) expired.push(row.id);
    else if (!Number.isFinite(ts) && index >= keepRuns) expired.push(row.id);
  });
  const runResult = deleteRuns(projectId, expired, { root });
  return {
    project_id: projectId,
    deleted_runs: runResult.deleted,
    kept_runs: runRows.length - runResult.deleted.length,
    cleaned_at: now(),
  };
}

interface SweepDeps {
  jobs?: { sweep?: (opts: { maxAgeDays: number; root: string }) => unknown } | null;
}

let registeredJobsSweeper: SweepDeps['jobs'] = null;

export function registerJobsSweeper(sweeper: SweepDeps['jobs']): void {
  registeredJobsSweeper = sweeper ?? null;
}

export async function sweep({ maxAgeDays = 7, root = workspace(), nowMs = Date.now(), deps = {} }: { maxAgeDays?: number; root?: string; nowMs?: number; deps?: SweepDeps } = {}) {
  const cutoffMs = nowMs - maxAgeDays * 86400 * 1000;
  const removed: string[] = [];
  const tempDirs = [
    join(localPath(root), 'tmp'),
    join(localPath(root), 'requests'),
  ];
  for (const dir of tempDirs) {
    if (!isDirectory(dir)) continue;
    const base = resolvePath(dir);
    for (const name of readdirSync(base)) {
      const full = join(base, name);
      if (!isInside(base, full)) continue;
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoffMs) {
          rmSync(full, { recursive: true, force: true });
          removed.push(full);
        }
      } catch {
        // Ignore vanished files.
      }
    }
  }

  const jobsMod = deps.jobs ?? registeredJobsSweeper;
  let sweptJobs = 0;
  if (jobsMod && typeof jobsMod.sweep === 'function') {
    sweptJobs = Number(await jobsMod.sweep({ maxAgeDays, root })) || 0;
  }

  return { removed, swept_jobs: sweptJobs, swept_at: now() };
}

