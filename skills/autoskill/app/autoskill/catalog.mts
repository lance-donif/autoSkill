// SQLite project documents and case definitions also serve as the source for share exports.
import { textOrEmpty } from './core/text.mts';
import type { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDirectory, isFile, isRecord, readJson, stableJson } from './files.mts';
import { localPath } from './paths.mts';
import { is_replayable } from './replay/ir.mts';

type JsonObject = Record<string, unknown>;
type ProjectDocuments = { metadata: JsonObject; config: JsonObject; auth: JsonObject };
type CaseRecord = JsonObject & {
  id: string;
  kind: string;
  title: string;
  module: string;
  priority: string;
  revision: number;
  lifecycle: string;
  extensions?: {
    depends_on?: string[];
    category?: string;
    anchor_node_id?: string;
    case_key?: string;
    [key: string]: unknown;
  };
};
type ExistingCaseRow = {
  case_id: string;
  created_at?: string | null;
  archived_at?: string | null;
  case_key?: string | null;
};

interface DuplicateCaseKeyError extends Error {
  code: string;
  existing_case_id: string;
  case_key: string;
}

function makeDuplicateCaseKeyError(caseKey: string, existingCaseId: string, conflictingCaseId: string): DuplicateCaseKeyError {
  const err = new Error(
    `重复业务用例键（${caseKey}）：项目内已存在用例 ${existingCaseId}，不能重复新建 ${conflictingCaseId}；请复用或通过 update:${existingCaseId} 原地升级`,
  ) as DuplicateCaseKeyError;
  err.code = 'DUPLICATE_CASE_KEY';
  err.existing_case_id = existingCaseId;
  err.case_key = caseKey;
  return err;
}

function readCaseAnchorNodeId(item: CaseRecord): string {
  const raw = item.extensions?.anchor_node_id ?? item.anchor_node_id;
  return typeof raw === 'string' ? raw.trim() : '';
}

function readCaseKey(item: CaseRecord): string | null {
  const raw = item.extensions?.case_key ?? item.case_key;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

export const FILES = Object.freeze({ ui: 'functional-cases.json', api: 'api-cases.json' });
const RESERVED = 'deleted-case-ids.json';
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function checkProjectId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !PROJECT_ID.test(id)) throw new Error('项目标识只能使用小写字母、数字和短横线');
}

export function projectExists(connection: DatabaseSync, projectId: string): boolean {
  checkProjectId(projectId);
  return Boolean(connection.prepare('SELECT 1 FROM project_documents WHERE project_id=?').get(projectId));
}

export function getProject(connection: DatabaseSync, projectId: string): ProjectDocuments {
  checkProjectId(projectId);
  const row = connection.prepare('SELECT metadata,config,auth FROM project_documents WHERE project_id=?').get(projectId) as
    | { metadata: string; config: string; auth: string }
    | undefined;
  if (!row) throw new Error(`项目 ${projectId} 不存在`);
  return { metadata: JSON.parse(row.metadata) as JsonObject, config: JSON.parse(row.config) as JsonObject, auth: JSON.parse(row.auth) as JsonObject };
}

export function listProjects(connection: DatabaseSync): Array<{ id: string; name: string; base_url: string; config: string }> {
  return (connection.prepare(`SELECT p.id,p.name,p.base_url,d.config FROM project_documents d
    JOIN projects p ON p.id=d.project_id ORDER BY p.id`).all() as Array<{ id: string; name: string; base_url: string; config: string }>)
    .map((row) => ({ ...row }));
}

export function listProjectDocuments(connection: DatabaseSync): Array<{ id: string; name: string; base_url: string; metadata: string; config: string; auth: string }> {
  return (connection.prepare(`SELECT p.id,p.name,p.base_url,d.metadata,d.config,d.auth FROM project_documents d
    JOIN projects p ON p.id=d.project_id ORDER BY p.id`).all() as Array<{ id: string; name: string; base_url: string; metadata: string; config: string; auth: string }>)
    .map((row) => ({ ...row }));
}

export function putProject(connection: DatabaseSync, projectId: string, { metadata, config, auth }: ProjectDocuments, stamp: string): void {
  checkProjectId(projectId);
  const summary = connection.prepare(`INSERT INTO projects (id,name,category,base_url,created_at,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,
      base_url=excluded.base_url,updated_at=excluded.updated_at WHERE projects.name IS NOT excluded.name
      OR projects.category IS NOT excluded.category OR projects.base_url IS NOT excluded.base_url`);
  summary.run(
    projectId,
    String(metadata.name || projectId),
    textOrEmpty(metadata.category),
    textOrEmpty(config.base_url),
    String(metadata.created_at || stamp),
    stamp,
  );
  const documents = connection.prepare(`INSERT INTO project_documents (project_id,metadata,config,auth) VALUES(?,?,?,?)
    ON CONFLICT(project_id) DO UPDATE SET metadata=excluded.metadata,config=excluded.config,auth=excluded.auth
    WHERE project_documents.metadata IS NOT excluded.metadata OR project_documents.config IS NOT excluded.config
      OR project_documents.auth IS NOT excluded.auth`);
  documents.run(projectId, stableJson(metadata), stableJson(config), stableJson(auth));
}

function projectFromFolder(folder: string): ProjectDocuments {
  const entries: ReadonlyArray<readonly [keyof ProjectDocuments, string]> = [
    ['metadata', 'project.json'],
    ['config', 'qa-config.json'],
    ['auth', 'auth.json'],
  ];
  const documents: Partial<ProjectDocuments> = {};
  for (const [key, filename] of entries) {
    const file = join(folder, filename);
    const value: unknown = readJson(file, key === 'auth' ? {} : undefined);
    if (!isRecord(value)) throw new Error(`${file} 必须是 JSON 对象`);
    documents[key] = value;
  }
  return documents as ProjectDocuments;
}

export function migrateProjects(connection: DatabaseSync, root: string, stamp: string): void {
  const folder = join(root, 'projects');
  if (!isDirectory(folder)) return;
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    if (!PROJECT_ID.test(name) || !isFile(join(path, 'project.json'))) continue;
    try {
      putProject(connection, name, projectFromFolder(path), stamp);
    } catch (error) {
      throw new Error(`无法迁移项目 ${name} 的配置：${errorMessage(error)}`, { cause: error });
    }
  }
}

export function listCases(connection: DatabaseSync, projectId: string): CaseRecord[] {
  return (connection.prepare('SELECT payload FROM case_definitions WHERE project_id=? ORDER BY kind DESC,position')
    .all(projectId) as Array<{ payload: string }>).map(({ payload }) => JSON.parse(payload) as CaseRecord);
}

export function getCase(connection: DatabaseSync, projectId: string, caseId: string): CaseRecord {
  const row = connection.prepare('SELECT payload FROM case_definitions WHERE project_id=? AND case_id=?').get(projectId, caseId) as
    | { payload: string }
    | undefined;
  if (!row) throw new Error(`用例 ${caseId} 不存在`);
  return JSON.parse(row.payload) as CaseRecord;
}

export function findActiveCase(connection: DatabaseSync, projectId: string, caseId: unknown): CaseRecord | null {
  if (typeof caseId !== 'string' || !caseId) return null;
  const row = connection.prepare(
    `SELECT d.payload FROM cases c
     JOIN case_definitions d ON d.project_id=c.project_id AND d.case_id=c.case_id
     WHERE c.project_id=? AND c.case_id=? AND c.lifecycle='active'`,
  ).get(projectId, caseId) as { payload: string } | undefined;
  return row ? JSON.parse(row.payload) as CaseRecord : null;
}

export function reservedIds(connection: DatabaseSync, projectId: string): string[] {
  return (connection.prepare('SELECT case_id FROM deleted_cases WHERE project_id=? ORDER BY case_id').all(projectId) as Array<{ case_id: string }>)
    .map(({ case_id }) => case_id);
}

export function reserveIds(connection: DatabaseSync, projectId: string, identities: Iterable<string>, stamp: string): void {
  const insert = connection.prepare('INSERT OR IGNORE INTO deleted_cases(project_id,case_id,deleted_at) VALUES(?,?,?)');
  for (const id of identities) {
    insert.run(projectId, id, stamp);
  }
}

export function caseDocuments(items: ReadonlyArray<CaseRecord>, identities: string[]): Record<string, CaseRecord[] | string[]> {
  const result: Record<string, CaseRecord[] | string[]> = Object.fromEntries(
    Object.entries(FILES).map(([kind, name]) => [`testcases/${name}`, items.filter((item) => item.kind === kind)]),
  );
  if (identities.length) result[RESERVED] = identities;
  return result;
}

function fromFolder(folder: string): { cases: CaseRecord[]; ids: string[] } {
  const cases: CaseRecord[] = [];
  for (const [kind, filename] of Object.entries(FILES)) {
    const file = join(folder, 'testcases', filename);
    const values: unknown = readJson(file, undefined);
    if (!Array.isArray(values) || values.some((item) => !isRecord(item) || item.kind !== kind)) {
      throw new Error(`${file} 必须是对应类型的用例数组`);
    }
    cases.push(...(values as CaseRecord[]));
  }
  const file = join(folder, RESERVED);
  const ids: unknown = readJson(file, []);
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new Error(`${file} 必须是用例编号数组`);
  return { cases, ids: ids as string[] };
}

function caseIndex(connection: DatabaseSync, projectId: string, items: ReadonlyArray<CaseRecord>, seen: Set<string>, stamp: string): void {
  const activeKeyOwners = new Map<string, string>();
  for (const item of items) {
    if (item.lifecycle !== 'active') continue;
    const key = readCaseKey(item);
    if (!key) continue;
    const priorOwner = activeKeyOwners.get(key);
    if (priorOwner && priorOwner !== item.id) {
      throw makeDuplicateCaseKeyError(key, priorOwner, item.id);
    }
    activeKeyOwners.set(key, item.id);
  }
  const previous = connection.prepare('SELECT * FROM cases WHERE project_id=?').all(projectId) as unknown as ExistingCaseRow[];
  const known = new Map<string, ExistingCaseRow>(previous.map((entry) => [entry.case_id, entry]));
  // Delete removed rows before upserting so key handoffs to a replacement case_id never trip the partial unique index.
  const remove = connection.prepare('DELETE FROM cases WHERE project_id=? AND case_id=?');
  for (const id of known.keys()) {
    if (!seen.has(id)) remove.run(projectId, id);
  }
  // Clear case_key on kept rows whose key is changing or being handed off so swaps within one replaceCases call stay atomic.
  const clearKey = connection.prepare('UPDATE cases SET case_key=NULL WHERE project_id=? AND case_id=?');
  for (const item of items) {
    const existing = known.get(item.id);
    if (!existing || !existing.case_key) continue;
    const nextKey = item.lifecycle === 'active' ? readCaseKey(item) : null;
    if (existing.case_key !== nextKey) {
      clearKey.run(projectId, item.id);
    }
  }
  const write = connection.prepare(`INSERT INTO cases (project_id,case_id,kind,title,module,priority,category,revision,
    lifecycle,replayable,depends_on,anchor_node_id,case_key,created_at,archived_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,title=excluded.title,module=excluded.module,
      priority=excluded.priority,category=excluded.category,revision=excluded.revision,lifecycle=excluded.lifecycle,
      replayable=excluded.replayable,depends_on=excluded.depends_on,anchor_node_id=excluded.anchor_node_id,
      case_key=excluded.case_key,archived_at=excluded.archived_at
    WHERE cases.kind IS NOT excluded.kind OR cases.title IS NOT excluded.title OR cases.module IS NOT excluded.module
      OR cases.priority IS NOT excluded.priority OR cases.category IS NOT excluded.category
      OR cases.revision IS NOT excluded.revision OR cases.lifecycle IS NOT excluded.lifecycle
      OR cases.replayable IS NOT excluded.replayable OR cases.depends_on IS NOT excluded.depends_on
      OR cases.anchor_node_id IS NOT excluded.anchor_node_id OR cases.case_key IS NOT excluded.case_key
      OR cases.archived_at IS NOT excluded.archived_at`);
  for (const item of items) {
    const existing = known.get(item.id);
    const archivedAt = item.lifecycle === 'active' ? null : existing?.archived_at || stamp;
    const dependencies = (item.extensions?.depends_on ?? []).map((id) => JSON.stringify(id)).join(', ');
    const anchorNodeId = readCaseAnchorNodeId(item);
    const caseKey = readCaseKey(item);
    write.run(projectId, item.id, item.kind, item.title, item.module, item.priority, item.extensions?.category ?? '',
      item.revision, item.lifecycle, Number(is_replayable(item)), `[${dependencies}]`, anchorNodeId, caseKey,
      existing?.created_at ?? stamp, archivedAt);
  }
}

export function replaceCases(connection: DatabaseSync, projectId: string, items: ReadonlyArray<CaseRecord>, stamp: string): void {
  const known = connection.prepare('SELECT case_id FROM case_definitions WHERE project_id=?').all(projectId) as Array<{ case_id: string }>;
  const seen = new Set(items.map(({ id }) => id));
  if (seen.size !== items.length) throw new Error('重复用例ID');
  const write = connection.prepare(`INSERT INTO case_definitions (project_id,case_id,kind,position,payload) VALUES(?,?,?,?,?)
    ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,position=excluded.position,payload=excluded.payload
    WHERE case_definitions.kind IS NOT excluded.kind OR case_definitions.position IS NOT excluded.position
      OR case_definitions.payload IS NOT excluded.payload`);
  for (const [position, item] of items.entries()) {
    write.run(projectId, item.id, item.kind, position, stableJson(item));
  }
  const remove = connection.prepare('DELETE FROM case_definitions WHERE project_id=? AND case_id=?');
  for (const { case_id } of known) {
    if (!seen.has(case_id)) remove.run(projectId, case_id);
  }
  caseIndex(connection, projectId, items, seen, stamp);
}

export function migrateCases(connection: DatabaseSync, root: string, stamp: string): void {
  for (const { id } of listProjects(connection)) {
    try {
      const { cases, ids } = fromFolder(join(root, 'projects', id));
      replaceCases(connection, id, cases, stamp);
      reserveIds(connection, id, ids, stamp);
    } catch (error) {
      throw new Error(`无法迁移项目 ${id} 的用例：${errorMessage(error)}`, { cause: error });
    }
  }
}

export function migrateAccounts(connection: DatabaseSync, root: string): void {
  const file = join(localPath(root), 'platform-accounts.json');
  if (!isFile(file)) return;
  try {
    const value: unknown = readJson(file);
    if (!isRecord(value)) throw new Error();
    const { platforms = {}, accounts = {}, schema = 1 } = value;
    const version = Number(schema || 1);
    if (!isRecord(platforms) || !isRecord(accounts) || !Number.isInteger(version)) throw new Error();
    connection.prepare(`INSERT INTO platform_account_catalog(id,payload) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload != excluded.payload`)
      .run(stableJson({ schema: version, platforms, accounts }));
  } catch (error) {
    const code = errorCode(error);
    if (code && code !== 'ERR_SQLITE_ERROR') throw error;
    throw new Error(`无法迁移旧平台账号库，请检查文件：${file}`, { cause: error });
  }
}
