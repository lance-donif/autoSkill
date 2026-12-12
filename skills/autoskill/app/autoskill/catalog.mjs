// SQLite project documents and case definitions also serve as the source for share exports.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDirectory, isFile, isRecord, readJson, stableJson } from './files.mjs';
import { localPath } from './paths.mjs';
import { is_replayable } from './replay/ir.mjs';

export const FILES = Object.freeze({ ui: 'functional-cases.json', api: 'api-cases.json' });
const RESERVED = 'deleted-case-ids.json';
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function checkProjectId(id) {
  if (typeof id !== 'string' || !PROJECT_ID.test(id)) throw new Error('项目标识只能使用小写字母、数字和短横线');
}

export function projectExists(connection, projectId) {
  checkProjectId(projectId);
  return Boolean(connection.prepare('SELECT 1 FROM project_documents WHERE project_id=?').get(projectId));
}

export function getProject(connection, projectId) {
  checkProjectId(projectId);
  const row = connection.prepare('SELECT metadata,config,auth FROM project_documents WHERE project_id=?').get(projectId);
  if (!row) throw new Error(`项目 ${projectId} 不存在`);
  return { metadata: JSON.parse(row.metadata), config: JSON.parse(row.config), auth: JSON.parse(row.auth) };
}

export function listProjects(connection) {
  return connection.prepare(`SELECT p.id,p.name,p.base_url,d.config FROM project_documents d
    JOIN projects p ON p.id=d.project_id ORDER BY p.id`).all().map((row) => ({ ...row }));
}

export function listProjectDocuments(connection) {
  return connection.prepare(`SELECT p.id,p.name,p.base_url,d.metadata,d.config,d.auth FROM project_documents d
    JOIN projects p ON p.id=d.project_id ORDER BY p.id`).all().map((row) => ({ ...row }));
}

export function putProject(connection, projectId, { metadata, config, auth }, stamp) {
  checkProjectId(projectId);
  const summary = connection.prepare(`INSERT INTO projects (id,name,category,base_url,created_at,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,category=excluded.category,
      base_url=excluded.base_url,updated_at=excluded.updated_at WHERE projects.name IS NOT excluded.name
      OR projects.category IS NOT excluded.category OR projects.base_url IS NOT excluded.base_url`);
  summary.run(projectId, metadata.name || projectId, metadata.category ?? '', config.base_url ?? '', metadata.created_at || stamp, stamp);
  const documents = connection.prepare(`INSERT INTO project_documents (project_id,metadata,config,auth) VALUES(?,?,?,?)
    ON CONFLICT(project_id) DO UPDATE SET metadata=excluded.metadata,config=excluded.config,auth=excluded.auth
    WHERE project_documents.metadata IS NOT excluded.metadata OR project_documents.config IS NOT excluded.config
      OR project_documents.auth IS NOT excluded.auth`);
  documents.run(projectId, ...[metadata, config, auth].map(stableJson));
}

function projectFromFolder(folder) {
  const documents = {};
  for (const [key, filename] of [['metadata', 'project.json'], ['config', 'qa-config.json'], ['auth', 'auth.json']]) {
    const file = join(folder, filename);
    const value = readJson(file, key === 'auth' ? {} : null);
    if (!isRecord(value)) throw new Error(`${file} 必须是 JSON 对象`);
    documents[key] = value;
  }
  return documents;
}

export function migrateProjects(connection, root, stamp) {
  const folder = join(root, 'projects');
  if (!isDirectory(folder)) return;
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    if (!PROJECT_ID.test(name) || !isFile(join(path, 'project.json'))) continue;
    try {
      putProject(connection, name, projectFromFolder(path), stamp);
    } catch (error) {
      throw new Error(`无法迁移项目 ${name} 的配置：${error.message}`, { cause: error });
    }
  }
}

export function listCases(connection, projectId) {
  return connection.prepare('SELECT payload FROM case_definitions WHERE project_id=? ORDER BY kind DESC,position')
    .all(projectId).map(({ payload }) => JSON.parse(payload));
}

export function getCase(connection, projectId, caseId) {
  const row = connection.prepare('SELECT payload FROM case_definitions WHERE project_id=? AND case_id=?').get(projectId, caseId);
  if (!row) throw new Error(`用例 ${caseId} 不存在`);
  return JSON.parse(row.payload);
}

export function findActiveCase(connection, projectId, caseId) {
  if (typeof caseId !== 'string' || !caseId) return null;
  const row = connection.prepare(
    `SELECT d.payload FROM cases c
     JOIN case_definitions d ON d.project_id=c.project_id AND d.case_id=c.case_id
     WHERE c.project_id=? AND c.case_id=? AND c.lifecycle='active'`,
  ).get(projectId, caseId);
  return row ? JSON.parse(row.payload) : null;
}

export function reservedIds(connection, projectId) {
  return connection.prepare('SELECT case_id FROM deleted_cases WHERE project_id=? ORDER BY case_id').all(projectId)
    .map(({ case_id }) => case_id);
}

export function reserveIds(connection, projectId, identities, stamp) {
  const insert = connection.prepare('INSERT OR IGNORE INTO deleted_cases(project_id,case_id,deleted_at) VALUES(?,?,?)');
  for (const id of identities) insert.run(projectId, id, stamp);
}

export function caseDocuments(items, identities) {
  const result = Object.fromEntries(Object.entries(FILES).map(([kind, name]) => [`testcases/${name}`, items.filter((item) => item.kind === kind)]));
  if (identities.length) result[RESERVED] = identities;
  return result;
}

function fromFolder(folder) {
  const cases = [];
  for (const [kind, filename] of Object.entries(FILES)) {
    const file = join(folder, 'testcases', filename);
    const values = readJson(file, null);
    if (!Array.isArray(values) || values.some((item) => !isRecord(item) || item.kind !== kind)) {
      throw new Error(`${file} 必须是对应类型的用例数组`);
    }
    cases.push(...values);
  }
  const file = join(folder, RESERVED);
  const ids = readJson(file, []);
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw new Error(`${file} 必须是用例编号数组`);
  return { cases, ids };
}

function caseIndex(connection, projectId, items, seen, stamp) {
  const previous = connection.prepare('SELECT * FROM cases WHERE project_id=?').all(projectId);
  const known = new Map(previous.map((entry) => [entry.case_id, entry]));
  const write = connection.prepare(`INSERT INTO cases (project_id,case_id,kind,title,module,priority,category,revision,
    lifecycle,replayable,depends_on,created_at,archived_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,title=excluded.title,module=excluded.module,
      priority=excluded.priority,category=excluded.category,revision=excluded.revision,lifecycle=excluded.lifecycle,
      replayable=excluded.replayable,depends_on=excluded.depends_on,archived_at=excluded.archived_at
    WHERE cases.kind IS NOT excluded.kind OR cases.title IS NOT excluded.title OR cases.module IS NOT excluded.module
      OR cases.priority IS NOT excluded.priority OR cases.category IS NOT excluded.category
      OR cases.revision IS NOT excluded.revision OR cases.lifecycle IS NOT excluded.lifecycle
      OR cases.replayable IS NOT excluded.replayable OR cases.depends_on IS NOT excluded.depends_on
      OR cases.archived_at IS NOT excluded.archived_at`);
  for (const item of items) {
    const existing = known.get(item.id);
    const archivedAt = item.lifecycle === 'active' ? null : existing?.archived_at || stamp;
    const dependencies = (item.extensions?.depends_on ?? []).map((id) => JSON.stringify(id)).join(', ');
    write.run(projectId, item.id, item.kind, item.title, item.module, item.priority, item.extensions?.category ?? '',
      item.revision, item.lifecycle, Number(is_replayable(item)), `[${dependencies}]`, existing?.created_at ?? stamp, archivedAt);
  }
  const remove = connection.prepare('DELETE FROM cases WHERE project_id=? AND case_id=?');
  for (const id of known.keys()) if (!seen.has(id)) remove.run(projectId, id);
}

export function replaceCases(connection, projectId, items, stamp) {
  const known = connection.prepare('SELECT case_id FROM case_definitions WHERE project_id=?').all(projectId);
  const seen = new Set(items.map(({ id }) => id));
  if (seen.size !== items.length) throw new Error('重复用例ID');
  const write = connection.prepare(`INSERT INTO case_definitions (project_id,case_id,kind,position,payload) VALUES(?,?,?,?,?)
    ON CONFLICT(project_id,case_id) DO UPDATE SET kind=excluded.kind,position=excluded.position,payload=excluded.payload
    WHERE case_definitions.kind IS NOT excluded.kind OR case_definitions.position IS NOT excluded.position
      OR case_definitions.payload IS NOT excluded.payload`);
  for (const [position, item] of items.entries()) write.run(projectId, item.id, item.kind, position, stableJson(item));
  const remove = connection.prepare('DELETE FROM case_definitions WHERE project_id=? AND case_id=?');
  for (const { case_id } of known) if (!seen.has(case_id)) remove.run(projectId, case_id);
  caseIndex(connection, projectId, items, seen, stamp);
}

export function migrateCases(connection, root, stamp) {
  for (const { id } of listProjects(connection)) {
    try {
      const { cases, ids } = fromFolder(join(root, 'projects', id));
      replaceCases(connection, id, cases, stamp);
      reserveIds(connection, id, ids, stamp);
    } catch (error) {
      throw new Error(`无法迁移项目 ${id} 的用例：${error.message}`, { cause: error });
    }
  }
}

export function migrateAccounts(connection, root) {
  const file = join(localPath(root), 'platform-accounts.json');
  if (!isFile(file)) return;
  try {
    const value = readJson(file);
    if (!isRecord(value)) throw new Error();
    const { platforms = {}, accounts = {}, schema = 1 } = value;
    const version = Number(schema || 1);
    if (!isRecord(platforms) || !isRecord(accounts) || !Number.isInteger(version)) throw new Error();
    connection.prepare(`INSERT INTO platform_account_catalog(id,payload) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload != excluded.payload`)
      .run(stableJson({ schema: version, platforms, accounts }));
  } catch (error) {
    if (error.code && error.code !== 'ERR_SQLITE_ERROR') throw error;
    throw new Error(`无法迁移旧平台账号库，请检查文件：${file}`, { cause: error });
  }
}
