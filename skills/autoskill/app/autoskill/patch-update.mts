// Apply verified cross-platform incremental program patch ZIPs safely without touching vendor binaries or user data.
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalPath, isFile, isInside, isRecord, readJsonStrict, sha256 } from './files.mts';
import * as paths from './paths.mts';
import { computeDepsLockDigest as computePnpmDepsLockDigest } from './pnpm-lock.mts';
import { openZip } from './zip.mts';

// Baseline deps_lock_sha256 shared across v3.3.0..v3.3.7 (identical npm dependency tree).
export const V333_BASELINE_DEPS_LOCK_SHA256 = '5d0da4fea18940f752fa136c8afa4b1a2bfd9a0c0e0a6cd038cc7504c5f7361d';

const ALLOWED_PATCH_PREFIXES = [
  'plugin/',
  'locale/',
  'autoskill/app/',
  'autoskill/references/',
  'autoskill/scripts/',
  'autoskill/examples/',
  'docs/',
];
const ALLOWED_PATCH_EXACT = new Set([
  'package.json',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'setup-linux.sh',
  'autoskill/SKILL.md',
  'autoskill/autoskill',
  'autoskill/autoskill.cmd',
  'autoskill/autoskill.ps1',
]);

interface ProgramLayout {
  kind: 'bundle' | 'source';
  root: string;
  skillDir: string;
}

function sha256Bytes(buf: Buffer | string): string {
  return sha256(buf);
}

// Compute a version-independent SHA-256 of the locked runtime dependency tree (ignoring root package version and devDependencies).
export function computeDepsLockDigest(lockRaw: Buffer | string): string {
  const text = Buffer.isBuffer(lockRaw) ? lockRaw.toString('utf8') : String(lockRaw || '');
  return computePnpmDepsLockDigest(text);
}

export function computePkgDepsDigest(dependencies: unknown): string | null {
  if (!isRecord(dependencies)) return null;
  const sorted = Object.keys(dependencies)
    .sort()
    .map((k) => [k, String(dependencies[k])]);
  if (!sorted.length) return null;
  return sha256Bytes(Buffer.from(JSON.stringify(sorted), 'utf8'));
}

export function isAllowedPatchMember(name: unknown): name is string {
  if (typeof name !== 'string' || !name || name.startsWith('/') || name.includes('\\') || name.includes('..')) {
    return false;
  }
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p === 'workspace' || p === '.local')) return false;
  if (name.startsWith('autoskill/vendor/') || name.startsWith('autoskill/node_modules/')) return false;
  if (ALLOWED_PATCH_EXACT.has(name)) return true;
  return ALLOWED_PATCH_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function detectProgramRoot(skillDir = paths.SKILL): ProgramLayout {
  const resolvedSkill = resolve(skillDir);
  const parent = resolve(resolvedSkill, '..');
  if (isFile(join(parent, 'package-manifest.json')) || (isFile(join(parent, 'package.json')) && existsSync(join(parent, 'autoskill', 'SKILL.md')))) {
    return { kind: 'bundle', root: parent, skillDir: join(parent, 'autoskill') };
  }
  const grandParent = resolve(resolvedSkill, '..', '..');
  if (isFile(join(grandParent, 'package.json')) && existsSync(join(grandParent, 'skills', 'autoskill', 'SKILL.md'))) {
    return { kind: 'source', root: grandParent, skillDir: join(grandParent, 'skills', 'autoskill') };
  }
  throw new Error('未识别出有效的 autoSkill 安装根目录，无法应用增量更新包');
}

type RollbackEntry =
  | { kind: 'restore'; path: string; bytes: Buffer }
  | { kind: 'remove'; path: string };

const MAX_PATCH_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_PATCH_TOTAL_BYTES = 64 * 1024 * 1024;

function resolveCanonicalTarget(target: string, realRoot: string): string {
  const resolvedTarget = resolve(target);
  const rel = relative(realRoot, resolvedTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`增量包目标路径越界：${target}`);
  }
  const parts = rel ? rel.split(sep).filter(Boolean) : [];
  let existing = realRoot;
  let missingIndex = parts.length;
  for (let i = 0; i < parts.length; i += 1) {
    const candidate = resolve(existing, parts[i] ?? '');
    const lst = lstatSync(candidate, { throwIfNoEntry: false });
    if (!lst) {
      missingIndex = i;
      break;
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`增量包目标路径包含符号链接，已拒绝覆盖：${target}`);
    }
    existing = candidate;
  }
  const realAncestor = canonicalPath(existing);
  if (!isInside(realRoot, realAncestor)) {
    throw new Error(`增量包目标路径越界：${target}`);
  }
  const tail = parts.slice(missingIndex);
  return tail.length ? resolve(realAncestor, ...tail) : realAncestor;
}

function mapMemberToDisk(layout: ProgramLayout, memberName: string): string {
  const realRoot = canonicalPath(layout.root);
  let target: string;
  if (layout.kind === 'bundle') {
    target = resolve(realRoot, memberName);
  } else if (memberName === 'autoskill' || memberName.startsWith('autoskill/')) {
    const realSkillDir = canonicalPath(layout.skillDir);
    const sub = memberName.slice('autoskill/'.length);
    target = resolve(realSkillDir, sub);
  } else {
    target = resolve(realRoot, memberName);
  }
  const realTarget = resolveCanonicalTarget(target, realRoot);
  if (!isInside(realRoot, realTarget)) {
    throw new Error(`增量包目标路径越界：${memberName}`);
  }
  return realTarget;
}

function writeAtomic(targetPath: string, data: Buffer | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.patch-${randomUUID().slice(0, 8)}.tmp`;
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, targetPath);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

function recordCreatedDirs(targetPath: string, realRoot: string, createdDirs: string[]): void {
  let current = dirname(targetPath);
  const missing: string[] = [];
  while (isInside(realRoot, current) && current !== realRoot && !existsSync(current)) {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const dir = missing[i];
    if (dir && !createdDirs.includes(dir)) createdDirs.push(dir);
  }
}

function rollbackEntries(entries: RollbackEntry[], createdDirs: string[]): void {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry) continue;
    try {
      if (entry.kind === 'remove') {
        if (existsSync(entry.path)) rmSync(entry.path, { force: true });
      } else {
        writeAtomic(entry.path, entry.bytes);
      }
    } catch {
      // Best-effort rollback for remaining entries.
    }
  }
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    const dir = createdDirs[i];
    if (!dir) continue;
    try {
      rmdirSync(dir);
    } catch {
      // Ignore non-empty or already removed directories.
    }
  }
}

export function readCurrentStatus(skillDir = paths.SKILL) {
  const layout = detectProgramRoot(skillDir);
  let version = '0.0.0';
  let runtimeDepsSha256 = null;
  const pkgPath = join(layout.root, 'package.json');
  if (isFile(pkgPath)) {
    try {
      const pkgObj = readJsonStrict(pkgPath);
      version = pkgObj.version || version;
      runtimeDepsSha256 = computePkgDepsDigest(pkgObj.dependencies);
    } catch { /* ignore */ }
  }
  let packageLockSha256 = null;
  let depsLockSha256 = null;
  const offlineManifestPath = join(layout.skillDir, 'offline-manifest.json');
  const lockPath = join(layout.root, 'pnpm-lock.yaml');
  if (isFile(offlineManifestPath)) {
    try {
      const offlineObj = readJsonStrict(offlineManifestPath);
      packageLockSha256 = offlineObj.package_lock_sha256 || null;
      depsLockSha256 = offlineObj.deps_lock_sha256 || null;
    } catch { /* ignore */ }
  }
  if (isFile(lockPath)) {
    const lockRaw = readFileSync(lockPath);
    if (!packageLockSha256) packageLockSha256 = sha256Bytes(lockRaw);
    if (!depsLockSha256) {
      try {
        depsLockSha256 = computeDepsLockDigest(lockRaw);
      } catch { /* ignore */ }
    }
  }
  return {
    install_kind: layout.kind,
    install_root: layout.root,
    current_version: version,
    package_lock_sha256: packageLockSha256,
    deps_lock_sha256: depsLockSha256,
    runtime_deps_sha256: runtimeDepsSha256,
  };
}

export function applyPatchZip(zipFilePath: string, { skillDir = paths.SKILL }: { skillDir?: string } = {}) {
  const layout = detectProgramRoot(skillDir);
  const current = readCurrentStatus(skillDir);

  let archive: ReturnType<typeof openZip>;
  try {
    archive = openZip(zipFilePath, { maxEntryBytes: MAX_PATCH_ENTRY_BYTES });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`增量包不是合法的 ZIP 文件：${msg}`);
  }

  let patchManifest: Record<string, unknown>;
  const staged = new Map<string, { bytes: Buffer; sha256: string; diskTarget: string }>();
  let totalStagedBytes = 0;
  try {
    const names = archive.namelist();
    if (!names.includes('patch-manifest.json')) {
      throw new Error('该 ZIP 缺少 patch-manifest.json（请上传 autoSkill-Incremental-v*.zip 增量更新包，而非完整离线包或用例同步包）');
    }
    try {
      patchManifest = JSON.parse(archive.read('patch-manifest.json').toString('utf8'));
    } catch {
      throw new Error('增量包内的 patch-manifest.json 损坏或格式无效');
    }
    if (!isRecord(patchManifest) || patchManifest.format !== 1 || patchManifest.kind !== 'autoskill-incremental' || !isRecord(patchManifest.files)) {
      throw new Error('增量包清单格式不受支持（需要 format=1 且 kind=autoskill-incremental）');
    }
    if (typeof patchManifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(patchManifest.version)) {
      throw new Error('增量包版本号无效');
    }
    if (patchManifest.raw_package_lock_sha256 !== undefined && patchManifest.raw_package_lock_sha256 !== null && typeof patchManifest.raw_package_lock_sha256 !== 'string') {
      throw new Error('增量包 raw_package_lock_sha256 必须是字符串');
    }
    if (patchManifest.deps_lock_sha256 !== undefined && patchManifest.deps_lock_sha256 !== null && typeof patchManifest.deps_lock_sha256 !== 'string') {
      throw new Error('增量包 deps_lock_sha256 必须是字符串');
    }
    if (
      current.package_lock_sha256
      && patchManifest.package_lock_sha256
      && current.package_lock_sha256 !== patchManifest.package_lock_sha256
    ) {
      throw new Error('该增量包更新了底层原生依赖（pnpm-lock 不匹配），请下载对应平台的完整离线安装包进行升级');
    }
    if (patchManifest.deps_lock_sha256) {
      if (current.deps_lock_sha256) {
        if (current.deps_lock_sha256 !== patchManifest.deps_lock_sha256) {
          throw new Error('该增量包更新了底层原生依赖（deps-lock 不匹配），请下载对应平台的完整离线安装包进行升级');
        }
      } else if (patchManifest.deps_lock_sha256 !== V333_BASELINE_DEPS_LOCK_SHA256) {
        throw new Error('当前旧版安装缺少依赖树指纹且增量包已更新底层原生依赖，请下载对应平台的完整离线安装包进行升级');
      }
    }
    if (
      current.runtime_deps_sha256
      && patchManifest.runtime_deps_sha256
      && current.runtime_deps_sha256 !== patchManifest.runtime_deps_sha256
    ) {
      throw new Error('该增量包更新了运行依赖声明（dependencies 不匹配），请下载对应平台的完整离线安装包进行升级');
    }

    const expectedEntries = Object.entries(patchManifest.files);
    if (!expectedEntries.length) {
      throw new Error('增量包内没有可更新的程序文件');
    }
    for (const entry of archive.entries()) {
      if (entry.isDir || entry.filename === 'patch-manifest.json') continue;
      if (!Object.hasOwn(patchManifest.files, entry.filename)) {
        throw new Error(`增量包包含未在清单声明的文件：${entry.filename}`);
      }
    }

    for (const [memberName, expectedHash] of expectedEntries) {
      if (!isAllowedPatchMember(memberName)) {
        throw new Error(`增量包包含受保护或越权路径，已拒绝覆盖：${memberName}`);
      }
      const bytes = archive.read(memberName);
      const actualHash = sha256Bytes(bytes);
      if (actualHash !== expectedHash) {
        throw new Error(`增量包文件 SHA-256 校验失败：${memberName}`);
      }
      const realRoot = canonicalPath(layout.root);
      const diskTarget = mapMemberToDisk(layout, memberName);
      if (!isInside(realRoot, diskTarget)) {
        throw new Error(`增量包目标路径越界：${memberName}`);
      }
      totalStagedBytes += bytes.length;
      if (totalStagedBytes > MAX_PATCH_TOTAL_BYTES) {
        throw new Error(`增量包解压总大小超过上限（${MAX_PATCH_TOTAL_BYTES} 字节）`);
      }
      staged.set(memberName, { bytes, sha256: actualHash, diskTarget });
    }

    if (patchManifest.deleted_files !== undefined) {
      if (!Array.isArray(patchManifest.deleted_files)) {
        throw new Error('增量包 deleted_files 必须是数组');
      }
      const realRoot = canonicalPath(layout.root);
      for (const removed of patchManifest.deleted_files) {
        if (!isAllowedPatchMember(removed)) {
          throw new Error(`增量包 deleted_files 包含受保护或越权路径，已拒绝删除：${String(removed)}`);
        }
        if (Object.hasOwn(patchManifest.files, removed)) {
          throw new Error(`增量包 deleted_files 与 files 存在重叠路径：${removed}`);
        }
        const diskTarget = mapMemberToDisk(layout, removed);
        if (!isInside(realRoot, diskTarget)) {
          throw new Error(`增量包删除目标路径越界：${removed}`);
        }
      }
    }
  } finally {
    archive.close();
  }

  const deletedFiles: string[] = Array.isArray(patchManifest.deleted_files)
    ? (patchManifest.deleted_files as string[])
    : [];
  const realRoot = canonicalPath(layout.root);
  const rollback: RollbackEntry[] = [];
  const createdDirs: string[] = [];
  let updatedCount = 0;

  try {
    for (const [, item] of staged.entries()) {
      const prevBytes = isFile(item.diskTarget) ? readFileSync(item.diskTarget) : null;
      const prevHash = prevBytes ? sha256Bytes(prevBytes) : null;
      if (prevBytes !== null) {
        rollback.push({ kind: 'restore', path: item.diskTarget, bytes: prevBytes });
      } else {
        recordCreatedDirs(item.diskTarget, realRoot, createdDirs);
        rollback.push({ kind: 'remove', path: item.diskTarget });
      }
      writeAtomic(item.diskTarget, item.bytes);
      if (prevHash !== item.sha256) updatedCount += 1;
    }

    for (const removed of deletedFiles) {
      const diskTarget = mapMemberToDisk(layout, removed);
      if (isInside(realRoot, diskTarget) && isFile(diskTarget)) {
        rollback.push({ kind: 'restore', path: diskTarget, bytes: readFileSync(diskTarget) });
        rmSync(diskTarget, { force: true });
      }
    }

    // Synchronize offline-manifest.json & package-manifest.json in bundle installs so integrity checks remain valid
    if (layout.kind === 'bundle') {
      const offlineManifestPath = join(layout.skillDir, 'offline-manifest.json');
      let offlineRaw: Buffer | null = null;
      if (isFile(offlineManifestPath)) {
        const offlinePrevBytes = readFileSync(offlineManifestPath);
        let offlineObj: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(offlinePrevBytes.toString('utf8'));
          if (isRecord(parsed)) offlineObj = parsed;
        } catch {
          offlineObj = null;
        }
        if (offlineObj) {
          offlineObj.autoskill = patchManifest.version;
          if (typeof patchManifest.raw_package_lock_sha256 === 'string' && patchManifest.raw_package_lock_sha256) {
            offlineObj.package_lock_sha256 = patchManifest.raw_package_lock_sha256;
          }
          if (typeof patchManifest.deps_lock_sha256 === 'string' && patchManifest.deps_lock_sha256) {
            offlineObj.deps_lock_sha256 = patchManifest.deps_lock_sha256;
          }
          offlineRaw = Buffer.from(`${JSON.stringify(offlineObj, null, 2)}\n`, 'utf8');
          rollback.push({ kind: 'restore', path: offlineManifestPath, bytes: offlinePrevBytes });
          writeAtomic(offlineManifestPath, offlineRaw);
        }
      }

      const pkgManifestPath = join(layout.root, 'package-manifest.json');
      if (isFile(pkgManifestPath)) {
        const pkgPrevBytes = readFileSync(pkgManifestPath);
        let pkgManifest: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(pkgPrevBytes.toString('utf8'));
          if (isRecord(parsed)) pkgManifest = parsed;
        } catch {
          pkgManifest = null;
        }
        if (pkgManifest) {
          pkgManifest.version = patchManifest.version;
          const filesMap: Record<string, unknown> = isRecord(pkgManifest.files) ? pkgManifest.files : {};
          pkgManifest.files = filesMap;
          for (const [memberName, item] of staged.entries()) {
            filesMap[memberName] = item.sha256;
          }
          if (offlineRaw) {
            filesMap['autoskill/offline-manifest.json'] = sha256Bytes(offlineRaw);
          }
          for (const removed of deletedFiles) {
            Reflect.deleteProperty(filesMap, removed);
          }
          rollback.push({ kind: 'restore', path: pkgManifestPath, bytes: pkgPrevBytes });
          writeAtomic(pkgManifestPath, Buffer.from(`${JSON.stringify(pkgManifest, null, 2)}\n`, 'utf8'));
        }
      }
    }
  } catch (error) {
    rollbackEntries(rollback, createdDirs);
    throw error;
  }

  return {
    status: 'applied',
    previous_version: current.current_version,
    version: patchManifest.version,
    install_kind: layout.kind,
    total_files: staged.size,
    updated_files: updatedCount,
    reload_required: true,
    hint: '增量更新已写入本地程序目录。若在 DeepSeek (DSH) 中使用，请在插件管理中重新启用一次插件（或重启客户端）以加载新版本后台。',
  };
}
