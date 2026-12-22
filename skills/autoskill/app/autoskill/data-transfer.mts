// Complete data snapshots preserve ordinary files and verify database and archive inventories.
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync as fsReadSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, posix, win32 } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { noReplace } from './directory-rename.mts';
import { hexId, isRecord, readJsonStrict, sha256, sha256File, stableJson } from './files.mts';
import { BadZipError, METHOD_DEFLATED, openZip, packZip } from './zip.mts';

export interface FileRecord {
  size: number;
  sha256: string;
}
export interface OmittedEntry {
  path: string;
  reason: string;
}
export interface SnapshotResult {
  files: Record<string, FileRecord>;
  directories: string[];
  modes: Record<string, number>;
  sqlite: string[];
  omitted_runtime: OmittedEntry[];
}
export interface DataManifest {
  format: string;
  schema_version: number;
  origin?: string;
  data_id?: unknown;
  created_at?: string;
  files: Record<string, FileRecord>;
  directories?: string[];
  modes?: Record<string, number>;
  sqlite?: string[];
  omitted_runtime?: OmittedEntry[];
}
interface ZipEntryInfo {
  filename: string;
  isDir: boolean;
  externalAttr: number;
  createSystem: number;
}
interface ZipReader {
  entries(): ZipEntryInfo[];
  readText(info: ZipEntryInfo): string;
  readEntry(info: ZipEntryInfo): Buffer;
}
interface NodeError extends Error {
  code?: string;
  errno?: number;
}

export const TRANSIENT = Object.freeze([
  '.local/locks',
  '.local/bridge-io',
  '.local/agent-io',
  '.local/browser-control',
  '.local/logs',
]);
export const MANIFEST = 'data-manifest.json';

export function writeJson(file: unknown, value: unknown): void {
  const f = String(file);
  mkdirSync(dirname(f), { recursive: true });
  const temporary = `${f}.${hexId()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx');
    try {
      const text = JSON.stringify(JSON.parse(stableJson(value)), null, 2) + '\n';
      writeFileSync(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, f);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

export function readJson(file: unknown, defaultValue: unknown = null): unknown {
  try {
    return readJsonStrict(String(file));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return defaultValue === null ? {} : defaultValue;
    throw error;
  }
}

export function digest(file: unknown): string {
  return sha256File(String(file));
}

function isTransient(relative: string): boolean {
  return TRANSIENT.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`));
}

export function inventory(
  root: unknown,
  { directories = null }: { directories?: string[] | null } = {},
): [Record<string, FileRecord>, OmittedEntry[]] {
  const records: Record<string, FileRecord> = {};
  const omitted: OmittedEntry[] = [];
  const rootPath = String(root);

  function visit(folder: string, prefix: string, parents: Set<string>): void {
    if (lstatSync(folder).isSymbolicLink()) {
      throw new Error(`数据目录不能是符号链接：${prefix || folder}`);
    }
    const st = statSync(folder, { bigint: true });
    const real = st.ino ? `${st.dev}:${st.ino}` : folder;
    if (parents.has(real)) {
      throw new Error(`数据目录存在循环目录链接，无法生成完整副本：${prefix}`);
    }
    const ancestors = new Set([...parents, real]);
    const entries = readdirSync(folder).sort();
    for (const name of entries) {
      const rel = prefix + name;
      if (isTransient(rel)) {
        omitted.push({ path: rel, reason: '临时传输或本机进程控制目录，重新启动时重建' });
        continue;
      }
      const entryPath = join(folder, name);
      const lst = lstatSync(entryPath);
      if (lst.isSymbolicLink()) {
        throw new Error(`数据目录存在无法读取的链接：${rel}`);
      }
      if (lst.isDirectory()) {
        if (directories) directories.push(rel);
        visit(entryPath, `${rel}/`, ancestors);
      } else if (lst.isFile()) {
        records[rel] = { size: lst.size, sha256: digest(entryPath) };
      } else {
        throw new Error(`数据目录包含无法作为普通文件保存的对象：${rel}`);
      }
    }
  }

  if (existsSync(rootPath)) {
    visit(rootPath, '', new Set());
  }
  return [records, omitted];
}

export function sqliteFiles(root: unknown, files: Record<string, FileRecord>): Set<string> {
  const found = new Set<string>();
  for (const [name, record] of Object.entries(files)) {
    if (name === '.local/autoskill.db' && record.size >= 16) {
      const fd = openSync(join(String(root), name), 'r');
      try {
        const header = Buffer.alloc(16);
        const bytesRead = fsReadSync(fd, header, 0, 16, 0);
        if (bytesRead === 16 && header.toString('latin1') === 'SQLite format 3\0') {
          found.add(name);
        }
      } finally {
        closeSync(fd);
      }
    }
  }
  return found;
}

function restoreModes(destination: unknown, modes: Record<string, number>): void {
  if (process.platform === 'win32') return;
  const sorted = Object.keys(modes).sort((a, b) => b.split('/').length - a.split('/').length);
  for (const name of sorted) {
    const mode = modes[name];
    if (mode !== undefined) {
      chmodSync(join(String(destination), name), mode);
    }
  }
}

export function snapshot(source: unknown, destination: unknown): SnapshotResult {
  const srcRoot = String(source);
  const dstRoot = String(destination);
  const beforeDirectories: string[] = [];
  const [before, omitted] = inventory(srcRoot, { directories: beforeDirectories });
  const databases = sqliteFiles(srcRoot, before);
  const sidecars = new Set<string>();
  for (const name of databases) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      sidecars.add(name + suffix);
    }
  }
  const modes: Record<string, number> = {};
  for (const name of [...beforeDirectories, ...Object.keys(before)]) {
    if (!sidecars.has(name)) {
      modes[name] = statSync(join(srcRoot, name)).mode & 0o7777;
    }
  }
  mkdirSync(dstRoot, { recursive: true });
  for (const name of beforeDirectories) {
    mkdirSync(join(dstRoot, name), { recursive: true });
  }
  for (const name of Object.keys(before)) {
    if (databases.has(name) || sidecars.has(name)) continue;
    const target = join(dstRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(srcRoot, name), target);
    const st = statSync(join(srcRoot, name));
    utimesSync(target, st.atime, st.mtime);
  }
  for (const name of databases) {
    const srcFile = join(srcRoot, name);
    const target = join(dstRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    const original = new DatabaseSync(srcFile, { readOnly: true, timeout: 30_000 });
    try {
      const escapedTarget = target.replaceAll("'", "''");
      original.exec(`VACUUM INTO '${escapedTarget}'`);
    } finally {
      original.close();
    }
    const copied = new DatabaseSync(target, { readOnly: true, timeout: 30_000 });
    try {
      const row = copied.prepare('PRAGMA integrity_check').get() as { integrity_check?: SQLOutputValue } | undefined;
      if (row?.integrity_check !== 'ok') {
        throw new Error(`SQLite 数据快照校验失败：${name}`);
      }
    } finally {
      copied.close();
    }
    const st = statSync(srcFile);
    utimesSync(target, st.atime, st.mtime);
  }
  const afterDirectories: string[] = [];
  const [after] = inventory(srcRoot, { directories: afterDirectories });
  const sharedMemory = new Set(Array.from(databases, (n) => `${n}-shm`));
  const stripShm = (map: Record<string, FileRecord>): Record<string, FileRecord> => (
    Object.fromEntries(Object.entries(map).filter(([k]) => !sharedMemory.has(k)))
  );
  if (stableJson(stripShm(before)) !== stableJson(stripShm(after)) || stableJson(beforeDirectories) !== stableJson(afterDirectories)) {
    throw new Error('复制期间源数据发生变化，未发布副本；请结束活动任务后重试');
  }
  const [saved] = inventory(dstRoot);
  for (const [name, record] of Object.entries(before)) {
    if (!databases.has(name) && !sidecars.has(name) && stableJson(saved[name]) !== stableJson(record)) {
      throw new Error(`数据文件复制后校验失败：${name}`);
    }
  }
  restoreModes(dstRoot, modes);
  return {
    files: saved,
    directories: beforeDirectories,
    modes,
    sqlite: [...databases].sort(),
    omitted_runtime: omitted,
  };
}

const WIN_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

export function relativeName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('数据包文件路径必须是字符串');
  if (
    !value
    || value.includes('\0')
    || value.startsWith('/')
    || win32.isAbsolute(value)
    || /^[A-Za-z]:/.test(value)
    || value.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`数据包文件路径无效：${value}`);
  }
  const parts = value.split('/');
  if (process.platform === 'win32') {
    for (const part of parts) {
      const hasBadChar = Array.from(part).some((ch) => '<>:"\\|?*'.includes(ch) || ch.charCodeAt(0) < 32);
      const stem = (part.split('.', 1)[0] ?? '').toUpperCase();
      if (hasBadChar || part.endsWith(' ') || part.endsWith('.') || WIN_RESERVED.has(stem)) {
        throw new Error(`数据包文件名无法在当前 Windows 文件系统表示，未导入：${value}`);
      }
    }
  }
  return posix.normalize(value);
}

function normCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function archiveEntries(zip: ZipReader): Map<string, ZipEntryInfo> {
  const entries = new Map<string, ZipEntryInfo>();
  const seen = new Set<string>();
  for (const info of zip.entries()) {
    const rawName = info.isDir && info.filename.endsWith('/') ? info.filename.slice(0, -1) : info.filename;
    const name = relativeName(rawName);
    const kind = (info.externalAttr >>> 16) & 0o170000;
    if (![0, 0o100000, 0o040000].includes(kind) || (kind === 0o040000 && !info.isDir)) {
      throw new Error(`数据包不能用链接或特殊对象冒充文件：${name}`);
    }
    const key = normCase(name);
    if (seen.has(key)) throw new Error(`数据包包含重复或在本机冲突的路径：${name}`);
    seen.add(key);
    entries.set(name, info);
  }
  const fileSet = new Set<string>();
  for (const [name, info] of entries.entries()) {
    if (!info.isDir) fileSet.add(normCase(name));
  }
  for (const name of entries.keys()) {
    let parent = posix.dirname(name);
    while (parent && parent !== '.') {
      if (fileSet.has(normCase(parent))) {
        throw new Error(`数据包的文件与目录路径冲突：${name}`);
      }
      parent = posix.dirname(parent);
    }
  }
  return entries;
}

function archiveLayout(zip: ZipReader, entries: Map<string, ZipEntryInfo>): [string, DataManifest | null] {
  const manifestEntry = entries.get(MANIFEST);
  if (manifestEntry) {
    const manifest = JSON.parse(zip.readText(manifestEntry));
    if (
      !isRecord(manifest) || manifest.format !== 'autoskill-data'
      || manifest.schema_version !== 1 || !isRecord(manifest.files)
    ) {
      throw new Error('数据包清单格式无效');
    }
    if (!Array.isArray(manifest.directories ?? []) || !isRecord(manifest.modes ?? {})) {
      throw new Error('数据包目录或权限清单格式无效');
    }
    return ['data/', manifest as unknown as DataManifest];
  }
  const roots = Array.from(entries.keys()).filter((name) => (
    name === 'data-root.json' || (name.endsWith('/data-root.json') && name.split('/').length === 2)
  ));
  const rootEntryName = roots[0];
  if (roots.length !== 1 || !rootEntryName) {
    throw new Error('普通 ZIP 必须包含一个完整 data-root.json 数据根，可平铺或放在一个顶层目录中');
  }
  const rootEntry = entries.get(rootEntryName);
  if (!rootEntry) {
    throw new Error('普通 ZIP 必须包含一个完整 data-root.json 数据根，可平铺或放在一个顶层目录中');
  }
  const metadata = JSON.parse(zip.readText(rootEntry));
  if (!isRecord(metadata) || metadata.schema_version !== 1 || typeof metadata.data_id !== 'string' || !metadata.data_id) {
    throw new Error('普通 ZIP 的数据根标识无效');
  }
  return [rootEntryName.slice(0, -'data-root.json'.length), null];
}

function archiveContents(
  entries: Map<string, ZipEntryInfo>,
  prefix: string,
  manifest: DataManifest | null,
): [Record<string, ZipEntryInfo>, Set<string>, Record<string, number>] {
  const files: Record<string, ZipEntryInfo> = {};
  const directories = new Set<string>();
  const modes: Record<string, number> = {};
  const trimmedPrefix = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  for (const [name, info] of entries.entries()) {
    if ((name === trimmedPrefix && info.isDir) || (manifest !== null && name === MANIFEST)) continue;
    if (!name.startsWith(prefix)) throw new Error(`数据包含数据根之外的内容，未静默丢弃：${name}`);
    const rel = relativeName(name.slice(prefix.length));
    if (info.isDir) directories.add(rel);
    else {
      files[rel] = info;
    }
    let parent = posix.dirname(rel);
    while (parent && parent !== '.') {
      directories.add(parent);
      parent = posix.dirname(parent);
    }
    if (info.createSystem === 3 && (info.externalAttr >>> 16)) {
      modes[rel] = (info.externalAttr >>> 16) & 0o7777;
    }
  }
  if (manifest !== null) {
    const expected = new Set(Object.keys(manifest.files).map((n) => relativeName(n)));
    const declared = new Set((manifest.directories ?? []).map((n) => relativeName(n)));
    const parents = new Set<string>();
    for (const name of expected) {
      let parent = posix.dirname(name);
      while (parent && parent !== '.') {
        parents.add(parent);
        parent = posix.dirname(parent);
      }
    }
    const actualFiles = new Set(Object.keys(files));
    if (expected.size !== actualFiles.size || [...expected].some((n) => !actualFiles.has(n))) {
      throw new Error('数据包内容与完整清单不一致，未导入任何数据');
    }
    for (const d of directories) {
      if (!declared.has(d) && !parents.has(d)) {
        throw new Error('数据包内容与完整清单不一致，未导入任何数据');
      }
    }
    for (const d of declared) {
      directories.add(d);
    }
    const allowedPaths = new Set([...expected, ...directories]);
    for (const [name, mode] of Object.entries(manifest.modes ?? {})) {
      const norm = relativeName(name);
      if (
        !allowedPaths.has(norm)
        || !Number.isInteger(mode) || mode < 0 || mode > 0o7777
        || (Object.hasOwn(modes, name) && modes[name] !== mode)
      ) {
        throw new Error(`数据包文件权限清单无效：${name}`);
      }
      modes[name] = mode;
    }
  }
  for (const name of Object.keys(files)) {
    if (directories.has(name)) throw new Error('数据包的文件与目录清单冲突');
  }
  return [files, directories, modes];
}

export function extract(archivePath: unknown, destination: unknown): DataManifest {
  const zip = openZip(String(archivePath)) as ZipReader;
  const entries = archiveEntries(zip);
  const [prefix, manifest] = archiveLayout(zip, entries);
  const [files, directories, modes] = archiveContents(entries, prefix, manifest);
  const dst = String(destination);
  for (const name of [...directories].sort()) {
    mkdirSync(join(dst, name), { recursive: true });
  }
  const records: Record<string, FileRecord> = {};
  for (const [name, info] of Object.entries(files)) {
    const file = join(dst, name);
    mkdirSync(dirname(file), { recursive: true });
    const data = zip.readEntry(info);
    writeFileSync(file, data, { flag: 'wx' });
    const record: FileRecord = { size: data.length, sha256: sha256(data) };
    if (manifest !== null && stableJson(record) !== stableJson(manifest.files[name])) {
      throw new Error(`数据包文件校验失败：${name}`);
    }
    records[name] = record;
  }
  restoreModes(dst, modes);
  return manifest || {
    format: 'autoskill-data',
    schema_version: 1,
    origin: 'folder-zip',
    files: records,
    directories: [...directories].sort(),
    modes,
    sqlite: [],
    omitted_runtime: [],
  };
}

export function publishDirectory(source: unknown, target: unknown): void {
  const src = String(source);
  const dst = String(target);
  if (process.platform === 'win32') {
    renameSync(src, dst);
    return;
  }
  if (!noReplace) {
    const err = new Error('当前文件系统接口不支持不覆盖的原子目录发布，原目录未修改') as NodeError;
    err.code = 'ENOTSUP';
    throw err;
  }
  const rc = noReplace(src, dst);
  if (rc !== 0) {
    const err = new Error(`原子目录发布失败（errno ${rc}）`) as NodeError;
    err.errno = rc;
    err.code = rc === 17 ? 'EEXIST' : rc === 39 ? 'ENOTEMPTY' : 'EIO';
    throw err;
  }
  const fd = openSync(dirname(dst), 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function fsyncFile(file: string): void {
  const mode = process.platform === 'win32' ? 'r+' : 'r';
  const fd = openSync(file, mode);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function syncTree(root: unknown): void {
  const rootPath = String(root);
  const dirs: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        dirs.push(full);
        visit(full);
      } else if (entry.isFile()) {
        fsyncFile(full);
      }
    }
  };
  visit(rootPath);
  if (process.platform !== 'win32') {
    for (const folder of [...dirs.reverse(), rootPath]) {
      const fd = openSync(folder, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
}

export function archive(root: unknown, destination: unknown, manifest: DataManifest): void {
  const rootPath = String(root);
  const dest = String(destination);
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) throw new Error('导出目标已存在，请选择新的文件名，原文件未覆盖');
  const temporary = join(dirname(dest), `.autoskill-data-${hexId()}.zip`);
  let owned = false;
  try {
    const entries: Array<Parameters<typeof packZip>[0] extends Iterable<infer E> ? E : never> = [
      { name: MANIFEST, data: Buffer.from(stableJson(manifest), 'utf8'), method: METHOD_DEFLATED, forceZip64: true },
    ];
    for (const name of manifest.directories ?? []) {
      const st = statSync(join(rootPath, name));
      entries.push({ name: `data/${name}/`, isDirectory: true, mtime: st.mtime, mode: st.mode & 0o7777 });
    }
    for (const name of Object.keys(manifest.files)) {
      const full = join(rootPath, name);
      const st = statSync(full);
      entries.push({
        name: `data/${name}`,
        data: readFileSync(full),
        mtime: st.mtime,
        mode: st.mode & 0o7777,
        method: METHOD_DEFLATED,
        forceZip64: true,
      });
    }
    const zipBytes = packZip(entries);
    writeFileSync(temporary, zipBytes);
    fsyncFile(temporary);
    try {
      linkSync(temporary, dest);
      owned = true;
    } catch (linkError) {
      if ((linkError as NodeError | null)?.code !== 'EXDEV') throw linkError;
      const fd = openSync(dest, 'wx');
      owned = true;
      try {
        writeFileSync(fd, zipBytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    if (owned) {
      try { unlinkSync(dest); } catch { /* ignore */ }
    }
    throw error;
  } finally {
    try { unlinkSync(temporary); } catch { /* ignore */ }
  }
}

export { BadZipError };
