// Authoritative case definitions, ordering and reserved identities in SQLite.
import { join } from 'node:path';
import * as catalog from './catalog.mjs';
import { FILES as STORE_FILES, read as readStoreJson } from './core/store.mjs';
import { databasePath, now, storage } from './database.mjs';
import { isDirectory, isFile, isRecord } from './files.mjs';
import { workspace } from './paths.mjs';
import * as projectCatalog from './project-catalog.mjs';

export const DATABASE_VERSION = 3;
export const RESERVED = 'deleted-case-ids.json';
export const EXPORTS = Object.freeze(Object.values(STORE_FILES).map((name) => `testcases/${name}`));

export function dependsOn(item) {
  return [...(item?.extensions?.depends_on ?? [])];
}

function checkProject(projectId, connection) {
  if (!projectCatalog.exists(projectId, connection)) {
    throw new Error(`项目 ${projectId} 不存在`);
  }
}

export function read(projectId, connection = null, root = workspace()) {
  if (connection) return catalog.listCases(connection, projectId);
  if (!isFile(databasePath(root)) && !isDirectory(join(root, 'projects'))) {
    projectCatalog.checkId(projectId);
    throw new Error(`项目 ${projectId} 不存在`);
  }
  return storage(DATABASE_VERSION, (conn) => {
    checkProject(projectId, conn);
    return catalog.listCases(conn, projectId);
  }, { root });
}

export function getCase(projectId, caseId, root = workspace()) {
  return storage(DATABASE_VERSION, (conn) => {
    checkProject(projectId, conn);
    return catalog.getCase(conn, projectId, caseId);
  }, { root });
}

export function reserved(projectId, connection = null, root = workspace()) {
  if (connection) return catalog.reservedIds(connection, projectId);
  return storage(DATABASE_VERSION, (conn) => catalog.reservedIds(conn, projectId), { root });
}

export function reserve(connection, projectId, identities) {
  if (identities?.length) catalog.reserveIds(connection, projectId, identities, now());
}

export function fromFolder(folder) {
  const f = String(folder);
  const items = [];
  for (const [kind, filename] of Object.entries(STORE_FILES)) {
    const file = join(f, 'testcases', filename);
    const values = readStoreJson(file);
    if (!Array.isArray(values) || values.some((item) => !isRecord(item) || item.kind !== kind)) {
      throw new Error(`${file} 必须是对应类型的用例数组`);
    }
    items.push(...values);
  }
  const reservedFile = join(f, RESERVED);
  const identities = isFile(reservedFile) ? readStoreJson(reservedFile) : [];
  if (!Array.isArray(identities) || identities.some((id) => typeof id !== 'string')) {
    throw new Error(`${reservedFile} 必须是用例编号数组`);
  }
  return [items, identities];
}

export function documents(items, identities) {
  return catalog.caseDocuments(items, identities);
}

export function replace(connection, projectId, items) {
  catalog.replaceCases(connection, projectId, items, now());
}

export function migrate(connection, root = workspace()) {
  catalog.migrateCases(connection, root, now());
}

export { getCase as case };
export const depends_on = dependsOn;
export const from_folder = fromFolder;
