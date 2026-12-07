import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { isRecord, readJson, writeJson } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';

export const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REF = /\$\{ENV:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const snapshots = new AsyncLocalStorage();

export function withValues(values, callback) {
  return snapshots.run(values, callback);
}

function edit(root, callback) {
  const file = join(localPath(root), 'credentials.json');
  return withNamedLock('credentials', 'store', () => {
    const values = readJson(file);
    if (!isRecord(values)) throw new Error('凭据文件必须是 JSON 对象');
    return callback(values, file);
  }, root);
}

export function setSecret(name, value, root = workspace()) {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new Error('凭据名称只能使用字母、数字和下划线，且不能以数字开头');
  }
  if (typeof value !== 'string') throw new TypeError('凭据值需要是文字');
  edit(root, (values, file) => writeJson(file, { ...values, [name]: value }));
}

export function deleteSecret(name, root = workspace()) {
  edit(root, (values, file) => {
    if (!Object.hasOwn(values, name)) return;
    const rest = Object.fromEntries(Object.entries(values).filter(([key]) => key !== name));
    writeJson(file, rest);
  });
}

export function names(root = workspace()) {
  return edit(root, (values) => Object.keys(values).sort());
}

export function getSecret(name, root = workspace()) {
  const frozen = snapshots.getStore();
  if (frozen != null) return Object.hasOwn(frozen, name) ? frozen[name] ?? null : null;
  const saved = edit(root, (values) => Object.hasOwn(values, name) ? values[name] : null);
  return saved ?? process.env[name] ?? null;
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

export function resolve(value, root = workspace()) {
  if (typeof value === 'string') {
    return value.replace(REF, (_match, name) => {
      const found = getSecret(name, root);
      if (found === null) throw new Error(`缺少凭据 ${name}：请运行 autoskill secret set ${name}`);
      if (typeof found !== 'string') throw new TypeError(`凭据 ${name} 需要是文字`);
      return found;
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, root));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, root)]));
  return value;
}
