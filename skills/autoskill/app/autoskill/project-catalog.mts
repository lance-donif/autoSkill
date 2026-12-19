// Authoritative project metadata, configuration and login definitions.
import { join } from 'node:path';
import * as catalog from './catalog.mts';
import { databasePath, now, storage } from './database.mts';
import { isDirectory, isFile, isRecord, readJson } from './files.mts';
import { workspace } from './paths.mts';

export const DATABASE_VERSION = 2;
export const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const FILES = Object.freeze(['project.json', 'qa-config.json', 'auth.json']);

type DbConn = Parameters<typeof catalog.getProject>[0];
type ProjectDocs = Parameters<typeof catalog.putProject>[2];

export function fromFolder(folder: string): { metadata: Record<string, unknown>; config: Record<string, unknown>; auth: Record<string, unknown> } {
  const values: Array<Record<string, unknown>> = [];
  for (const name of FILES) {
    const file = join(String(folder), name);
    const exists = isFile(file);
    if (!exists && name !== 'auth.json') {
      const err: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, open '${file}'`);
      err.code = 'ENOENT';
      throw err;
    }
    const value = exists ? readJson(file, {}) : {};
    if (!isRecord(value)) throw new Error(`${file} 必须是 JSON 对象`);
    values.push(value);
  }
  return { metadata: values[0] ?? {}, config: values[1] ?? {}, auth: values[2] ?? {} };
}

function hasDataRoot(root = workspace()): boolean {
  return isFile(databasePath(root)) || isDirectory(join(root, 'projects'));
}

export function checkId(projectId: string): void {
  catalog.checkProjectId(projectId);
}

export function read(projectId: string, connection: DbConn | string | null = null, root = workspace()) {
  if (typeof connection === 'string') {
    return read(projectId, null, connection);
  }
  checkId(projectId);
  if (connection) return catalog.getProject(connection, projectId);
  if (!hasDataRoot(root)) throw new Error(`项目 ${projectId} 不存在`);
  return storage(DATABASE_VERSION, (conn: DbConn) => catalog.getProject(conn, projectId), { root });
}

export function exists(projectId: string, connection: DbConn | string | null = null, root = workspace()): boolean {
  if (typeof connection === 'string') {
    return exists(projectId, null, connection);
  }
  checkId(projectId);
  if (connection) return catalog.projectExists(connection, projectId);
  if (!hasDataRoot(root)) return false;
  return storage(DATABASE_VERSION, (conn: DbConn) => catalog.projectExists(conn, projectId), { root });
}

export function summaries(connection: DbConn | string | null = null, root = workspace()) {
  if (typeof connection === 'string') {
    return summaries(null, connection);
  }
  if (connection) return catalog.listProjects(connection);
  if (!hasDataRoot(root)) return [];
  return storage(DATABASE_VERSION, (conn: DbConn) => catalog.listProjects(conn), { root });
}

export function count(root = workspace()): number {
  if (!hasDataRoot(root)) return 0;
  return storage(DATABASE_VERSION, (conn: DbConn) => {
    const row = conn.prepare('SELECT COUNT(*) AS count FROM project_documents').get() as { count: number } | undefined;
    return row?.count ?? 0;
  }, { root });
}

export function put(connection: DbConn, projectId: string, documents: ProjectDocs | Array<Record<string, unknown>>): void {
  const docs = (Array.isArray(documents)
    ? { metadata: documents[0], config: documents[1], auth: documents[2] }
    : documents) as ProjectDocs;
  catalog.putProject(connection, projectId, docs, now());
}

export function migrate(connection: DbConn, root = workspace()): void {
  catalog.migrateProjects(connection, root, now());
}

export const from_folder = fromFolder;
