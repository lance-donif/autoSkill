// Versioned project folders organize cases without changing executable definitions.
import { createHash, randomUUID } from 'node:crypto';
import * as caseDocument from './case-document.mjs';
import * as domain from './domain.mjs';
import { isRecord } from './files.mjs';
import { withProjectLock } from './locking.mjs';
import * as projects from './projects.mjs';

export const DOCUMENT = 'case-folders.json';

export class FolderConflictError extends Error {
  constructor(expected, actual) {
    super('文件夹或用例已被其他任务修改，请刷新后重试');
    this.code = 'folder_conflict';
    this.details = { expected_revision: expected, actual_revision: actual };
  }
}

function checkName(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请填写文件夹名称');
  const result = value.trim().normalize('NFC');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  if (/[\x00-\x1f\x7f-\x9f]/.test(result)) throw new Error('文件夹名称不能包含控制字符');
  return result;
}

function checkRef(value, label) {
  if (value !== null && value !== undefined && (typeof value !== 'string' || !value)) {
    throw new Error(`${label}必须是文件夹标识或 null`);
  }
  return value ?? null;
}

function checkTree(folders) {
  const nodes = new Map();
  const siblings = new Set();
  for (const folder of folders) {
    const keys = isRecord(folder) ? Object.keys(folder).sort() : [];
    if (!isRecord(folder) || keys.length !== 3 || keys[0] !== 'id' || keys[1] !== 'name' || keys[2] !== 'parent_id') {
      throw new Error('文件夹定义需要 id、name 和 parent_id');
    }
    const identity = checkRef(folder.id, '文件夹标识');
    if (identity === null || nodes.has(identity)) throw new Error('文件夹标识为空或重复');
    if (typeof folder.name !== 'string' || !folder.name) throw new Error('文件夹名称不能为空');
    const parent = checkRef(folder.parent_id, '父文件夹');
    const siblingKey = `${parent ?? ''}\0${folder.name}`;
    if (siblings.has(siblingKey)) throw new Error(`同一文件夹下已存在同名文件夹：${folder.name}`);
    siblings.add(siblingKey);
    nodes.set(identity, folder);
  }
  for (const folder of folders) {
    const visited = new Set([folder.id]);
    let parent = folder.parent_id;
    while (parent !== null) {
      if (!nodes.has(parent)) throw new Error('父文件夹不存在');
      if (visited.has(parent)) throw new Error('不能将文件夹移入自身或其子文件夹');
      visited.add(parent);
      parent = nodes.get(parent).parent_id;
    }
  }
  return nodes;
}

function readFolderDoc(projectId, head, files) {
  const value = Object.hasOwn(files, DOCUMENT)
    ? domain.readDocument(projectId, DOCUMENT, head)
    : { schema: 1, folders: [], assignments: {} };
  if (!isRecord(value) || value.schema !== 1) throw new Error('文件夹数据格式无效');
  const { folders, assignments } = value;
  if (!Array.isArray(folders) || !isRecord(assignments)) throw new Error('文件夹列表和用例归属格式无效');
  const nodes = checkTree(folders);
  for (const [caseId, folderId] of Object.entries(assignments)) {
    if (typeof caseId !== 'string' || !caseId) throw new Error('文件夹归属中的用例标识无效');
    if (checkRef(folderId, '用例文件夹') !== null && !nodes.has(folderId)) {
      throw new Error('用例归属的文件夹不存在');
    }
  }
  return value;
}

function defaultFolder(name, folders, nodes, parent) {
  const identity = parent === null
    ? `legacy-${createHash('sha256').update(name, 'utf8').digest('hex')}`
    : `folder-${domain.contentHash([parent, name])}`;
  if (nodes.has(identity)) return identity;
  const existing = folders.find((f) => f.parent_id === parent && f.name === name);
  if (existing) return existing.id;
  const folder = { id: identity, name, parent_id: parent };
  folders.push(folder);
  nodes.set(identity, folder);
  return identity;
}

function snapshot(projectId) {
  projects.path(projectId);
  const manifest = domain.manifest(projectId);
  const doc = readFolderDoc(projectId, manifest.head, manifest.files);
  const active = projects.cases(projectId);
  const projectName = projects.meta(projectId).name;
  const folders = doc.folders.map((f) => ({ ...f }));
  const nodes = new Map(folders.map((f) => [f.id, f]));
  const assignments = {};
  for (const c of active) {
    if (Object.hasOwn(doc.assignments, c.id)) {
      assignments[c.id] = doc.assignments[c.id];
      continue;
    }
    let path = caseDocument.document(c).business_path;
    if (!Array.isArray(path) || !path.length || path.some((part) => typeof part !== 'string' || !part.trim())) {
      path = c.module ? [c.module] : [];
    } else if (path.length > 1 && path[0] === projectName) {
      path = path.slice(1);
    }
    let parent = null;
    for (const name of path) {
      parent = defaultFolder(name, folders, nodes, parent);
    }
    assignments[c.id] = parent;
  }
  const content = { folders, assignments };
  const casesHash = Object.fromEntries(active.map((c) => [c.id, domain.contentHash(c)]));
  const revision = domain.contentHash({ ...content, cases: casesHash });
  return [{ project_id: projectId, revision, ...content }, manifest.head];
}

export function listFolders(projectId) {
  return withProjectLock(projectId, () => snapshot(projectId)[0]);
}

function currentWithRevision(projectId, expectedRevision) {
  const [current, head] = snapshot(projectId);
  if (typeof expectedRevision !== 'string' || !expectedRevision) {
    throw new Error('请先读取文件夹列表，并提供 expected_revision');
  }
  if (expectedRevision !== current.revision) {
    throw new FolderConflictError(expectedRevision, current.revision);
  }
  return [current, head];
}

function publishFolders(projectId, current, head, reason) {
  checkTree(current.folders);
  const doc = { schema: 1, folders: current.folders, assignments: current.assignments };
  domain.commit(projectId, { [DOCUMENT]: doc }, head, reason);
  return snapshot(projectId)[0];
}

export function create(projectId, name, { parentId = null, parent_id = null, expectedRevision = null, expected_revision = null } = {}) {
  const label = checkName(name);
  const parent = checkRef(parentId ?? parent_id, '父文件夹');
  const expected = expectedRevision ?? expected_revision;
  return withProjectLock(projectId, () => {
    const [current, head] = currentWithRevision(projectId, expected);
    if (parent !== null && !current.folders.some((f) => f.id === parent)) {
      throw new Error('父文件夹不存在');
    }
    current.folders.push({ id: `folder-${randomUUID().replaceAll('-', '')}`, name: label, parent_id: parent });
    return publishFolders(projectId, current, head, '创建用例文件夹');
  });
}

export function update(projectId, folderId, changes, { expectedRevision = null, expected_revision = null } = {}) {
  const allowed = new Set(['name', 'parent_id']);
  if (!isRecord(changes) || !Object.keys(changes).length || Object.keys(changes).some((k) => !allowed.has(k))) {
    throw new Error('文件夹更新需要 name 或 parent_id');
  }
  const expected = expectedRevision ?? expected_revision;
  return withProjectLock(projectId, () => {
    const [current, head] = currentWithRevision(projectId, expected);
    const folder = current.folders.find((item) => item.id === folderId);
    if (!folder) throw new Error('文件夹不存在');
    if (Object.hasOwn(changes, 'name')) folder.name = checkName(changes.name);
    if (Object.hasOwn(changes, 'parent_id')) folder.parent_id = checkRef(changes.parent_id, '父文件夹');
    return publishFolders(projectId, current, head, '更新用例文件夹');
  });
}

export function moveCases(projectId, caseIds, folderId, { expectedRevision = null, expected_revision = null } = {}) {
  const target = checkRef(folderId, '目标文件夹');
  if (!Array.isArray(caseIds) || !caseIds.length || caseIds.some((id) => typeof id !== 'string' || !id)) {
    throw new Error('case_ids 必须是非空的用例标识数组');
  }
  const expected = expectedRevision ?? expected_revision;
  return withProjectLock(projectId, () => {
    const [current, head] = currentWithRevision(projectId, expected);
    if (target !== null && !current.folders.some((f) => f.id === target)) {
      throw new Error('目标文件夹不存在');
    }
    const missing = caseIds.filter((id) => !Object.hasOwn(current.assignments, id));
    if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
    for (const id of caseIds) current.assignments[id] = target;
    return publishFolders(projectId, current, head, '移动用例到文件夹');
  });
}

export function selection(projectId, folderId = null, { recursive = true, expectedRevision = null, expected_revision = null } = {}) {
  const expected = expectedRevision ?? expected_revision;
  return withProjectLock(projectId, () => {
    const [current] = expected !== null && expected !== undefined
      ? currentWithRevision(projectId, expected)
      : snapshot(projectId);
    const target = folderId === null || folderId === undefined || folderId === 'root' ? null : checkRef(folderId, '文件夹');
    const nodes = new Map(current.folders.map((f) => [f.id, f]));
    if (target !== null && !nodes.has(target)) throw new Error('文件夹不存在');
    const chosen = new Set([target]);
    if (recursive) {
      const pending = [target];
      while (pending.length) {
        const parent = pending.pop();
        for (const f of current.folders) {
          if (f.parent_id === parent) {
            chosen.add(f.id);
            pending.push(f.id);
          }
        }
      }
    }
    const identities = Object.entries(current.assignments)
      .filter(([, parent]) => chosen.has(parent))
      .map(([id]) => id);
    return {
      ...current,
      folder_id: target,
      folder_name: target ? nodes.get(target).name : '项目根目录',
      case_ids: identities,
      recursive,
    };
  });
}

export const list_folders = listFolders;
export const move_cases = moveCases;
