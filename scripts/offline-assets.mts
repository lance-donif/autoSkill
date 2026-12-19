// Fetch verified runtime archives and locked npm tarballs for a native offline build.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { readJson, writeJson } from './lib/fs-utils.mts';
import { sha256Bytes, sha256File as sha256 } from './lib/hash.mts';
import { isInside } from './lib/path-utils.mts';

export { isInside, sha256, sha256Bytes };

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const NODE_VERSION = '24.15.0';
export const CHROME_VERSION = '157.0.8103.78';

export interface FetchedAsset {
  file: string | undefined;
  url: string;
  bytes: number;
  sha256: string;
}

export interface FetchedNodeAsset extends FetchedAsset {
  version: string;
  archive: string;
}

interface PackageLockEntry {
  version?: string;
  dev?: boolean;
  resolved?: string;
  integrity?: string;
  os?: string[];
  cpu?: string[];
}

interface PackageLock {
  packages?: Record<string, PackageLockEntry>;
}

export interface LockedNpmPackage {
  package_path: string;
  name: string;
  version: string;
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  integrity: string;
}

export interface TarEntry {
  name: string;
  type: 'dir' | 'symlink' | 'link' | 'file';
  mode: number;
  data: Buffer;
}

export async function fetchFile(url: string, target: string): Promise<FetchedAsset> {
  mkdirSync(dirname(target), { recursive: true });
  const sourceFile = `${target}.source.json`;
  let cached: Partial<FetchedAsset> | null = null;
  try {
    cached = readJson<Partial<FetchedAsset>>(sourceFile);
  } catch {
    cached = null;
  }
  if (cached && cached.url === url && existsSync(target) && cached.sha256 === sha256(target)) {
    return {
      file: target.split(/[\\/]/).pop(),
      url,
      bytes: statSync(target).size,
      sha256: cached.sha256,
    };
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(`下载失败 (${response.status}): ${url}`);
  }
  const buf = Buffer.from(await response.arrayBuffer());
  const partial = `${target}.part`;
  writeFileSync(partial, buf);
  const digest = sha256Bytes(buf);
  const result: FetchedAsset = {
    file: target.split(/[\\/]/).pop(),
    url,
    bytes: buf.length,
    sha256: digest,
  };
  renameSync(partial, target);
  const sourcePartial = `${sourceFile}.part`;
  writeJson(sourcePartial, result);
  renameSync(sourcePartial, sourceFile);
  return result;
}

export async function fetchNode(assets: string, platformName: string): Promise<FetchedNodeAsset> {
  const ext = platformName === 'win-x64' ? 'zip' : 'tar.gz';
  const archiveName = `node-v${NODE_VERSION}-${platformName}.${ext}`;
  const baseUrl = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const url = `${baseUrl}/${archiveName}`;
  const item = await fetchFile(url, join(assets, 'node', `node.${ext}`));
  const sumsResp = await fetch(`${baseUrl}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60_000) });
  if (!sumsResp.ok) {
    throw new Error(`无法读取 Node.js SHASUMS256.txt (${sumsResp.status})`);
  }
  const sumsText = await sumsResp.text();
  const line = sumsText.split(/\r?\n/).find((row) => row.trim().endsWith(` ${archiveName}`));
  const expected = line ? line.trim().split(/\s+/)[0] : '';
  if (!expected || item.sha256 !== expected) {
    throw new Error(`Node.js 压缩包校验失败：${archiveName}`);
  }
  return { ...item, version: NODE_VERSION, archive: archiveName };
}

function targetParts(target: string): { os: string; cpu: string; koffi: string } {
  if (target === 'windows-x64') return { os: 'win32', cpu: 'x64', koffi: '@koromix/koffi-win32-x64' };
  if (target === 'linux-x64') return { os: 'linux', cpu: 'x64', koffi: '@koromix/koffi-linux-x64' };
  if (target === 'linux-arm64') return { os: 'linux', cpu: 'arm64', koffi: '@koromix/koffi-linux-arm64' };
  throw new Error(`不支持的离线打包目标：${target}`);
}

function matchesPlatform(entry: PackageLockEntry, osName: string, cpuName: string): boolean {
  if (Array.isArray(entry.os) && !entry.os.includes(osName)) return false;
  if (Array.isArray(entry.cpu) && !entry.cpu.includes(cpuName)) return false;
  return true;
}

export async function fetchLockedNpmPackages(
  assets: string,
  target: string,
): Promise<{ lockSha: string; packages: LockedNpmPackage[] }> {
  const lockPath = join(ROOT, 'package-lock.json');
  const lockSha = sha256(lockPath);
  const lock = readJson<PackageLock>(lockPath);
  const { os, cpu, koffi } = targetParts(target);
  const npmDir = join(assets, 'npm');
  mkdirSync(npmDir, { recursive: true });

  const inventory: Array<LockedNpmPackage | undefined> = [];
  const seenPackages = new Set<string>();
  const koffiVersion = lock.packages?.['node_modules/koffi']?.version || '3.4.0';

  const pending = Object.entries(lock.packages || {}).entries();
  async function download(): Promise<void> {
    for (const [index, [pkgPath, entry]] of pending) {
      if (!pkgPath.startsWith('node_modules/') || entry.dev || !entry.resolved) continue;
      if (!matchesPlatform(entry, os, cpu)) continue;
      const pkgName = pkgPath.slice('node_modules/'.length);
      const safeFile = pkgName.replaceAll('/', '__') + '.tgz';
      const fetched = await fetchFile(entry.resolved, join(npmDir, safeFile));
      if (entry.integrity?.startsWith('sha512-')) {
        const actualSri = 'sha512-' + createHash('sha512').update(readFileSync(join(npmDir, safeFile))).digest('base64');
        if (actualSri !== entry.integrity) {
          throw new Error(`npm tarball integrity mismatch: ${pkgName}`);
        }
      }
      seenPackages.add(pkgName);
      inventory[index] = {
        package_path: pkgPath,
        name: pkgName,
        version: entry.version || '',
        file: safeFile,
        url: entry.resolved,
        bytes: fetched.bytes,
        sha256: fetched.sha256,
        integrity: entry.integrity || '',
      };
    }
  }
  await Promise.all(Array.from({ length: 6 }, download));

  if (!seenPackages.has(koffi)) {
    const shortName = koffi.split('/')[1];
    const koffiUrl = `https://registry.npmjs.org/${koffi}/-/${shortName}-${koffiVersion}.tgz`;
    const safeFile = koffi.replaceAll('/', '__') + '.tgz';
    const fetched = await fetchFile(koffiUrl, join(npmDir, safeFile));
    inventory.push({
      package_path: `node_modules/${koffi}`,
      name: koffi,
      version: koffiVersion,
      file: safeFile,
      url: koffiUrl,
      bytes: fetched.bytes,
      sha256: fetched.sha256,
      integrity: '',
    });
  }

  if (sha256(lockPath) !== lockSha) {
    throw new Error('package-lock.json changed during asset download');
  }
  return { lockSha, packages: inventory.filter((item): item is LockedNpmPackage => item !== undefined) };
}

function readTarString(buf: Buffer | Uint8Array, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return Buffer.from(slice.subarray(0, zero === -1 ? len : zero)).toString('utf8');
}

function parsePaxHeaders(buf: Buffer | Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const text = Buffer.from(buf).toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const space = text.indexOf(' ', pos);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, pos + len);
    const eq = record.indexOf('=');
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1).replace(/\n$/, '');
    }
    pos += len;
  }
  return out;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export function readTarGzEntries(archivePath: string): TarEntry[] {
  const raw = readFileSync(archivePath);
  const tar = archivePath.endsWith('.tar') ? raw : gunzipSync(raw);
  const entries: TarEntry[] = [];
  let offset = 0;
  let pax: Record<string, string> = {};
  let longName: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;
    const name = readTarString(header, 0, 100);
    const modeStr = readTarString(header, 100, 8).trim();
    const sizeStr = readTarString(header, 124, 12).trim();
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = readTarString(header, 345, 155);
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    const mode = modeStr ? Number.parseInt(modeStr, 8) : 0o644;
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === 'x') {
      pax = { ...pax, ...parsePaxHeaders(data) };
      continue;
    }
    if (typeFlag === 'g') {
      continue;
    }
    if (typeFlag === 'L') {
      longName = data.subarray(0, size).toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const fullName = pax.path || longName || (prefix ? `${prefix}/${name}` : name);
    pax = {};
    longName = null;
    if (!fullName) continue;
    entries.push({
      name: fullName.replace(/^\.\//, ''),
      type: typeFlag === '5' ? 'dir' : typeFlag === '2' ? 'symlink' : typeFlag === '1' ? 'link' : 'file',
      mode,
      data: Buffer.from(data),
    });
  }
  return entries;
}

export function extractTarGz(
  archivePath: string,
  destDir: string,
  { stripComponents = 0, preserveModes = true }: { stripComponents?: number; preserveModes?: boolean } = {},
): void {
  const resolvedDest = resolve(destDir);
  mkdirSync(resolvedDest, { recursive: true });
  for (const entry of readTarGzEntries(archivePath)) {
    const parts = entry.name.replaceAll('\\', '/').split('/').filter(Boolean);
    const relParts = parts.slice(stripComponents);
    if (!relParts.length) continue;
    if (relParts.some((p) => p === '..' || p === '.')) {
      throw new Error(`Unsafe archive member: ${entry.name}`);
    }
    const target = resolve(resolvedDest, ...relParts);
    if (!isInside(resolvedDest, target)) {
      throw new Error(`Unsafe archive member: ${entry.name}`);
    }
    if (entry.type === 'dir') {
      mkdirSync(target, { recursive: true });
    } else if (entry.type === 'file') {
      mkdirSync(dirname(target), { recursive: true });
      if (existsSync(target)) unlinkSync(target);
      writeFileSync(target, entry.data);
      if (preserveModes && process.platform !== 'win32' && entry.mode) {
        chmodSync(target, entry.mode & 0o777);
      }
    }
  }
}
