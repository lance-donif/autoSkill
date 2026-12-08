// Validate a batch's destination tree and retain ownership of new projects until the whole import succeeds.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalPath, isInside } from './files.mjs';
import { withNamedLock, withProjectLock } from './locking.mjs';
import * as projectCatalog from './project-catalog.mjs';
import { seededKnowledgeFiles } from './project-files.mjs';
import { createProject, deleteProject, setConfig } from './projects.mjs';

export function validateKnowledgeTargets(entry, existing, root) {
  const parent = canonicalPath(join(root, 'projects'));
  const base = canonicalPath(join(parent, entry.id));
  if (!isInside(parent, base)) throw new Error('项目目录无效：' + entry.id);
  if (!existing && statSync(base, { throwIfNoEntry: false })) throw new Error(`项目目录已存在：${entry.id}`);
  const planned = new Map();
  const check = (rel, dir) => {
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel;
    if (planned.get(key) === dir) return;
    const path = canonicalPath(join(base, ...rel.split('/')));
    if (!isInside(base, path)) throw new Error('知识文件路径无效：' + rel);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (planned.has(key) || (stat && !(dir ? stat.isDirectory() : stat.isFile()))) {
      throw new Error(`知识文件与目录类型冲突：${entry.id}/${rel}（需要${dir ? '目录' : '文件'}）`);
    }
    planned.set(key, dir);
  };
  if (!existing) {
    check('knowledge', true);
    check('knowledge/raw', true);
    for (const rel of seededKnowledgeFiles()) check(rel, false);
  }
  for (const { rel } of entry.knowledgeFiles) {
    const parts = rel.split('/');
    for (let n = 1; n <= parts.length; n += 1) check(parts.slice(0, n).join('/'), n < parts.length);
  }
}

export function withSyncProjects(entries, root, callback) {
  const ids = [...new Set(entries.map((entry) => entry.id))].sort();
  const lock = (i, body) => i === ids.length ? body() : withProjectLock(ids[i], () => lock(i + 1, body), root);
  // Match createProject's catalog-then-project order. Hold the selected project
  // locks across preflight and writes so other normal writers cannot invalidate the plan.
  return withNamedLock('projects', 'catalog', () => lock(0, () => {
    const created = [];
    const applyTarget = (entry, apply) => {
      if (!projectCatalog.exists(entry.id, null, root)) {
        createProject(entry.meta?.name || entry.id, entry.meta?.start_url || entry.meta?.url || entry.config?.base_url || '',
          entry.meta?.category || '', entry.id, root);
        created.push(entry.id);
        setConfig(entry.id, entry.config || {}, root);
      }
      return apply();
    };
    try {
      return callback(applyTarget);
    } catch (error) {
      const cleanupErrors = [];
      for (const id of created.reverse()) {
        try { deleteProject(id, root); } catch (cleanup) { cleanupErrors.push(cleanup); }
      }
      if (cleanupErrors.length) {
        throw new AggregateError([error, ...cleanupErrors], `同步失败：${error.message}；无法撤销全部新建项目`);
      }
      throw error;
    }
  }), root);
}
