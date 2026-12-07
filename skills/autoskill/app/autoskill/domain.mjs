// Versioned project documents and binary assets with one atomic publication point.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, } from 'node:fs';
import { join } from 'node:path';
import { now } from './database.mjs';
import { atomicWrite, isDirectory, isRecord, stableJson } from './files.mjs';
import { withProjectLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';
import { projectPath } from './projects.mjs';

export const HASH = /^[0-9a-f]{64}$/;
export const STAGE_ID = /^[0-9a-f]{32}$/;

export class ConflictError extends Error {
  constructor(expectedHead, actualHead) {
    super('项目资产已被其他任务更新，请读取最新版本后重新合并');
    this.expected_head = expectedHead;
    this.actual_head = actualHead;
  }
}

export function canonicalBytes(value) {
  return Buffer.from(stableJson(value), 'utf8');
}

export function contentHash(value) {
  const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array ? value : canonicalBytes(value);
  return createHash('sha256').update(bytes).digest('hex');
}

function logicalPath(value) {
  if (
    typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
    || value.split('/').some((part) => part === '' || part === '.' || part === '..' || part.includes(':'))
  ) {
    throw new Error('资产路径必须是项目内的相对路径');
  }
  return value;
}

function checkHead(value) {
  if (value !== null && value !== undefined && (typeof value !== 'string' || !HASH.test(value))) {
    throw new Error('资产版本标识无效');
  }
  return value ?? null;
}

function immutableWrite(target, data) {
  if (existsSync(target)) {
    if (Buffer.compare(readFileSync(target), data) !== 0) {
      throw new Error(`资产内容哈希校验失败：${target}`);
    }
    return;
  }
  atomicWrite(target, data);
}

function makeRef(path, data, kind) {
  return { path, sha256: contentHash(data), size: data.length, kind };
}

function validateRef(path, ref) {
  logicalPath(path);
  if (
    !isRecord(ref) || ref.path !== path || !['json', 'bytes'].includes(ref.kind)
    || !Number.isInteger(ref.size) || ref.size < 0
  ) {
    throw new Error(`资产清单条目无效：${path}`);
  }
  if (checkHead(ref.sha256) === null) {
    throw new Error(`资产清单缺少内容哈希：${path}`);
  }
}

function readObject(root, ref) {
  const data = readFileSync(join(root, 'objects', ref.sha256));
  if (data.length !== ref.size || contentHash(data) !== ref.sha256) {
    throw new Error(`资产内容哈希校验失败：${ref.path}`);
  }
  return data;
}

function validateManifest(value) {
  if (
    !isRecord(value) || value.format !== 1 || !isRecord(value.files)
    || typeof value.reason !== 'string' || !isRecord(value.metadata)
    || typeof value.created_at !== 'string' || !Array.isArray(value.changed)
    || !Object.hasOwn(value, 'parent')
  ) {
    throw new Error('资产版本清单格式无效');
  }
  checkHead(value.parent);
  for (const p of value.changed) logicalPath(p);
  for (const [p, ref] of Object.entries(value.files)) validateRef(p, ref);
}

function readManifestInternal(root, head = null) {
  let targetHead = head;
  if (targetHead === null || targetHead === undefined) {
    const pointer = join(root, 'HEAD.json');
    if (!existsSync(pointer)) {
      return { head: null, files: {}, parent: null, reason: '', metadata: {}, created_at: null, changed: [] };
    }
    const value = JSON.parse(readFileSync(pointer, 'utf8'));
    if (!isRecord(value) || !Object.hasOwn(value, 'head')) throw new Error('资产 HEAD 格式无效');
    targetHead = value.head;
    if (targetHead === null || targetHead === undefined) throw new Error('资产 HEAD 不能是空版本');
  }
  checkHead(targetHead);
  const data = readFileSync(join(root, 'generations', targetHead, 'manifest.json'));
  if (contentHash(data) !== targetHead) throw new Error('资产版本清单哈希校验失败');
  const parsed = JSON.parse(data.toString('utf8'));
  validateManifest(parsed);
  return { ...parsed, head: targetHead };
}

export function manifest(projectId, head = null) {
  return withProjectLock(projectId, () => readManifestInternal(join(projectPath(projectId), 'domain'), head));
}

export function read(projectId, head = null) {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    const value = readManifestInternal(root, head);
    const documents = {};
    for (const [path, ref] of Object.entries(value.files)) {
      if (ref.kind === 'json') documents[path] = JSON.parse(readObject(root, ref).toString('utf8'));
    }
    return { head: value.head, documents, files: value.files };
  });
}

export function fileRef(projectId, path, head = null) {
  return manifest(projectId, head).files[logicalPath(path)];
}

export function readFile(projectId, path, head = null) {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    return readObject(root, readManifestInternal(root, head).files[logicalPath(path)]);
  });
}

export function readDocument(projectId, path, head = null) {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    const ref = readManifestInternal(root, head).files[logicalPath(path)];
    if (ref.kind !== 'json') throw new Error('该资产是二进制文件，请读取文件内容');
    return JSON.parse(readObject(root, ref).toString('utf8'));
  });
}

function prepareChanges(changes, remove = []) {
  if (!isRecord(changes)) throw new Error('资产修改必须是路径到内容的对象');
  const prepared = new Map();
  for (const [path, value] of Object.entries(changes)) {
    logicalPath(path);
    const binary = Buffer.isBuffer(value) || value instanceof Uint8Array;
    const data = binary ? Buffer.from(value) : canonicalBytes(value);
    prepared.set(path, [makeRef(path, data, binary ? 'bytes' : 'json'), data]);
  }
  const deleted = [...new Set(Array.from(remove, (p) => logicalPath(p)))].sort();
  if (deleted.some((p) => prepared.has(p))) {
    throw new Error('同一资产不能同时修改和删除');
  }
  return { prepared, deleted };
}

function normalizeMetadata(reason, metadata) {
  if (typeof reason !== 'string' || (metadata != null && !isRecord(metadata))) {
    throw new Error('资产变更说明必须是文本，变更元数据必须是对象');
  }
  return JSON.parse(canonicalBytes(metadata ?? {}).toString('utf8'));
}

function commitInternal(root, prepared, deleted, expectedHead, reason, metadata, operationId = null) {
  const previous = readManifestInternal(root);
  if (previous.head !== expectedHead) throw new ConflictError(expectedHead, previous.head);
  const files = { ...previous.files };
  for (const path of deleted) Reflect.deleteProperty(files, path);
  for (const [path, [ref]] of prepared.entries()) files[path] = ref;
  const allKeys = [...new Set([...Object.keys(files), ...Object.keys(previous.files)])].sort();
  const changed = allKeys.filter((path) => stableJson(files[path] ?? null) !== stableJson(previous.files[path] ?? null));
  if (!changed.length && operationId === null) {
    return { head: expectedHead, previous_head: expectedHead, changed: [] };
  }
  const value = {
    format: 1,
    parent: expectedHead,
    files,
    changed,
    reason,
    metadata,
    created_at: now(),
    operation_id: operationId,
  };
  const data = canonicalBytes(value);
  const head = contentHash(data);
  for (const [ref, blob] of prepared.values()) {
    immutableWrite(join(root, 'objects', ref.sha256), blob);
  }
  immutableWrite(join(root, 'generations', head, 'manifest.json'), data);
  atomicWrite(join(root, 'HEAD.json'), canonicalBytes({ head }));
  return { head, previous_head: expectedHead, changed };
}

export function commit(projectId, changes, expectedHead, reason = '', metadata = null, { remove = [] } = {}) {
  const head = checkHead(expectedHead);
  const { prepared, deleted } = prepareChanges(changes, remove);
  const meta = normalizeMetadata(reason, metadata);
  return withProjectLock(projectId, () => (
    commitInternal(join(projectPath(projectId), 'domain'), prepared, deleted, head, reason, meta)
  ));
}

export function attach(projectId, path, data, expectedHead, reason = '', metadata = null) {
  if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) throw new Error('附件内容必须是字节');
  return commit(projectId, { [path]: data }, expectedHead, reason, metadata);
}

export function importFile(projectId, path, source, expectedHead, reason = '', metadata = null) {
  return attach(projectId, path, readFileSync(String(source)), expectedHead, reason, metadata);
}

function stageFolder(projectId, stageId, root = workspace()) {
  projectPath(projectId, root);
  if (typeof stageId !== 'string' || !STAGE_ID.test(stageId)) throw new Error('暂存修改标识无效');
  return join(localPath(root), 'domain-staging', projectId, stageId);
}

export function stage(projectId, changes, expectedHead, reason = '', metadata = null, { remove = [] } = {}) {
  const head = checkHead(expectedHead);
  const { prepared, deleted } = prepareChanges(changes, remove);
  const meta = normalizeMetadata(reason, metadata);
  const stageId = randomUUID().replaceAll('-', '');
  const folder = stageFolder(projectId, stageId);
  const filesMap = {};
  for (const [path, [ref]] of prepared.entries()) filesMap[path] = ref;
  const value = { format: 1, expected_head: head, files: filesMap, remove: deleted, reason, metadata: meta };
  const data = canonicalBytes(value);
  for (const [ref, blob] of prepared.values()) {
    immutableWrite(join(folder, 'objects', ref.sha256), blob);
  }
  atomicWrite(join(folder, 'patch.json'), data);
  return { stage_id: stageId, expected_head: head };
}

function publishedOperation(root, operationId) {
  let value = readManifestInternal(root);
  while (value.head !== null) {
    if (value.operation_id === operationId) {
      return { head: value.head, previous_head: value.parent, changed: value.changed };
    }
    if (value.parent === null) break;
    value = readManifestInternal(root, value.parent);
  }
  return null;
}

function patchBase(root, expectedHead, changed, allowDisjoint) {
  const current = readManifestInternal(root);
  if (current.head === expectedHead || !allowDisjoint) return expectedHead;
  const base = expectedHead !== null ? readManifestInternal(root, expectedHead).files : {};
  for (const path of changed) {
    if (stableJson(base[path] ?? null) !== stableJson(current.files[path] ?? null)) {
      throw new ConflictError(expectedHead, current.head);
    }
  }
  return current.head;
}

export function publish(projectId, stageId, { allowDisjoint = false } = {}) {
  return withProjectLock(projectId, () => {
    const folder = stageFolder(projectId, stageId);
    const root = join(projectPath(projectId), 'domain');
    const patch = JSON.parse(readFileSync(join(folder, 'patch.json'), 'utf8'));
    if (!isRecord(patch) || patch.format !== 1) throw new Error('暂存修改格式无效');
    const operationId = `stage:${stageId}`;
    const prior = publishedOperation(root, operationId);
    if (prior !== null) return prior;
    const prepared = new Map();
    for (const [path, ref] of Object.entries(patch.files)) {
      validateRef(path, ref);
      prepared.set(path, [ref, readObject(folder, ref)]);
    }
    const deleted = patch.remove.map((p) => logicalPath(p));
    const meta = normalizeMetadata(patch.reason, patch.metadata);
    if (deleted.some((p) => prepared.has(p))) throw new Error('同一资产不能同时修改和删除');
    const changed = new Set([...prepared.keys(), ...deleted]);
    const expected = patchBase(root, checkHead(patch.expected_head), changed, allowDisjoint);
    return commitInternal(root, prepared, deleted, expected, patch.reason, meta, operationId);
  });
}

export function validateProject(folder) {
  const root = join(String(folder), 'domain');
  if (!existsSync(root)) return;
  const current = readManifestInternal(root);
  const gensDir = join(root, 'generations');
  const generations = isDirectory(gensDir) ? new Set(readdirSync(gensDir)) : new Set();
  for (const head of generations) {
    const value = readManifestInternal(root, head);
    if (value.parent !== null && !generations.has(value.parent)) throw new Error('资产历史缺少父版本');
    for (const ref of Object.values(value.files)) {
      const data = readObject(root, ref);
      if (ref.kind === 'json') JSON.parse(data.toString('utf8'));
    }
  }
  if (current.head !== null && !generations.has(current.head)) {
    throw new Error('资产 HEAD 指向不存在的版本');
  }
}

export const canonical_bytes = canonicalBytes;
export const content_hash = contentHash;
export const file_ref = fileRef;
export const read_file = readFile;
export const read_document = readDocument;
export const import_file = importFile;
export const validate_project = validateProject;
