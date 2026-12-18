import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256File(file) {
  return sha256(readFileSync(file));
}

export function shortSha256(value, length = 12) {
  return sha256(value).slice(0, length);
}

export function hexId(prefix = '', length = 32) {
  const hex = randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
  return prefix ? `${prefix}${hex}` : hex;
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

export function readText(file, encoding = 'utf8') {
  return readFileSync(file, encoding);
}

export function readJsonStrict(file) {
  return JSON.parse(stripBom(readText(file)));
}

export function readJsonOrNull(file) {
  try {
    return readJsonStrict(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export function readJson(file, fallback = {}) {
  try {
    return readJsonStrict(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

export function writeJson(file, value) {
  return atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
}

export function atomicWrite(file, contents) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().replaceAll('-', '')}.tmp`;
  const fd = openSync(temporary, 'wx');
  try {
    try {
      writeFileSync(fd, contents, typeof contents === 'string' ? 'utf8' : undefined);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch (cleanup) {
      if (cleanup.code !== 'ENOENT') throw new AggregateError([error, cleanup], error.message);
    }
    throw error;
  }
}

export function atomicCopy(source, dest) {
  return atomicWrite(dest, readFileSync(source));
}

export function safeUnlink(file, { ignoreErrors = false } = {}) {
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || ignoreErrors) return false;
    throw error;
  }
}

export function writeBytes(file, bytes) {
  return atomicWrite(file, bytes);
}

export function fsyncFile(file) {
  const mode = process.platform === 'win32' ? 'r+' : 'r';
  const fd = openSync(file, mode);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function copyFilePreserving(source, target) {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  if (process.platform !== 'win32') {
    chmodSync(target, statSync(source).mode & 0o777);
  }
}

export function ensureDir(folder) {
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function joinPath(...parts) {
  return join(...parts);
}

export function normCase(value) {
  const text = String(value ?? '');
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

export function pathKey(value) {
  return normCase(value);
}

export function isFile(file) {
  return file != null && Boolean(statSync(file, { throwIfNoEntry: false })?.isFile());
}

export function isDirectory(folder) {
  return Boolean(statSync(folder, { throwIfNoEntry: false })?.isDirectory());
}

export function isInside(root, path) {
  const below = relative(root, path);
  return below !== '..' && !below.startsWith('..' + sep) && !isAbsolute(below);
}

// Resolve an absent leaf as well as an existing file or junction. A dangling link still has a target.
export function canonicalPath(path, links = 0) {
  if (links > 40) throw new Error(`无法解析循环路径链接：${path}`);
  const target = resolve(path);
  try {
    return realpathSync.native(target);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return canonicalPath(resolve(dirname(target), readlinkSync(target)), links + 1);
  }
  const parent = dirname(target);
  return parent === target ? target : resolve(canonicalPath(parent, links), basename(target));
}

// Legacy catalogs sort keys by Unicode code point and preserve the file's UTF-8 spelling.
function compareKeys(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (isRecord(value)) {
    return '{'
      + Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort(compareKeys)
        .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
        .join(',')
      + '}';
  }
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new TypeError('数据不能序列化为 JSON');
  }
  return JSON.stringify(value);
}
