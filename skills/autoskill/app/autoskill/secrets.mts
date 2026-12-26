import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import { statSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { isRecord, readJson, writeJson } from './files.mts';
import { withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';

type SecretMap = Record<string, unknown>;

interface SecretSnapshot {
  values: SecretMap;
  frozen: boolean;
}

export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REF = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const TOTP_REF = /\$\{TOTP:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '');
  if (!clean) throw new Error('TOTP 密钥为空');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error(`TOTP 密钥不是有效的 Base32 字符串`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

export function generateTotp(secret: string, nowMs = Date.now(), periodSec = 30, digits = 6): string {
  const key = decodeBase32(secret);
  const counter = BigInt(Math.floor(nowMs / 1000 / periodSec));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter);
  const digest = createHmac('sha1', key).update(buf).digest();
  const lastByte = digest[digest.length - 1];
  if (lastByte === undefined) throw new Error('TOTP HMAC-SHA1 digest is unexpectedly empty');
  const offset = lastByte & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits);
  return String(code).padStart(digits, '0');
}
const snapshots = new AsyncLocalStorage<SecretMap>();
const fileSnapshots = new Map<string, { stamp: string; values: SecretMap }>();

export function withValues<T>(values: unknown, callback: () => T): T {
  return snapshots.run(isRecord(values) ? values : {}, callback);
}

function credentialsFile(root: string): string {
  return resolvePath(join(localPath(root), 'credentials.json'));
}

function stampOf(file: string): string | null {
  const st = statSync(file, { throwIfNoEntry: false });
  return st?.isFile() ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null;
}

function updateCache(file: string, values: SecretMap): void {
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

function edit<T>(root: string, callback: (values: SecretMap, file: string) => T): T {
  const file = credentialsFile(root);
  return withNamedLock('credentials', 'store', () => {
    const values = readJson(file);
    if (!isRecord(values)) throw new Error('凭据文件必须是 JSON 对象');
    return callback(values, file);
  }, root);
}

function readSnapshot(root: string): SecretSnapshot {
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

function rejectDeprecatedCiphertext(name: string, value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('enc:v1:')) {
    throw new Error(`凭据 ${name} 仍为已废弃的旧版加密格式，当前强制使用明文存储，请重新运行 autoskill secret set ${name}`);
  }
  return value;
}

function lookupFromSnapshot(snap: SecretSnapshot, name: string): unknown {
  if (snap.frozen) {
    const val = Object.hasOwn(snap.values, name) ? snap.values[name] ?? null : null;
    return rejectDeprecatedCiphertext(name, val);
  }
  const saved = Object.hasOwn(snap.values, name) ? rejectDeprecatedCiphertext(name, snap.values[name]) : null;
  return saved ?? process.env[name] ?? null;
}

export function setSecret(name: string, value: string, root = workspace()): void {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new Error('凭据名称只能使用字母、数字和下划线，且不能以数字开头');
  }
  if (typeof value !== 'string') throw new TypeError('凭据值需要是文字');
  edit(root, (values, file) => {
    const next: SecretMap = { ...values, [name]: value };
    writeJson(file, next, { mode: 0o600 });
    updateCache(file, next);
  });
}

export function deleteSecret(name: string, root = workspace()): void {
  edit(root, (values, file) => {
    if (!Object.hasOwn(values, name)) return;
    const rest: SecretMap = Object.fromEntries(Object.entries(values).filter(([key]) => key !== name));
    writeJson(file, rest, { mode: 0o600 });
    updateCache(file, rest);
  });
}

export function names(root = workspace()): string[] {
  return Object.keys(readSnapshot(root).values).sort();
}

export function getSecret(name: string, root = workspace()): unknown {
  return lookupFromSnapshot(readSnapshot(root), name);
}

export function getSecrets(wanted: Iterable<string>, root = workspace()): Record<string, unknown> {
  const snap = readSnapshot(root);
  const out: Record<string, unknown> = {};
  for (const name of wanted) {
    out[name] = lookupFromSnapshot(snap, name);
  }
  return out;
}

export function references(value: unknown): Set<string> {
  const found = new Set<string>();
  function visit(item: unknown): void {
    if (typeof item === 'string') {
      for (const match of item.matchAll(REF)) {
        if (match[1]) found.add(match[1]);
      }
      for (const match of item.matchAll(TOTP_REF)) {
        if (match[1]) found.add(match[1]);
      }
    } else if (Array.isArray(item) || isRecord(item)) {
      for (const nested of Object.values(item)) {
        visit(nested);
      }
    }
  }
  visit(value);
  return found;
}

function resolveWithSnapshot(value: unknown, snap: SecretSnapshot): unknown {
  if (typeof value === 'string') {
    const lookupString = (name: string): string => {
      const found = lookupFromSnapshot(snap, name);
      if (found === null) throw new Error(`缺少凭据 ${name}：请运行 autoskill secret set ${name}`);
      if (typeof found !== 'string') throw new TypeError(`凭据 ${name} 需要是文字`);
      return found;
    };
    return value.replace(
      /\$\{(ENV|TOTP):([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_match, kind: string, name: string) => {
        const secret = lookupString(name);
        return kind === 'TOTP' ? generateTotp(secret) : secret;
      },
    );
  }
  if (Array.isArray(value)) return value.map((item) => resolveWithSnapshot(item, snap));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveWithSnapshot(item, snap)]));
  }
  return value;
}

export function resolve(value: unknown, root = workspace()): unknown {
  return resolveWithSnapshot(value, readSnapshot(root));
}
