import { textOrEmpty } from './core/text.mts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import type { PathLike } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256(value: string | NodeJS.ArrayBufferView): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256File(file: PathLike): string {
  return sha256(readFileSync(file));
}

export function shortSha256(value: string | NodeJS.ArrayBufferView, length = 12): string {
  return sha256(value).slice(0, length);
}

export function hexId(prefix = '', length = 32): string {
  const hex = randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
  return prefix ? `${prefix}${hex}` : hex;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stripBom(text: unknown): string {
  return textOrEmpty(text).replace(/^\uFEFF/, '');
}

export function readText(file: PathLike, encoding: BufferEncoding = 'utf8'): string {
  return readFileSync(file, encoding);
}

export function readJsonStrict(file: PathLike) {
  return JSON.parse(stripBom(readText(file)));
}

export function readJsonOrNull(file: PathLike) {
  try {
    return readJsonStrict(file);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    return null;
  }
}

export function readJson(file: PathLike, fallback: unknown = {}) {
  try {
    return readJsonStrict(file);
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') throw error;
    return fallback;
  }
}

export function writeJson(file: string, value: unknown, options?: { mode?: number }): void {
  return atomicWrite(file, JSON.stringify(value, null, 2) + '\n', options);
}

export function atomicWrite(file: string, contents: string | NodeJS.ArrayBufferView, options?: { mode?: number }): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().replaceAll('-', '')}.tmp`;
  const fd = openSync(temporary, 'wx', options?.mode);
  try {
    try {
      if (typeof contents === 'string') {
        writeFileSync(fd, contents, 'utf8');
      } else {
        writeFileSync(fd, contents);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch (cleanup) {
      if (getErrorCode(cleanup) !== 'ENOENT') throw new AggregateError([error, cleanup], getErrorMessage(error));
    }
    throw error;
  }
}

export function atomicCopy(source: PathLike, dest: string): void {
  return atomicWrite(dest, readFileSync(source));
}

export function safeUnlink(file: PathLike, { ignoreErrors = false }: { ignoreErrors?: boolean } = {}): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT' || ignoreErrors) return false;
    throw error;
  }
}

export function writeBytes(file: string, bytes: string | NodeJS.ArrayBufferView): void {
  return atomicWrite(file, bytes);
}

export function fsyncFile(file: PathLike): void {
  const mode = process.platform === 'win32' ? 'r+' : 'r';
  const fd = openSync(file, mode);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function copyFilePreserving(source: PathLike, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  if (process.platform !== 'win32') {
    chmodSync(target, statSync(source).mode & 0o777);
  }
}

export function ensureDir(folder: string): string {
  mkdirSync(folder, { recursive: true });
  return folder;
}

export function joinPath(...parts: string[]): string {
  return join(...parts);
}

export function normCase(value: unknown): string {
  const text = textOrEmpty(value);
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

export function pathKey(value: unknown): string {
  return normCase(value);
}

export function isFile(file: PathLike | null | undefined): boolean {
  return file != null && Boolean(statSync(file, { throwIfNoEntry: false })?.isFile());
}

export function isDirectory(folder: PathLike): boolean {
  return Boolean(statSync(folder, { throwIfNoEntry: false })?.isDirectory());
}

export function isInside(root: string, path: string): boolean {
  const below = relative(root, path);
  return below !== '..' && !below.startsWith('..' + sep) && !isAbsolute(below);
}

// Resolve an absent leaf as well as an existing file or junction. A dangling link still has a target.
export function canonicalPath(path: string, links = 0): string {
  if (links > 40) throw new Error(`无法解析循环路径链接：${path}`);
  const target = resolve(path);
  try {
    return realpathSync.native(target);
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return canonicalPath(resolve(dirname(target), readlinkSync(target)), links + 1);
  }
  const parent = dirname(target);
  return parent === target ? target : resolve(canonicalPath(parent, links), basename(target));
}

// Legacy catalogs sort keys by Unicode code point and preserve the file's UTF-8 spelling.
function compareKeys(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? JSON.stringify({ $type: 'Date', value: value.toISOString() }) : '{"$type":"Date","value":null}';
  }
  if (value instanceof RegExp) {
    return `{"$type":"RegExp","flags":${JSON.stringify(value.flags)},"source":${JSON.stringify(value.source)}}`;
  }
  if (value instanceof Set) {
    const items = Array.from(value, (item) => stableJson(item)).sort(compareKeys);
    return `{"$type":"Set","values":[${items.join(',')}]}`;
  }
  if (value instanceof Map) {
    const entries = Array.from(value.entries(), ([k, v]) => [stableJson(k), stableJson(v)] as const)
      .sort(([left], [right]) => compareKeys(left, right))
      .map(([k, v]) => `[${k},${v}]`);
    return `{"$type":"Map","entries":[${entries.join(',')}]}`;
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return `{"$type":${JSON.stringify(value.constructor.name)},"base64":${JSON.stringify(Buffer.from(view).toString('base64'))}}`;
  }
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
