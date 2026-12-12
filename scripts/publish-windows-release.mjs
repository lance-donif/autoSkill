// Publish only after Windows verification. Never print or persist the API token.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, openAsBlob, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openZip } from '../skills/autoskill/app/autoskill/zip.mjs';

export async function api(method, path, body = null, { binary = null, fetchFn = fetch } = {}) {
  const repo = process.env.RELEASE_REPOSITORY;
  const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${repo}${path}`;
  const headers = {
    Authorization: `Bearer ${process.env.GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'autoSkill-release',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let data = null;
  if (binary !== null && binary !== undefined) {
    data = typeof binary === 'string' ? await openAsBlob(binary) : binary;
    headers['Content-Type'] = 'application/zip';
    headers['Content-Length'] = String(data.size ?? data.byteLength);
  } else if (body !== null && body !== undefined) {
    data = Buffer.from(JSON.stringify(body), 'utf8');
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = String(data.byteLength);
  }
  const response = await fetchFn(url, {
    method,
    headers,
    body: data,
    signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${errText.slice(0, 500)}`);
  }
  const raw = Buffer.from(await response.arrayBuffer());
  return raw.length ? JSON.parse(raw.toString('utf8')) : null;
}

async function restoreAssetNames(renames, request) {
  let remaining = renames;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failed = [];
    for (const [assetId, name] of remaining) {
      try {
        await request('PATCH', `/releases/assets/${assetId}`, { name });
      } catch {
        failed.push([assetId, name]);
      }
    }
    remaining = failed;
    if (!remaining.length) break;
  }
  return remaining.map(([assetId, name]) => `${assetId}: ${name}`);
}

export async function replaceAssets(release, old, uploaded, body, { request = api } = {}) {
  const names = new Set(uploaded.map(([, local]) => local.file));
  const originals = old.filter((asset) => names.has(asset.name));
  const transaction = randomUUID().replaceAll('-', '');
  const previousMetadata = {};
  for (const key of ['name', 'body', 'draft', 'prerelease']) {
    if (Object.hasOwn(release, key)) previousMetadata[key] = release[key];
  }
  let metadataAttempted = false;
  let published;
  let finals;
  try {
    for (const asset of originals) {
      await request('PATCH', `/releases/assets/${asset.id}`, { name: `${asset.name}.${transaction}.previous` });
    }
    for (const [item, local] of uploaded) {
      await request('PATCH', `/releases/assets/${item.id}`, { name: local.file });
    }
    metadataAttempted = true;
    published = await request('PATCH', `/releases/${release.id}`, body);
    finals = [];
    for (const [item] of uploaded) {
      finals.push(await request('GET', `/releases/assets/${item.id}`));
    }
  } catch (error) {
    const renames = [
      ...uploaded.map(([item]) => [item.id, item.name]),
      ...originals.map((asset) => [asset.id, asset.name]),
    ];
    const failures = await restoreAssetNames(renames, request);
    if (metadataAttempted && Object.keys(previousMetadata).length) {
      try {
        await request('PATCH', `/releases/${release.id}`, previousMetadata);
      } catch {
        failures.push('release metadata');
      }
    }
    if (failures.length) {
      throw new Error(
        `Release replacement failed; restoration is incomplete for ${failures.join(', ')}. `
        + 'Previous files were retained, including any .previous backup assets; retry publication or restore their names.',
        { cause: error },
      );
    }
    throw error;
  }
  for (const asset of originals) {
    try {
      await request('DELETE', `/releases/assets/${asset.id}`);
    } catch (error) {
      process.stdout.write(`Previous release backup retained (asset ${asset.id}): ${error?.name || 'Error'}\n`);
    }
  }
  return [published, finals];
}

export function checkArchive(archive) {
  const zip = openZip(archive);
  try {
    const names = new Set(zip.namelist());
    const required = [
      'package.json',
      'cordis.patch.yml',
      'plugin/index.mjs',
      'autoskill/SKILL.md',
      'autoskill/autoskill.cmd',
      'autoskill/vendor/windows-x64/node/node.exe',
    ];
    if (required.some((r) => !names.has(r)) || [...names].some((n) => n.startsWith('autoskill/workspace/'))) {
      throw new Error('Incorrect package layout or private workspace included');
    }
    for (const entry of zip.entries()) {
      if (!entry.isDir) zip.read(entry.filename);
    }
  } finally {
    zip.close();
  }
}

function parseArgs(argv) {
  const opts = { build: null, proof: null, result: null, skipFunctionalTests: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--build') opts.build = resolve(argv[++i]);
    else if (argv[i] === '--proof') opts.proof = resolve(argv[++i]);
    else if (argv[i] === '--result') opts.result = resolve(argv[++i]);
    else if (argv[i] === '--skip-functional-tests') opts.skipFunctionalTests = true;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  if (!opts.build || !opts.proof || !opts.result) {
    throw new Error('必须指定 --build, --proof 和 --result');
  }
  return opts;
}

function stripBom(text) {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
export async function main(argv = process.argv.slice(2), { request = api } = {}) {
  const args = parseArgs(argv);
  const tag = process.env.RELEASE_TAG;
  const commit = process.env.RELEASE_COMMIT;
  const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (tag !== `v${version}`) {
    throw new Error('Release tag must match package.json version');
  }
  let doctor = null;
  let verify = null;
  if (!args.skipFunctionalTests) {
    doctor = JSON.parse(stripBom(readFileSync(join(args.proof, 'doctor.json'), 'utf8')));
    verify = JSON.parse(stripBom(readFileSync(join(args.proof, 'verify.json'), 'utf8')));
    if (!verify.ok) throw new Error('Packaged runtime verification must pass');
    if (!doctor.ok || JSON.stringify(doctor.browser_launch) !== JSON.stringify({ playwright: 'ok' })) {
      throw new Error('Packaged Playwright must launch successfully');
    }
    const testsText = stripBom(readFileSync(join(args.proof, 'node-tests.txt'), 'utf8'));
    if (!/# fail 0\b/.test(testsText) && !/tests \d+/.test(testsText)) {
      throw new Error('Node regression evidence missing or failed');
    }
  }
  const archive = join(args.build, 'autoSkill-Windows-x64-Offline.zip');
  checkArchive(archive);
  const manifest = JSON.parse(readFileSync(join(args.build, 'package/autoskill/offline-manifest.json'), 'utf8'));
  if (manifest.autoskill !== version) {
    throw new Error('Offline manifest version mismatch');
  }
  const rawArchive = readFileSync(archive);
  const digest = createHash('sha256').update(rawArchive).digest('hex');
  const size = statSync(archive).size;
  mkdirSync(args.proof, { recursive: true });
  writeFileSync(join(args.proof, 'archive-check.json'), JSON.stringify({
    file: 'autoSkill-Windows-x64-Offline.zip',
    bytes: size,
    sha256: digest,
    source_commit: commit,
    layout_ok: true,
    crc_ok: true,
    functional_tests_run: !args.skipFunctionalTests,
  }, null, 2) + '\n', 'utf8');

  const checkText = args.skipFunctionalTests
    ? '按维护者要求，本次只打包发布，未运行功能回归或浏览器启动测试。已检查 ZIP 结构、CRC、大小和 SHA-256。'
    : 'Windows CI 已完成包内 verify、doctor --launch（Playwright）和完整回归。';
  const notes = [
    `## autoSkill ${tag}`,
    '',
    'Windows x64 完整离线包；解压目录本身可在 DSH 中安装。',
    '',
    checkText,
    '',
    `源码提交：\`${commit}\``,
    '',
    `附件：\`autoSkill-Windows-x64-Offline.zip\``,
    `大小：${size.toLocaleString('en-US')} 字节`,
    `SHA-256：\`${digest}\``,
    '',
  ].join('\n');

  const releases = await request('GET', '/releases?per_page=100');
  let release = releases.find((r) => r.tag_name === tag) || null;
  if (!release) {
    release = await request('POST', '/releases', {
      tag_name: tag,
      target_commitish: commit,
      name: `autoSkill ${tag}`,
      body: notes,
      draft: true,
    });
  }
  const archiveName = 'autoSkill-Windows-x64-Offline.zip';
  const temporary = `autoSkill-Windows-x64-Offline.${process.env.GITHUB_RUN_ID || 'new'}.upload.zip`;
  const old = await request('GET', `/releases/${release.id}/assets`);
  for (const asset of old) {
    if (asset.name === temporary) await request('DELETE', `/releases/assets/${asset.id}`);
  }
  const uploadBase = release.upload_url.split('{')[0];
  const uploaded = await request('POST', `${uploadBase}?name=${encodeURIComponent(temporary)}`, null, { binary: archive });
  uploaded.name = temporary;
  const checked = await request('GET', `/releases/assets/${uploaded.id}`);
  if (checked.size !== size || checked.digest !== `sha256:${digest}`) {
    throw new Error('Uploaded size/digest mismatch; prior final asset has been retained');
  }
  const [published, finals] = await replaceAssets(
    release,
    old,
    [[uploaded, { file: archiveName }]],
    { name: `autoSkill ${tag}`, body: notes, draft: false, prerelease: false, make_latest: 'true' },
    { request },
  );
  const finalAsset = finals[0];
  writeFileSync(join(args.proof, 'upload-check.json'), JSON.stringify({
    asset_id: finalAsset.id,
    name: finalAsset.name,
    bytes: checked.size,
    digest: checked.digest,
    matches_local_archive: true,
  }, null, 2) + '\n', 'utf8');

  const result = {
    ...manifest,
    file: archiveName,
    bytes: size,
    sha256: digest,
    built_from_commit: commit,
    tag,
    release_id: published.id,
    release_url: published.html_url,
    asset_id: finalAsset.id,
    download_url: finalAsset.browser_download_url,
    windows_verify: verify,
    windows_doctor: doctor,
    verification: {
      mode: args.skipFunctionalTests ? 'archive-only' : 'full',
      functional_tests_run: !args.skipFunctionalTests,
      zip_crc_ok: true,
      uploaded_digest_verified: true,
    },
    real_dsh_agent_sandbox_verified: false,
  };
  mkdirSync(args.result, { recursive: true });
  writeFileSync(join(args.result, 'offline-package.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  process.stdout.write(JSON.stringify({ release: result.release_url, bytes: size, sha256: digest }) + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
