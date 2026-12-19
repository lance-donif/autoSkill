// Authoritative case definitions, ordering and reserved identities in SQLite.
import { join } from 'node:path';
import * as catalog from './catalog.mts';
import { FILES as STORE_FILES, read as readStoreJson } from './core/store.mts';
import { databasePath, now, storage } from './database.mts';
import { isDirectory, isFile, isRecord } from './files.mts';
import { workspace } from './paths.mts';
import * as projectCatalog from './project-catalog.mts';

export const DATABASE_VERSION = 3;
export const RESERVED = 'deleted-case-ids.json';
export const EXPORTS = Object.freeze(Object.values(STORE_FILES).map((name) => `testcases/${name}`));

type DbConn = Parameters<typeof catalog.listCases>[0];
type CaseItem = Parameters<typeof catalog.replaceCases>[2][number];

export function dependsOn(item: { extensions?: { depends_on?: string[] } } | null | undefined): string[] {
  return [...(item?.extensions?.depends_on ?? [])];
}

function checkProject(projectId: string, connection: DbConn): void {
  if (!projectCatalog.exists(projectId, connection)) {
    throw new Error(`项目 ${projectId} 不存在`);
  }
}

export function read(projectId: string, connection: DbConn | null = null, root = workspace()) {
  if (connection) return catalog.listCases(connection, projectId);
  if (!isFile(databasePath(root)) && !isDirectory(join(root, 'projects'))) {
    projectCatalog.checkId(projectId);
    throw new Error(`项目 ${projectId} 不存在`);
  }
  return storage(DATABASE_VERSION, (conn: DbConn) => {
    checkProject(projectId, conn);
    return catalog.listCases(conn, projectId);
  }, { root });
}

export function getCase(projectId: string, caseId: string, root = workspace()) {
  return storage(DATABASE_VERSION, (conn: DbConn) => {
    checkProject(projectId, conn);
    return catalog.getCase(conn, projectId, caseId);
  }, { root });
}

export function reserved(projectId: string, connection: DbConn | null = null, root = workspace()) {
  if (connection) return catalog.reservedIds(connection, projectId);
  return storage(DATABASE_VERSION, (conn: DbConn) => catalog.reservedIds(conn, projectId), { root });
}

export function reserve(connection: DbConn, projectId: string, identities: string[] | null | undefined): void {
  if (identities?.length) catalog.reserveIds(connection, projectId, identities, now());
}

export function fromFolder(folder: string): [CaseItem[], string[]] {
  const f = String(folder);
  const items: CaseItem[] = [];
  for (const [kind, filename] of Object.entries(STORE_FILES)) {
    const file = join(f, 'testcases', filename);
    const values = readStoreJson(file);
    if (!Array.isArray(values) || values.some((item) => !isRecord(item) || item.kind !== kind)) {
      throw new Error(`${file} 必须是对应类型的用例数组`);
    }
    items.push(...(values as CaseItem[]));
  }
  const reservedFile = join(f, RESERVED);
  const identities = isFile(reservedFile) ? readStoreJson(reservedFile) : [];
  if (!Array.isArray(identities) || identities.some((id) => typeof id !== 'string')) {
    throw new Error(`${reservedFile} 必须是用例编号数组`);
  }
  return [items, identities as string[]];
}

export function documents(items: CaseItem[], identities: string[]) {
  return catalog.caseDocuments(items, identities);
}

export function replace(connection: DbConn, projectId: string, items: CaseItem[]): void {
  catalog.replaceCases(connection, projectId, items, now());
}

export function migrate(connection: DbConn, root = workspace()): void {
  catalog.migrateCases(connection, root, now());
}

export { getCase as case };
export const depends_on = dependsOn;
