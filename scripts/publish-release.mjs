// Publish all three platform archives together, after checking every temporary upload.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';
import { buildIncrementalZip, INCREMENTAL_FILENAME } from './build-incremental-bundle.mjs';
import * as legacy from './publish-windows-release.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = {
  'autoSkill-Windows-x64-Offline.zip': ['windows-x64', 'node/node.exe'],
  'autoSkill-Linux-x64-Offline.zip': ['linux-x64', 'node/bin/node'],
  'autoSkill-Linux-arm64-Offline.zip': ['linux-arm64', 'node/bin/node'],
};

function sha256Bytes(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function walkFiles(dir) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkFiles(full));
    else if (entry.isFile()) results.push(full);
  }
  return results;
}

export function verifyUiSource(verified) {
  const source = join(ROOT, 'skills/autoskill/app/ui');
  const files = {};
  for (const file of walkFiles(source)) {
    const rel = `autoskill/app/ui/${relative(source, file).replaceAll('\\', '/')}`;
    files[rel] = file;
  }
  const actual = Object.keys(verified).filter((name) => name.startsWith('autoskill/app/ui/')).sort();
  const expected = Object.keys(files).sort();
  if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) {
    throw new Error('UI file inventory differs from the release source');
  }
  const digests = {};
  for (const [name, file] of Object.entries(files)) {
    const digest = sha256Bytes(readFileSync(file));
    if (verified[name] !== digest) {
      throw new Error(`UI source digest mismatch: ${name}`);
    }
    digests[name] = digest;
  }
  return digests;
}

export function verifyInventory(bundle, version, metadata) {
  const manifest = JSON.parse(bundle.read('package-manifest.json').toString('utf8'));
  const entries = bundle.entries();
  const files = new Set(entries.filter((item) => !item.isDir).map((item) => item.filename));
  const expected = manifest.files || {};
  if (manifest.format !== 1 || manifest.version !== version || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new Error('Invalid program package manifest');
  }
  files.delete('package-manifest.json');
  const expectedKeys = new Set(Object.keys(expected));
  if (files.size !== expectedKeys.size || [...files].some((name) => !expectedKeys.has(name))) {
    throw new Error('Incomplete program package inventory');
  }
  for (const member of entries) {
    const name = member.filename;
    if (name === 'package-manifest.json') continue;
    const content = Object.hasOwn(metadata, name) ? metadata[name] : bundle.read(name);
    if (member.isDir) continue;
    const actual = sha256Bytes(content);
    if (actual !== expected[name]) {
      throw new Error(`Program package digest mismatch: ${name}`);
    }
  }
  return expected;
}

export function excludedMember(name) {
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
    || name === 'scripts/build-pages-preview.mjs'
    || retired.has(name)
    || parts[0] === 'data'
    || (parts[0] === 'autoskill' && parts[1] === 'data');
}

export function describeArchive(archive, version) {
  const filename = archive.split(/[\\/]/).pop();
  const [target, interpreter] = TARGETS[filename];
  const prefix = `autoskill/vendor/${target}/`;
  const required = [
    'package.json',
    'package-manifest.json',
    'cordis.patch.yml',
    'plugin/index.mjs',
    'autoskill/SKILL.md',
    'autoskill/offline-manifest.json',
    prefix + interpreter,
    prefix + 'runtime-manifest.json',
    target.startsWith('windows') ? 'autoskill/autoskill.cmd' : 'setup-linux.sh',
  ];
  let bundle;
  try {
    bundle = openZip(archive);
  } catch (error) {
    throw new Error(`ZIP CRC failure: ${filename}`, { cause: error });
  }
  let manifest;
  let uiFiles;
  try {
    const names = bundle.namelist();
    const nameSet = new Set(names);
    if (names.length !== nameSet.size || required.some((r) => !nameSet.has(r)) || names.some(excludedMember)) {
      throw new Error(`Incorrect package layout or excluded files included: ${filename}`);
    }
    let metadata;
    let verified;
    try {
      metadata = {
        'package.json': bundle.read('package.json'),
        'autoskill/offline-manifest.json': bundle.read('autoskill/offline-manifest.json'),
      };
      verified = verifyInventory(bundle, version, metadata);
    } catch (error) {
      if (/CRC|zip/i.test(error.message)) {
        throw new Error(`ZIP CRC failure: ${filename}`, { cause: error });
      }
      throw error;
    }
    manifest = JSON.parse(metadata['autoskill/offline-manifest.json'].toString('utf8'));
    const pkgMeta = JSON.parse(metadata['package.json'].toString('utf8'));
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

export function checkedSmoke(proof, pkg, version) {
  const receipt = JSON.parse(readFileSync(join(proof, `${pkg.target}-smoke.json`), 'utf8'));
  const archive = receipt.release;
  if (
    receipt.target !== pkg.target
    || archive.archive_sha256 !== pkg.sha256
    || archive.zip_bytes !== pkg.bytes
    || archive.tag !== `v${version}`
    || archive.package_lock_sha256 !== pkg.package_lock_sha256
  ) {
    throw new Error(`Native smoke receipt refers to a different ZIP: ${pkg.file}`);
  }
  if (
    archive.zip_crc_ok !== true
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

export async function publish(files, notes, tag, commit, { request = legacy.api } = {}) {
  const releases = await request('GET', '/releases?per_page=100');
  let release = releases.find((r) => r.tag_name === tag) || null;
  if (!release) {
    const tagRef = encodeURIComponent(`refs/tags/${tag}`);
    const commitObj = await request('GET', `/commits/${tagRef}`);
    if (commitObj.sha !== commit) {
      throw new Error('Release tag differs from the packaged source commit');
    }
    release = await request('POST', '/releases', {
      tag_name: tag,
      name: `autoSkill ${tag}`,
      body: notes,
      draft: true,
    });
  }
  const old = await request('GET', `/releases/${release.id}/assets`);
  const uploaded = [];
  const uploadBase = release.upload_url.split('{')[0];
  // Bound simultaneous large request bodies. Never replace a final asset before every digest matches.
  const entries = Array.from(files);
  const pending = entries.entries();
  async function upload() {
    for (const [index, [path, local]] of pending) {
      const fileName = path.split(/[\\/]/).pop();
      const temporary = `${fileName}.${process.env.GITHUB_RUN_ID || 'new'}.upload`;
      for (const asset of old) {
        if (asset.name === temporary) await request('DELETE', `/releases/assets/${asset.id}`);
      }
      const item = await request('POST', `${uploadBase}?name=${encodeURIComponent(temporary)}`, null, { binary: path });
      item.name = temporary;
      const checked = await request('GET', `/releases/assets/${item.id}`);
      if (checked.size !== local.bytes || checked.digest !== `sha256:${local.sha256}`) {
        throw new Error(`Uploaded size/digest mismatch; prior final assets retained: ${fileName}`);
      }
      uploaded[index] = [item, local];
    }
  }
  await Promise.all([upload(), upload(), upload()]);
  return legacy.replaceAssets(
    release,
    old,
    uploaded,
    { name: `autoSkill ${tag}`, body: notes, draft: false, prerelease: false, make_latest: 'true' },
    { request },
  );
}

function parseArgs(argv) {
  const opts = { build: null, proof: null, result: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--build') opts.build = resolve(argv[++i]);
    else if (argv[i] === '--proof') opts.proof = resolve(argv[++i]);
    else if (argv[i] === '--result') opts.result = resolve(argv[++i]);
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.build || !opts.proof || !opts.result) {
    throw new Error('必须指定 --build, --proof 和 --result');
  }
  return opts;
}

export async function main(argv = process.argv.slice(2), { request = legacy.api } = {}) {
  const args = parseArgs(argv);
  const tag = process.env.RELEASE_TAG;
  const commit = process.env.RELEASE_COMMIT;
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  if (tag !== `v${version}`) {
    throw new Error('Release tag must match package.json version');
  }
  const targetKeys = Object.keys(TARGETS);
  const archives = walkFiles(args.build).filter((p) => p.endsWith('.zip') && p.split(/[\\/]/).pop() !== INCREMENTAL_FILENAME);
  const archiveNames = new Set(archives.map((p) => p.split(/[\\/]/).pop()));
  if (archives.length !== targetKeys.length || targetKeys.some((k) => !archiveNames.has(k))) {
    throw new Error('Exactly one Windows x64, Linux x64 and Linux ARM64 archive is required');
  }
  archives.sort((a, b) => targetKeys.indexOf(a.split(/[\\/]/).pop()) - targetKeys.indexOf(b.split(/[\\/]/).pop()));
  const packages = archives.map((p) => describeArchive(p, version));
  mkdirSync(args.proof, { recursive: true });
  const lockDigest = sha256Bytes(readFileSync(join(ROOT, 'package-lock.json')));
  for (const pkg of packages) {
    if (pkg.package_lock_sha256 !== lockDigest || (pkg.packages || []).some((p) => p.name.toLowerCase().includes('telemetry'))) {
      throw new Error(`Unexpected package inventory: ${pkg.file}`);
    }
  }
  const receipts = packages.map((pkg) => checkedSmoke(args.proof, pkg, version));
  for (const [i, pkg] of packages.entries()) {
    Object.assign(pkg.verification, {
      mode: 'native-offline-smoke',
      functional_tests_run: true,
      runtime_files_verified: receipts[i].runtime_files_verified,
    });
  }
  const incrementalPath = join(args.build, INCREMENTAL_FILENAME);
  const incrementalData = buildIncrementalZip(incrementalPath);
  const proofFile = join(args.proof, 'offline-verification.json');
  const proofBuf = Buffer.from(JSON.stringify(receipts, null, 2) + '\n', 'utf8');
  writeFileSync(proofFile, proofBuf);
  const proofData = { file: 'offline-verification.json', bytes: proofBuf.length, sha256: sha256Bytes(proofBuf) };
  const checksumFile = join(args.proof, 'SHA256SUMS.txt');
  const checksumEntries = [...packages, incrementalData];
  const checksumBuf = Buffer.from(checksumEntries.map((p) => `${p.sha256}  ${p.file}\n`).join(''), 'ascii');
  writeFileSync(checksumFile, checksumBuf);
  const checksumData = { file: 'SHA256SUMS.txt', bytes: checksumBuf.length, sha256: sha256Bytes(checksumBuf) };
  const files = [
    ...archives.map((a, i) => [a, packages[i]]),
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
  const result = {
    ...packages[0],
    packages,
    package_count: packages.length,
    tag,
    built_from_commit: commit,
    release_id: release.id,
    release_url: release.html_url,
    verification,
    incremental_asset: { ...incrementalData, asset_id: finals.at(-3).id, download_url: finals.at(-3).browser_download_url },
    checksum_asset: { ...checksumData, asset_id: finals.at(-1).id, download_url: finals.at(-1).browser_download_url },
    verification_asset: { ...proofData, asset_id: finals.at(-2).id, download_url: finals.at(-2).browser_download_url },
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
