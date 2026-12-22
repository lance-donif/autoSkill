// Versioned project documents and binary assets with one atomic publication point.
import { existsSync, readdirSync, readFileSync, } from 'node:fs';
import { join } from 'node:path';
import { now } from './database.mts';
import { atomicWrite, hexId, isDirectory, isRecord, readJsonStrict, sha256, stableJson } from './files.mts';
import { withProjectLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import { projectPath } from './projects.mts';

export const HASH = /^[0-9a-f]{64}$/;
export const STAGE_ID = /^[0-9a-f]{32}$/;

export type AssetKind = 'json' | 'bytes';

export interface AssetRef {
  path: string;
  sha256: string;
  size: number;
  kind: AssetKind;
}

export interface DomainManifest {
  head: string | null;
  format?: number;
  files: Record<string, AssetRef>;
  parent: string | null;
  reason: string;
  metadata: Record<string, unknown>;
  created_at: string | null;
  changed: string[];
  operation_id?: string | null;
}

export interface CommitResult {
  head: string | null;
  previous_head: string | null;
  changed: string[];
}

export class ConflictError extends Error {
  expected_head: string | null;
  actual_head: string | null;

  constructor(expectedHead: string | null, actualHead: string | null) {
    super('项目资产已被其他任务更新，请读取最新版本后重新合并');
    this.expected_head = expectedHead;
    this.actual_head = actualHead;
  }
}

export function canonicalBytes(value: unknown): Buffer {
  return Buffer.from(stableJson(value), 'utf8');
}

export function contentHash(value: unknown): string {
  const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array ? value : canonicalBytes(value);
  return sha256(bytes);
}

function logicalPath(value: unknown): string {
  if (
    typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
    || value.split('/').some((part) => part === '' || part === '.' || part === '..' || part.includes(':'))
  ) {
    throw new Error('资产路径必须是项目内的相对路径');
  }
  return value;
}

function checkHead(value: unknown): string | null {
  if (value !== null && value !== undefined && (typeof value !== 'string' || !HASH.test(value))) {
    throw new Error('资产版本标识无效');
  }
  return value ?? null;
}

function immutableWrite(target: string, data: Buffer): void {
  if (existsSync(target)) {
    if (Buffer.compare(readFileSync(target), data) !== 0) {
      throw new Error(`资产内容哈希校验失败：${target}`);
    }
    return;
  }
  atomicWrite(target, data);
}

function makeRef(path: string, data: Buffer, kind: AssetKind): AssetRef {
  return { path, sha256: contentHash(data), size: data.length, kind };
}

function validateRef(path: string, ref: unknown): asserts ref is AssetRef {
  logicalPath(path);
  if (
    !isRecord(ref) || ref.path !== path || (ref.kind !== 'json' && ref.kind !== 'bytes')
    || typeof ref.size !== 'number' || !Number.isInteger(ref.size) || ref.size < 0
  ) {
    throw new Error(`资产清单条目无效：${path}`);
  }
  if (checkHead(ref.sha256) === null) {
    throw new Error(`资产清单缺少内容哈希：${path}`);
  }
}

function readObject(root: string, ref: AssetRef): Buffer {
  const data = readFileSync(join(root, 'objects', ref.sha256));
  if (data.length !== ref.size || contentHash(data) !== ref.sha256) {
    throw new Error(`资产内容哈希校验失败：${ref.path}`);
  }
  return data;
}

function validateManifest(value: unknown): asserts value is DomainManifest {
  if (
    !isRecord(value) || value.format !== 1 || !isRecord(value.files)
    || typeof value.reason !== 'string' || !isRecord(value.metadata)
    || typeof value.created_at !== 'string' || !Array.isArray(value.changed)
    || !Object.hasOwn(value, 'parent')
  ) {
    throw new Error('资产版本清单格式无效');
  }
  checkHead(value.parent);
  for (const p of value.changed) {
    logicalPath(p);
  }
  for (const [p, ref] of Object.entries(value.files)) {
    validateRef(p, ref);
  }
}

function readManifestInternal(root: string, head: string | null = null): DomainManifest {
  let targetHead: unknown = head;
  if (targetHead === null || targetHead === undefined) {
    const pointer = join(root, 'HEAD.json');
    if (!existsSync(pointer)) {
      return { head: null, files: {}, parent: null, reason: '', metadata: {}, created_at: null, changed: [] };
    }
    const value = readJsonStrict(pointer);
    if (!isRecord(value) || !Object.hasOwn(value, 'head')) throw new Error('资产 HEAD 格式无效');
    targetHead = value.head;
    if (targetHead === null || targetHead === undefined) throw new Error('资产 HEAD 不能是空版本');
  }
  const checkedHead = checkHead(targetHead);
  if (checkedHead === null) throw new Error('资产 HEAD 不能是空版本');
  const data = readFileSync(join(root, 'generations', checkedHead, 'manifest.json'));
  if (contentHash(data) !== checkedHead) throw new Error('资产版本清单哈希校验失败');
  const parsed: unknown = JSON.parse(data.toString('utf8'));
  validateManifest(parsed);
  return { ...parsed, head: checkedHead };
}

export function manifest(projectId: string, head: string | null = null): DomainManifest {
  return withProjectLock(projectId, () => readManifestInternal(join(projectPath(projectId), 'domain'), head)) as DomainManifest;
}

export function read(projectId: string, head: string | null = null): { head: string | null; documents: Record<string, unknown>; files: Record<string, AssetRef> } {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    const value = readManifestInternal(root, head);
    const documents: Record<string, unknown> = {};
    for (const [path, ref] of Object.entries(value.files)) {
      if (ref.kind === 'json') documents[path] = JSON.parse(readObject(root, ref).toString('utf8'));
    }
    return { head: value.head, documents, files: value.files };
  }) as { head: string | null; documents: Record<string, unknown>; files: Record<string, AssetRef> };
}

export function fileRef(projectId: string, path: string, head: string | null = null): AssetRef | undefined {
  return manifest(projectId, head).files[logicalPath(path)];
}

export function readFile(projectId: string, path: string, head: string | null = null): Buffer {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    const ref = readManifestInternal(root, head).files[logicalPath(path)];
    if (!ref) throw new Error(`资产不存在：${path}`);
    return readObject(root, ref);
  }) as Buffer;
}

export function readDocument(projectId: string, path: string, head: string | null = null): unknown {
  return withProjectLock(projectId, () => {
    const root = join(projectPath(projectId), 'domain');
    const ref = readManifestInternal(root, head).files[logicalPath(path)];
    if (!ref) throw new Error(`资产不存在：${path}`);
    if (ref.kind !== 'json') throw new Error('该资产是二进制文件，请读取文件内容');
    return JSON.parse(readObject(root, ref).toString('utf8'));
  });
}

function prepareChanges(changes: unknown, remove: unknown[] = []): { prepared: Map<string, [AssetRef, Buffer]>; deleted: string[] } {
  if (!isRecord(changes)) throw new Error('资产修改必须是路径到内容的对象');
  const prepared = new Map<string, [AssetRef, Buffer]>();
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

function normalizeMetadata(reason: unknown, metadata: unknown): Record<string, unknown> {
  if (typeof reason !== 'string' || (metadata != null && !isRecord(metadata))) {
    throw new Error('资产变更说明必须是文本，变更元数据必须是对象');
  }
  return JSON.parse(canonicalBytes(metadata ?? {}).toString('utf8')) as Record<string, unknown>;
}

function commitInternal(
  root: string,
  prepared: Map<string, [AssetRef, Buffer]>,
  deleted: string[],
  expectedHead: string | null,
  reason: string,
  metadata: Record<string, unknown>,
  operationId: string | null = null,
): CommitResult {
  const previous = readManifestInternal(root);
  if (previous.head !== expectedHead) throw new ConflictError(expectedHead, previous.head);
  const files: Record<string, AssetRef> = { ...previous.files };
  for (const path of deleted) {
    Reflect.deleteProperty(files, path);
  }
  for (const [path, [ref]] of prepared.entries()) {
    files[path] = ref;
  }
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

export function commit(
  projectId: string,
  changes: unknown,
  expectedHead: string | null,
  reason = '',
  metadata: Record<string, unknown> | null = null,
  { remove = [] }: { remove?: string[] } = {},
): CommitResult {
  const head = checkHead(expectedHead);
  const { prepared, deleted } = prepareChanges(changes, remove);
  const meta = normalizeMetadata(reason, metadata);
  return withProjectLock(projectId, () => (
    commitInternal(join(projectPath(projectId), 'domain'), prepared, deleted, head, reason, meta)
  )) as CommitResult;
}

export function attach(
  projectId: string,
  path: string,
  data: Buffer | Uint8Array,
  expectedHead: string | null,
  reason = '',
  metadata: Record<string, unknown> | null = null,
): CommitResult {
  if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array)) throw new Error('附件内容必须是字节');
  return commit(projectId, { [path]: data }, expectedHead, reason, metadata);
}

export function importFile(
  projectId: string,
  path: string,
  source: string,
  expectedHead: string | null,
  reason = '',
  metadata: Record<string, unknown> | null = null,
): CommitResult {
  return attach(projectId, path, readFileSync(String(source)), expectedHead, reason, metadata);
}

function stageFolder(projectId: string, stageId: string, root = workspace()): string {
  projectPath(projectId, root);
  if (typeof stageId !== 'string' || !STAGE_ID.test(stageId)) throw new Error('暂存修改标识无效');
  return join(localPath(root), 'domain-staging', projectId, stageId);
}

export function stage(
  projectId: string,
  changes: unknown,
  expectedHead: string | null,
  reason = '',
  metadata: Record<string, unknown> | null = null,
  { remove = [] }: { remove?: string[] } = {},
): { stage_id: string; expected_head: string | null } {
  const head = checkHead(expectedHead);
  const { prepared, deleted } = prepareChanges(changes, remove);
  const meta = normalizeMetadata(reason, metadata);
  const stageId = hexId();
  const folder = stageFolder(projectId, stageId);
  const filesMap: Record<string, AssetRef> = {};
  for (const [path, [ref]] of prepared.entries()) {
    filesMap[path] = ref;
  }
  const value = { format: 1, expected_head: head, files: filesMap, remove: deleted, reason, metadata: meta };
  const data = canonicalBytes(value);
  for (const [ref, blob] of prepared.values()) {
    immutableWrite(join(folder, 'objects', ref.sha256), blob);
  }
  atomicWrite(join(folder, 'patch.json'), data);
  return { stage_id: stageId, expected_head: head };
}

function publishedOperation(root: string, operationId: string): CommitResult | null {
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

function patchBase(root: string, expectedHead: string | null, changed: Set<string>, allowDisjoint: boolean): string | null {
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

export function publish(projectId: string, stageId: string, { allowDisjoint = false } = {}): CommitResult {
  return withProjectLock(projectId, () => {
    const folder = stageFolder(projectId, stageId);
    const root = join(projectPath(projectId), 'domain');
    const patch = readJsonStrict(join(folder, 'patch.json'));
    if (!isRecord(patch) || patch.format !== 1 || !isRecord(patch.files) || !Array.isArray(patch.remove)) {
      throw new Error('暂存修改格式无效');
    }
    const operationId = `stage:${stageId}`;
    const prior = publishedOperation(root, operationId);
    if (prior !== null) return prior;
    const prepared = new Map<string, [AssetRef, Buffer]>();
    for (const [path, ref] of Object.entries(patch.files)) {
      validateRef(path, ref);
      prepared.set(path, [ref, readObject(folder, ref)]);
    }
    const deleted = patch.remove.map((p) => logicalPath(p));
    const meta = normalizeMetadata(patch.reason, patch.metadata);
    const reason = String(patch.reason);
    if (deleted.some((p) => prepared.has(p))) throw new Error('同一资产不能同时修改和删除');
    const changed = new Set([...prepared.keys(), ...deleted]);
    const expected = patchBase(root, checkHead(patch.expected_head), changed, allowDisjoint);
    return commitInternal(root, prepared, deleted, expected, reason, meta, operationId);
  }) as CommitResult;
}

export function validateProject(folder: string): void {
  const root = join(String(folder), 'domain');
  if (!existsSync(root)) return;
  const current = readManifestInternal(root);
  const gensDir = join(root, 'generations');
  const generations = isDirectory(gensDir) ? new Set(readdirSync(gensDir)) : new Set<string>();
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

export const content_hash = contentHash;
export const read_file = readFile;
