// Publish all three platform archives together, after checking every temporary upload.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mts';
import { buildIncrementalZip, INCREMENTAL_FILENAME } from './build-incremental-bundle.mts';
import { walkFiles } from './lib/fs-utils.mts';
import { sha256Bytes } from './lib/hash.mts';
import * as legacy from './publish-windows-release.mts';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS: Record<string, [string, string]> = {
  'autoSkill-Windows-x64-Offline.zip': ['windows-x64', 'node/node.exe'],
  'autoSkill-Linux-x64-Offline.zip': ['linux-x64', 'node/bin/node'],
  'autoSkill-Linux-arm64-Offline.zip': ['linux-arm64', 'node/bin/node'],
};

interface ZipEntryMeta {
  filename: string;
  isDir: boolean;
}

interface ZipHandle {
  read: (name: string) => Buffer;
  entries: () => ZipEntryMeta[];
  namelist: () => string[];
  close: () => void;
}

interface ManifestInfo {
  autoskill?: string;
  target?: string;
  node?: string;
  package_lock_sha256?: string;
  runtime_files?: number;
  packages?: Array<{ name: string }>;
  [key: string]: unknown;
}

interface ArchiveVerification {
  mode: string;
  functional_tests_run: boolean;
  zip_crc_ok: boolean;
  ui_source_verified?: boolean;
  runtime_files_verified?: number;
  uploaded_digest_verified?: boolean;
}

interface PackageDescriptor extends ManifestInfo {
  target: string;
  file: string;
  bytes: number;
  sha256: string;
  ui_files: Record<string, string>;
  verification: ArchiveVerification;
  asset_id?: string | number;
  download_url?: string;
}

interface SmokeReceipt {
  target?: string;
  runtime_files_verified?: number;
  node?: string;
  browser_launch?: unknown;
  captcha?: string;
  load?: { requests?: number };
  center?: unknown;
  playwright?: { run_id?: unknown };
  knowledge?: { sha256?: unknown };
  release?: {
    archive_sha256?: string;
    zip_bytes?: number;
    tag?: string;
    package_lock_sha256?: string;
    zip_crc_ok?: boolean;
  };
}

interface ReleaseAssetRecord {
  id: string | number;
  name: string;
  size?: number;
  digest?: string;
  browser_download_url?: string;
  [key: string]: unknown;
}

interface ReleaseRecord {
  id: string | number;
  tag_name?: string;
  upload_url: string;
  html_url?: string;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
  [key: string]: unknown;
}

interface UploadLocalMeta {
  file: string;
  bytes: number;
  sha256: string;
  [key: string]: unknown;
}

type ApiRequestFn = (
  method: string,
  path: string,
  body?: unknown,
  opts?: { binary?: string | Blob | Buffer | null },
) => Promise<unknown>;

export function verifyUiSource(verified: Record<string, string>): Record<string, string> {
  const source = join(ROOT, 'skills/autoskill/app/ui');
  const files: Record<string, string> = {};
  for (const file of walkFiles(source)) {
    const rel = `autoskill/app/ui/${relative(source, file).replaceAll('\\', '/')}`;
    files[rel] = file;
  }
  const actual = Object.keys(verified).filter((name) => name.startsWith('autoskill/app/ui/')).sort();
  const expected = Object.keys(files).sort();
  if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
    throw new Error('UI file inventory differs from the release source');
  }
  const digests: Record<string, string> = {};
  for (const [name, file] of Object.entries(files)) {
    const digest = sha256Bytes(readFileSync(file));
    if (verified[name] !== digest) {
      throw new Error(`UI source digest mismatch: ${name}`);
    }
    digests[name] = digest;
  }
  return digests;
}

export function verifyInventory(
  bundle: ZipHandle,
  version: string,
  metadata: Record<string, Buffer>,
): Record<string, string> {
  const manifest = JSON.parse(bundle.read('package-manifest.json').toString('utf8')) as {
    format?: number;
    version?: string;
    files?: unknown;
  };
  const entries = bundle.entries();
  const files = new Set(entries.filter((item) => !item.isDir).map((item) => item.filename));
  const expectedRaw = manifest.files || {};
  if (manifest.format !== 1 || manifest.version !== version || typeof expectedRaw !== 'object' || Array.isArray(expectedRaw)) {
    throw new Error('Invalid program package manifest');
  }
  const expected = expectedRaw as Record<string, string>;
  files.delete('package-manifest.json');
  const expectedKeys = new Set(Object.keys(expected));
  if (files.size !== expectedKeys.size || [...files].some((name) => !expectedKeys.has(name))) {
    throw new Error('Incomplete program package inventory');
  }
  for (const member of entries) {
    const name = member.filename;
    if (name === 'package-manifest.json') continue;
    const content = Object.hasOwn(metadata, name) ? metadata[name] : bundle.read(name);
    if (member.isDir || !content) continue;
    const actual = sha256Bytes(content);
    if (actual !== expected[name]) {
      throw new Error(`Program package digest mismatch: ${name}`);
    }
  }
  return expected;
}

export function excludedMember(name: string): boolean {
  const parts = name.split('/');
  const retired = new Set([
    'autoskill-upgrade.py',
    'autoskill/app/autoskill/upgrade.py',
    'autoskill/app/autoskill/server/upgrades.py',
  ]);
  const pages = parts[0] === 'preview'
    || (parts[0] === 'autoskill' && parts[1] === 'preview')
    || (parts[0] === 'scripts' && parts[1] === 'fixtures');
  return parts.includes('workspace')
    || parts.includes('.local')
    || name.startsWith('/')
    || parts.includes('..')
    || pages
    || name === 'scripts/build-pages-preview.py'
    || name === 'scripts/build-pages-preview.mts'
    || retired.has(name)
    || parts[0] === 'data'
    || (parts[0] === 'autoskill' && parts[1] === 'data');
}

export function describeArchive(archive: string, version: string): PackageDescriptor {
  const filename = archive.split(/[\\/]/).pop() ?? '';
  const targetEntry = TARGETS[filename];
  if (!targetEntry) {
    throw new Error(`Unknown release archive: ${filename}`);
  }
  const [target, interpreter] = targetEntry;
  const prefix = `autoskill/vendor/${target}/`;
  const required = [
    'package.json',
    'package-manifest.json',
    'cordis.patch.yml',
    'plugin/index.mts',
    'autoskill/SKILL.md',
    'autoskill/offline-manifest.json',
    prefix + interpreter,
    prefix + 'runtime-manifest.json',
    target.startsWith('windows') ? 'autoskill/autoskill.cmd' : 'setup-linux.sh',
  ];
  let bundle: ZipHandle;
  try {
    bundle = openZip(archive, { maxEntryBytes: 1024 * 1024 * 1024 }) as unknown as ZipHandle;
  } catch (error: unknown) {
    throw new Error(`ZIP CRC failure: ${filename}`, { cause: error });
  }
  let manifest: ManifestInfo;
  let uiFiles: Record<string, string>;
  try {
    const names = bundle.namelist();
    const nameSet = new Set(names);
    if (names.length !== nameSet.size || required.some((r) => !nameSet.has(r)) || names.some(excludedMember)) {
      throw new Error(`Incorrect package layout or excluded files included: ${filename}`);
    }
    let metadata: Record<string, Buffer>;
    let verified: Record<string, string>;
    try {
      metadata = {
        'package.json': bundle.read('package.json'),
        'autoskill/offline-manifest.json': bundle.read('autoskill/offline-manifest.json'),
      };
      verified = verifyInventory(bundle, version, metadata);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/CRC|zip/i.test(msg)) {
        throw new Error(`ZIP CRC failure: ${filename}`, { cause: error });
      }
      throw error;
    }
    const manifestBuf = metadata['autoskill/offline-manifest.json'];
    const pkgBuf = metadata['package.json'];
    if (!manifestBuf || !pkgBuf) throw new Error(`Missing manifest metadata: ${filename}`);
    manifest = JSON.parse(manifestBuf.toString('utf8')) as ManifestInfo;
    const pkgMeta = JSON.parse(pkgBuf.toString('utf8')) as { version?: string };
    if (manifest.autoskill !== version || pkgMeta.version !== version) {
      throw new Error(`Archive version mismatch: ${filename}`);
    }
    if (target.startsWith('linux') && manifest.target !== target) {
      throw new Error(`Archive architecture mismatch: ${filename}`);
    }
    uiFiles = verifyUiSource(verified);
  } finally {
    bundle.close();
  }
  const rawArchive = readFileSync(archive);
  return {
    ...manifest,
    target,
    file: filename,
    bytes: statSync(archive).size,
    sha256: sha256Bytes(rawArchive),
    ui_files: uiFiles,
    verification: {
      mode: 'archive-only',
      functional_tests_run: false,
      zip_crc_ok: true,
      ui_source_verified: true,
    },
  };
}

export function checkedSmoke(proof: string, pkg: PackageDescriptor, version: string): SmokeReceipt {
  const receipt = JSON.parse(readFileSync(join(proof, `${pkg.target}-smoke.json`), 'utf8')) as SmokeReceipt;
  const archive = receipt.release;
  if (
    receipt.target !== pkg.target
    || archive?.archive_sha256 !== pkg.sha256
    || archive?.zip_bytes !== pkg.bytes
    || archive?.tag !== `v${version}`
    || archive?.package_lock_sha256 !== pkg.package_lock_sha256
  ) {
    throw new Error(`Native smoke receipt refers to a different ZIP: ${pkg.file}`);
  }
  if (
    archive?.zip_crc_ok !== true
    || receipt.runtime_files_verified !== pkg.runtime_files
    || receipt.node !== pkg.node
    || JSON.stringify(receipt.browser_launch) !== JSON.stringify({ playwright: 'ok' })
    || receipt.captcha !== '1234'
    || receipt.load?.requests !== 2
    || JSON.stringify(receipt.center) !== JSON.stringify({ role: 'center', version })
    || !receipt.playwright?.run_id
    || !receipt.knowledge?.sha256
  ) {
    throw new Error(`Incomplete native package verification: ${pkg.target}`);
  }
  return receipt;
}

export async function publish(
  files: Array<[string, UploadLocalMeta]>,
  notes: string,
  tag: string,
  commit: string,
  { request = legacy.api }: { request?: ApiRequestFn } = {},
): Promise<[ReleaseRecord, ReleaseAssetRecord[]]> {
  const releases = (await request('GET', '/releases?per_page=100')) as ReleaseRecord[];
  let release = releases.find((r) => r.tag_name === tag) || null;
  if (!release) {
    const tagRef = encodeURIComponent(`refs/tags/${tag}`);
    const commitObj = (await request('GET', `/commits/${tagRef}`)) as { sha?: string };
    if (commitObj.sha !== commit) {
      throw new Error('Release tag differs from the packaged source commit');
    }
    release = (await request('POST', '/releases', {
      tag_name: tag,
      name: `autoSkill ${tag}`,
      body: notes,
      draft: true,
    })) as ReleaseRecord;
  }
  const activeRelease = release;
  const old = (await request('GET', `/releases/${activeRelease.id}/assets`)) as ReleaseAssetRecord[];
  const uploaded: Array<[ReleaseAssetRecord, UploadLocalMeta]> = [];
  const uploadBase = activeRelease.upload_url.split('{')[0] ?? '';
  // Bound simultaneous large request bodies. Never replace a final asset before every digest matches.
  const entries = Array.from(files);
  const pending = entries.entries();
  async function upload(): Promise<void> {
    for (const [index, [path, local]] of pending) {
      const fileName = path.split(/[\\/]/).pop() ?? '';
      const temporary = `${fileName}.${process.env.GITHUB_RUN_ID || 'new'}.upload`;
      for (const asset of old) {
        if (asset.name === temporary) await request('DELETE', `/releases/assets/${asset.id}`);
      }
      const item = (await request('POST', `${uploadBase}?name=${encodeURIComponent(temporary)}`, null, { binary: path })) as ReleaseAssetRecord;
      item.name = temporary;
      const checked = (await request('GET', `/releases/assets/${item.id}`)) as ReleaseAssetRecord;
      if (checked.size !== local.bytes || checked.digest !== `sha256:${local.sha256}`) {
        throw new Error(`Uploaded size/digest mismatch; prior final assets retained: ${fileName}`);
      }
      uploaded[index] = [item, local];
    }
  }
  await Promise.all([upload(), upload(), upload()]);
  const [published, finals] = await legacy.replaceAssets(
    activeRelease,
    old,
    uploaded,
    { name: `autoSkill ${tag}`, body: notes, draft: false, prerelease: false, make_latest: 'true' },
    { request },
  );
  return [published as ReleaseRecord, finals as ReleaseAssetRecord[]];
}

function parseArgs(argv: string[]): { build: string; proof: string; result: string } {
  const opts: { build: string | null; proof: string | null; result: string | null } = { build: null, proof: null, result: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--build') opts.build = resolve(argv[++i] ?? '');
    else if (arg === '--proof') opts.proof = resolve(argv[++i] ?? '');
    else if (arg === '--result') opts.result = resolve(argv[++i] ?? '');
    else {
      throw new Error(`未知参数：${String(arg)}`);
    }
  }
  if (!opts.build || !opts.proof || !opts.result) {
    throw new Error('必须指定 --build, --proof 和 --result');
  }
  return { build: opts.build, proof: opts.proof, result: opts.result };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  { request = legacy.api }: { request?: ApiRequestFn } = {},
): Promise<void> {
  const args = parseArgs(argv);
  const tag = process.env.RELEASE_TAG ?? '';
  const commit = process.env.RELEASE_COMMIT ?? '';
  const version = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
  if (tag !== `v${version}`) {
    throw new Error('Release tag must match package.json version');
  }
  const targetKeys = Object.keys(TARGETS);
  const archives = walkFiles(args.build).filter((p) => p.endsWith('.zip') && p.split(/[\\/]/).pop() !== INCREMENTAL_FILENAME);
  const archiveNames = new Set(archives.map((p) => p.split(/[\\/]/).pop() ?? ''));
  if (archives.length !== targetKeys.length || targetKeys.some((k) => !archiveNames.has(k))) {
    throw new Error('Exactly one Windows x64, Linux x64 and Linux ARM64 archive is required');
  }
  archives.sort((a, b) => targetKeys.indexOf(a.split(/[\\/]/).pop() ?? '') - targetKeys.indexOf(b.split(/[\\/]/).pop() ?? ''));
  const packages = archives.map((p) => describeArchive(p, version));
  mkdirSync(args.proof, { recursive: true });
  const lockDigest = sha256Bytes(readFileSync(join(ROOT, 'pnpm-lock.yaml')));
  for (const pkg of packages) {
    if (pkg.package_lock_sha256 !== lockDigest || (pkg.packages || []).some((p) => p.name.toLowerCase().includes('telemetry'))) {
      throw new Error(`Unexpected package inventory: ${pkg.file}`);
    }
  }
  const receipts = packages.map((pkg) => checkedSmoke(args.proof, pkg, version));
  for (const [i, pkg] of packages.entries()) {
    const receipt = receipts[i];
    Object.assign(pkg.verification, {
      mode: 'native-offline-smoke',
      functional_tests_run: true,
      runtime_files_verified: receipt?.runtime_files_verified,
    });
  }
  const incrementalPath = join(args.build, INCREMENTAL_FILENAME);
  const incrementalData = buildIncrementalZip(incrementalPath) as UploadLocalMeta;
  const proofFile = join(args.proof, 'offline-verification.json');
  const proofBuf = Buffer.from(JSON.stringify(receipts, null, 2) + '\n', 'utf8');
  writeFileSync(proofFile, proofBuf);
  const proofData: UploadLocalMeta = { file: 'offline-verification.json', bytes: proofBuf.length, sha256: sha256Bytes(proofBuf) };
  const checksumFile = join(args.proof, 'SHA256SUMS.txt');
  const checksumEntries: UploadLocalMeta[] = [...packages, incrementalData];
  const checksumBuf = Buffer.from(checksumEntries.map((p) => `${p.sha256}  ${p.file}\n`).join(''), 'ascii');
  writeFileSync(checksumFile, checksumBuf);
  const checksumData: UploadLocalMeta = { file: 'SHA256SUMS.txt', bytes: checksumBuf.length, sha256: sha256Bytes(checksumBuf) };
  const files: Array<[string, UploadLocalMeta]> = [
    ...archives.map((a, i): [string, UploadLocalMeta] => [a, packages[i] as UploadLocalMeta]),
    [incrementalPath, incrementalData],
    [proofFile, proofData],
    [checksumFile, checksumData],
  ];
  writeFileSync(join(args.proof, 'archive-check.json'), JSON.stringify(packages, null, 2) + '\n', 'utf8');
  const notesFile = join(ROOT, 'docs', 'releases', `${tag}.md`);
  const highlights = existsSync(notesFile) ? readFileSync(notesFile, 'utf8').trim() + '\n\n' : '';
  const notes = [
    `## autoSkill ${tag}`,
    '',
    '提供 3 个按操作系统和 CPU 划分的安装包，另附校验清单和三平台验收记录。',
    '',
    '| 安装包 | 用途 |',
    '| --- | --- |',
    '| autoSkill-Windows-x64-Offline.zip | Windows 10/11 Intel/AMD x64 |',
    '| autoSkill-Linux-x64-Offline.zip | Linux x86_64 |',
    '| autoSkill-Linux-arm64-Offline.zip | Linux ARM64 / 统信 UOS ARM64（鲲鹏、飞腾等） |',
    '| autoSkill-Incremental.zip | 跨平台轻量增量升级包（约 1~2MB，在仪表盘「数据与同步 → 增量包升级」直接上传更新，免重下 245MB 离线包） |',
    '',
    '各包均包含原生 Node.js 24、Chrome for Testing、Playwright、ONNX 验证码和原生压测运行时。解压根目录可作为 DSH 的本地插件目录。Linux / UOS 先运行 `sh setup-linux.sh`，详见包内 docs/Linux-DSH.md。',
    '',
    'Linux / UOS 需要 glibc >= 2.28 和浏览器依赖的系统共享库。旧版 UOS 可通过 setup-linux.sh 指定系统 Chromium。本次 ARM64 验收使用 Ubuntu 24.04 原生运行器，统信 UOS 真机待验收。DSH 宿主需 Node >= 24.9。',
    '',
    highlights + '## 数据与更新',
    '',
    '程序与数据目录分离：升级只替换程序并重新加载 DSH 插件，继续使用原外置数据目录；本发布包不包含用户数据或模型密钥。知识、用例、报告及版本来源按项目归档，旧证据保留原字节。项目分享包携带项目报告附件，完整运行历史、截图、凭据和登录态使用 `autoskill data export` 备份。首次从旧 workspace 迁入时使用内置数据管理或 `data import` 复制到空目录，不覆盖或合并已有目录。',
    '',
    '## 发布校验',
    '',
    '三个包均检查 ZIP CRC、逐文件 SHA-256 和界面源码。解包后实测 Playwright 回放、报告恢复、ONNX 验证码、压测和执行中心启动。可用附件 `SHA256SUMS.txt` 核对下载内容。',
    '',
    `源码提交：\`${commit}\``,
    '',
    '| 附件 | 字节 | SHA-256 |',
    '| --- | ---: | --- |',
    ...checksumEntries.map((p) => `| ${p.file} | ${p.bytes.toLocaleString('en-US')} | \`${p.sha256}\` |`),
  ].join('\n') + '\n';

  const [release, finals] = await publish(files, notes, tag, commit, { request });
  for (const [i, pkg] of packages.entries()) {
    const uploaded = finals[i];
    if (!uploaded) continue;
    pkg.asset_id = uploaded.id;
    pkg.download_url = uploaded.browser_download_url;
    pkg.verification.uploaded_digest_verified = true;
  }
  const verification = {
    mode: 'native-offline-smoke',
    functional_tests_run: true,
    zip_crc_ok: true,
    uploaded_digest_verified: true,
  };
  const incAsset = finals.at(-3);
  const proofAsset = finals.at(-2);
  const sumAsset = finals.at(-1);
  const result = {
    ...packages[0],
    packages,
    package_count: packages.length,
    tag,
    built_from_commit: commit,
    release_id: release.id,
    release_url: release.html_url,
    verification,
    incremental_asset: { ...incrementalData, asset_id: incAsset?.id, download_url: incAsset?.browser_download_url },
    checksum_asset: { ...checksumData, asset_id: sumAsset?.id, download_url: sumAsset?.browser_download_url },
    verification_asset: { ...proofData, asset_id: proofAsset?.id, download_url: proofAsset?.browser_download_url },
    real_dsh_agent_sandbox_verified: false,
    uos_hardware_verified: false,
  };
  writeFileSync(join(args.proof, 'upload-check.json'), JSON.stringify(finals, null, 2) + '\n', 'utf8');
  mkdirSync(args.result, { recursive: true });
  writeFileSync(join(args.result, 'offline-package.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  process.stdout.write(JSON.stringify({ release: release.html_url, packages: packages.length }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
