// Fetch verified runtime archives and locked npm tarballs for a native offline build.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { resolveRuntimeNpmPackages, type LockTargetPlatform } from '../skills/autoskill/app/autoskill/pnpm-lock.mts';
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

export async function fetchFile(
  url: string,
  target: string,
  options: { verify?: (buf: Buffer, sha256: string) => void } = {},
): Promise<FetchedAsset> {
  mkdirSync(dirname(target), { recursive: true });
  const sourceFile = `${target}.source.json`;
  let cached: Partial<FetchedAsset> | null = null;
  try {
    cached = readJson<Partial<FetchedAsset>>(sourceFile);
  } catch {
    cached = null;
  }
  if (cached && cached.url === url && existsSync(target) && cached.sha256 === sha256(target)) {
    if (options.verify) {
      try {
        options.verify(readFileSync(target), cached.sha256);
      } catch (err: unknown) {
        if (existsSync(target)) unlinkSync(target);
        if (existsSync(sourceFile)) unlinkSync(sourceFile);
        throw err;
      }
    }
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
  const digest = sha256Bytes(buf);
  if (options.verify) {
    options.verify(buf, digest);
  }
  const partial = `${target}.part`;
  writeFileSync(partial, buf);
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
  const sumsResp = await fetch(`${baseUrl}/SHASUMS256.txt`, { signal: AbortSignal.timeout(60_000) });
  if (!sumsResp.ok) {
    throw new Error(`无法读取 Node.js SHASUMS256.txt (${sumsResp.status})`);
  }
  const sumsText = await sumsResp.text();
  const line = sumsText.split(/\r?\n/).find((row) => row.trim().endsWith(` ${archiveName}`));
  const expected = line ? line.trim().split(/\s+/)[0] : '';
  if (!expected) {
    throw new Error(`Node.js 校验清单缺少条目：${archiveName}`);
  }
  const url = `${baseUrl}/${archiveName}`;
  const item = await fetchFile(url, join(assets, 'node', `node.${ext}`), {
    verify: (_buf, digest) => {
      if (digest !== expected) {
        throw new Error(`Node.js 压缩包校验失败：${archiveName}`);
      }
    },
  });
  return { ...item, version: NODE_VERSION, archive: archiveName };
}

function targetPlatform(target: string): LockTargetPlatform {
  if (target === 'windows-x64') return { os: 'win32', cpu: 'x64' };
  if (target === 'linux-x64') return { os: 'linux', cpu: 'x64', libc: 'glibc' };
  if (target === 'linux-arm64') return { os: 'linux', cpu: 'arm64', libc: 'glibc' };
  throw new Error(`不支持的离线打包目标：${target}`);
}

export async function fetchLockedNpmPackages(
  assets: string,
  target: string,
): Promise<{ lockSha: string; packages: LockedNpmPackage[] }> {
  const lockPath = join(ROOT, 'pnpm-lock.yaml');
  const lockBytes = readFileSync(lockPath);
  const lockSha = sha256Bytes(lockBytes);
  const resolvedPackages = resolveRuntimeNpmPackages(lockBytes.toString('utf8'), targetPlatform(target));
  const npmDir = join(assets, 'npm');
  mkdirSync(npmDir, { recursive: true });

  const inventory: Array<LockedNpmPackage | undefined> = [];
  const keepFiles = new Set<string>();
  for (const entry of resolvedPackages) {
    keepFiles.add(entry.safe_file);
    keepFiles.add(`${entry.safe_file}.source.json`);
  }

  const pending = resolvedPackages.entries();
  async function download(): Promise<void> {
    for (const [index, entry] of pending) {
      if (!entry.integrity.startsWith('sha512-')) {
        throw new Error(`npm tarball missing sha512 integrity: ${entry.name}@${entry.version}`);
      }
      const targetFile = join(npmDir, entry.safe_file);
      const fetched = await fetchFile(entry.url, targetFile, {
        verify: (buf) => {
          const actualSri = 'sha512-' + createHash('sha512').update(buf).digest('base64');
          if (actualSri !== entry.integrity) {
            throw new Error(`npm tarball integrity mismatch: ${entry.name}@${entry.version}`);
          }
        },
      });
      inventory[index] = {
        package_path: entry.package_path,
        name: entry.name,
        version: entry.version,
        file: entry.safe_file,
        url: entry.url,
        bytes: fetched.bytes,
        sha256: fetched.sha256,
        integrity: entry.integrity,
      };
    }
  }
  await Promise.all(Array.from({ length: 6 }, download));

  for (const existing of readdirSync(npmDir)) {
    if (!keepFiles.has(existing) && (existing.endsWith('.tgz') || existing.endsWith('.tgz.source.json'))) {
      unlinkSync(join(npmDir, existing));
    }
  }

  if (sha256(lockPath) !== lockSha) {
    throw new Error('pnpm-lock.yaml changed during asset download');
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
  const bytes = Buffer.from(buf);
  let pos = 0;
  while (pos < bytes.length) {
    const space = bytes.indexOf(0x20, pos);
    if (space < 0) break;
    const lenStr = bytes.subarray(pos, space).toString('ascii');
    if (!/^\d+$/.test(lenStr)) break;
    const len = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(len) || len <= space - pos + 1 || pos + len > bytes.length) break;
    const record = bytes.subarray(space + 1, pos + len).toString('utf8');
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
    if (sizeStr && !/^[0-7]+$/.test(sizeStr)) {
      throw new Error(`Invalid tar entry size: ${sizeStr}`);
    }
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`Corrupt or truncated tar entry "${name}" (size=${sizeStr || '0'})`);
    }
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
    const normalized = entry.name.replaceAll('\\', '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Unsafe archive member: ${entry.name}`);
    }
    const rawParts = normalized.split('/').filter(Boolean);
    if (rawParts.some((p) => p === '..')) {
      throw new Error(`Unsafe archive member: ${entry.name}`);
    }
    const relParts = rawParts.slice(stripComponents);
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
