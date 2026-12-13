import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { isRecord, readJson, writeJson } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';

export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REF = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const snapshots = new AsyncLocalStorage();
const fileSnapshots = new Map();

export function withValues(values, callback) {
  return snapshots.run(values, callback);
}


function keyFile(root) {
  return resolvePath(join(localPath(root), '.credentials.key'));
}

function loadOrCreateKey(root) {
  const kf = keyFile(root);
  if (existsSync(kf)) {
    const raw = Buffer.from(readFileSync(kf, 'utf8').trim(), 'hex');
    if (raw.length === 32) return raw;
  }
  const key = randomBytes(32);
  writeFileSync(kf, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(kf, 0o600); } catch { /* ignore on win32 */ }
  return key;
}

function encryptSecretValue(value, root) {
  if (typeof value !== 'string' || value.startsWith('enc:v1:')) return value;
  const key = loadOrCreateKey(root);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecretValue(value, root) {
  if (typeof value !== 'string' || !value.startsWith('enc:v1:')) return value;
  const parts = value.slice(7).split(':');
  if (parts.length !== 3) return value;
  const [ivHex, tagHex, encHex] = parts;
  const key = loadOrCreateKey(root);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
}

function credentialsFile(root) {
  return resolvePath(join(localPath(root), 'credentials.json'));
}

function stampOf(file) {
  const st = statSync(file, { throwIfNoEntry: false });
  return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null;
}

function updateCache(file, values) {
  const stamp = stampOf(file);
  if (stamp === null) {
    fileSnapshots.delete(file);
    return;
  }
  if (fileSnapshots.size > 64 && !fileSnapshots.has(file)) {
    const oldest = fileSnapshots.keys().next().value;
    if (oldest !== undefined) fileSnapshots.delete(oldest);
  }
  fileSnapshots.set(file, { stamp, values: { ...values } });
}

function edit(root, callback) {
  const file = credentialsFile(root);
  return withNamedLock('credentials', 'store', () => {
    const values = readJson(file);
    if (!isRecord(values)) throw new Error('凭据文件必须是 JSON 对象');
    return callback(values, file);
  }, root);
}

function readSnapshot(root) {
  const frozen = snapshots.getStore();
  if (frozen != null) return { values: frozen, frozen: true };
  const file = credentialsFile(root);
  const stamp = stampOf(file);
  if (stamp !== null) {
    const cached = fileSnapshots.get(file);
    if (cached && cached.stamp === stamp) {
      return { values: cached.values, frozen: false };
    }
  }
  const values = edit(root, (current, target) => {
    updateCache(target, current);
    return current;
  });
  return { values, frozen: false };
}

function lookupFromSnapshot(snap, name, root = workspace()) {
  if (snap.frozen) return Object.hasOwn(snap.values, name) ? snap.values[name] ?? null : null;
  const raw = Object.hasOwn(snap.values, name) ? snap.values[name] : null;
  const saved = raw === null ? null : decryptSecretValue(raw, root);
  return saved ?? process.env[name] ?? null;
}

export function setSecret(name, value, root = workspace()) {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new Error('凭据名称只能使用字母、数字和下划线，且不能以数字开头');
  }
  if (typeof value !== 'string') throw new TypeError('凭据值需要是文字');
  edit(root, (values, file) => {
    const next = { ...values, [name]: encryptSecretValue(value, root) };
    writeJson(file, next);
    try { chmodSync(file, 0o600); } catch { /* ignore on win32 */ }
    updateCache(file, next);
  });
}

export function deleteSecret(name, root = workspace()) {
  edit(root, (values, file) => {
    if (!Object.hasOwn(values, name)) return;
    const rest = Object.fromEntries(Object.entries(values).filter(([key]) => key !== name));
    writeJson(file, rest);
    updateCache(file, rest);
  });
}

export function names(root = workspace()) {
  return Object.keys(readSnapshot(root).values).sort();
}

export function getSecret(name, root = workspace()) {
  return lookupFromSnapshot(readSnapshot(root), name, root);
}

export function getSecrets(wanted, root = workspace()) {
  const snap = readSnapshot(root);
  const out = {};
  for (const name of wanted) {
    out[name] = lookupFromSnapshot(snap, name, root);
  }
  return out;
}

export function references(value) {
  const found = new Set();
  function visit(item) {
    if (typeof item === 'string') {
      for (const match of item.matchAll(REF)) found.add(match[1]);
    } else if (Array.isArray(item) || isRecord(item)) {
      for (const nested of Object.values(item)) visit(nested);
    }
  }
  visit(value);
  return found;
}

function resolveWithSnapshot(value, snap, root = workspace()) {
  if (typeof value === 'string') {
    return value.replace(REF, (_match, name) => {
      const found = lookupFromSnapshot(snap, name, root);
      if (found === null) throw new Error(`缺少凭据 ${name}：请运行 autoskill secret set ${name}`);
      if (typeof found !== 'string') throw new TypeError(`凭据 ${name} 需要是文字`);
      return found;
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveWithSnapshot(item, snap, root));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveWithSnapshot(item, snap, root)]));
  }
  return value;
}

export function resolve(value, root = workspace()) {
  return resolveWithSnapshot(value, readSnapshot(root), root);
}
