// Archive integrity, offline bundle pruning, Linux platforms, release replacement, and agent-browser packaging.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as linuxBuilder from '../scripts/build-linux-bundle.mjs';
import * as winBuilder from '../scripts/build-windows-bundle.mjs';
import * as publisher from '../scripts/publish-release.mjs';
import * as winPublisher from '../scripts/publish-windows-release.mjs';
import * as browserConfig from '../skills/autoskill/app/autoskill/browser-config.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import * as platforms from '../skills/autoskill/app/autoskill/platforms.mjs';
import { packZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-pack-test-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempAsync(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-pack-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function buildTarGz(members) {
  const blocks = [];
  for (const [name, data] of Object.entries(members)) {
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write('0000755\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (payload.length) {
      blocks.push(payload);
      const rem = payload.length % 512;
      if (rem) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function walkUiFiles(dir, prefix = 'autoskill/app/ui') {
  const map = {};
  const walk = (cur) => {
    for (const entry of requireDir(cur)) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = full.slice(dir.length + 1).replaceAll('\\', '/');
        map[`${prefix}/${rel}`] = readFileSync(full);
      }
    }
  };
  walk(dir);
  return map;
}

import { readdirSync } from 'node:fs';
function requireDir(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

function makeArchive(folder, { additional = {}, corrupt = null, unlisted = null } = {}) {
  const files = {
    'cordis.patch.yml': Buffer.from('fixture'),
    'plugin/index.mjs': Buffer.from('fixture'),
    'autoskill/SKILL.md': Buffer.from('fixture'),
    'setup-linux.sh': Buffer.from('fixture'),
    'autoskill/vendor/linux-x64/node/bin/node': Buffer.from('fixture'),
    'autoskill/vendor/linux-x64/runtime-manifest.json': Buffer.from('fixture'),
    'package.json': Buffer.from('{"version":"2.2.0"}'),
    'autoskill/offline-manifest.json': Buffer.from('{"autoskill":"2.2.0","target":"linux-x64"}'),
    ...walkUiFiles(join(ROOT, 'skills/autoskill/app/ui')),
    ...additional,
  };
  const inventory = {};
  for (const [name, buf] of Object.entries(files)) {
    if (name !== unlisted) inventory[name] = sha256(buf);
  }
  files['package-manifest.json'] = Buffer.from(JSON.stringify({ format: 1, version: '2.2.0', files: inventory }));
  if (corrupt) files[corrupt] = Buffer.concat([files[corrupt], Buffer.from('modified')]);
  const path = join(folder, 'autoSkill-Linux-x64-Offline.zip');
  const entries = Object.entries(files).map(([name, data]) => ({ name, data }));
  writeFileSync(path, packZip(entries));
  return path;
}

test('platform archive verification checks full inventory, excludes private/retired files, and rejects tampering', () => {
  withTemp((folder) => {
    const valid = makeArchive(folder, { additional: { 'vendor/large.bin': Buffer.alloc(1024 * 128, 'Z') } });
    const desc = publisher.describeArchive(valid, '2.2.0');
    assert.equal(desc.sha256, sha256(readFileSync(valid)));

    const corrupt = makeArchive(folder, { corrupt: 'plugin/index.mjs' });
    assert.throws(() => publisher.describeArchive(corrupt, '2.2.0'), /digest mismatch/);

    const unlisted = makeArchive(folder, { unlisted: 'plugin/index.mjs' });
    assert.throws(() => publisher.describeArchive(unlisted, '2.2.0'), /Incomplete program package inventory/);

    for (const bad of [
      'autoskill-upgrade.py',
      'data/secrets.json',
      'autoskill/workspace/projects/private.json',
      'preview/fixtures.json',
      'scripts/build-pages-preview.mjs',
    ]) {
      const arch = makeArchive(folder, { additional: { [bad]: Buffer.from('fixture') } });
      assert.throws(() => publisher.describeArchive(arch, '2.2.0'), /Incorrect package layout/);
    }

    const oldUi = makeArchive(folder, { additional: { 'autoskill/app/ui/css/tokens.css': Buffer.from('/* old UI */') } });
    assert.throws(() => publisher.describeArchive(oldUi, '2.2.0'), /UI source digest mismatch/);
  });
});

test('bundle builder prunes Chrome locales, keeps UI vendor separate from machine vendor, and preserves WASM', () => {
  withTemp((root) => {
    const write = (rel, content = 'fixture') => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
      return full;
    };
    const preact = write('source/app/ui/vendor/preact.js', 'export const h = () => {}');
    write('source/vendor/windows-x64/node/node.exe');
    write('source/data/private.json');
    const pkg = join(root, 'package');
    winBuilder.copyTree(join(root, 'source'), pkg);
    assert.deepEqual(readFileSync(join(pkg, 'app/ui/vendor/preact.js')), readFileSync(preact));
    assert.equal(existsSync(join(pkg, 'vendor')), false);
    assert.equal(existsSync(join(pkg, 'data')), false);

    write('locales/en-US.pak');
    write('locales/zh-CN.pak');
    const fr = write('locales/fr.pak');
    const media = write('WidevineCdm/cdm.so');
    winBuilder.pruneChromeLocales(root);
    assert.equal(existsSync(fr), false);
    assert.equal(existsSync(media), true);

    write('node_modules/playwright-core/lib/vite/index.js');
    write('node_modules/playwright-core/types/types.d.ts');
    write('node_modules/@types/node/index.d.ts');
    write('node_modules/onnxruntime-web/dist/ort-wasm.wasm');
    write('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm');
    write('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs');
    write('node_modules/onnxruntime-web/dist/ort.node.min.mjs');
    write('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm');
    write('node_modules/onnxruntime-web/dist/ort.webgl.js');
    write('node_modules/onnxruntime-web/dist/ort.node.min.mjs.map');
    winBuilder.pruneNodeModules(join(root, 'node_modules'));
    assert.equal(existsSync(join(root, 'node_modules/playwright-core/lib/vite')), false);
    assert.equal(existsSync(join(root, 'node_modules/playwright-core/types')), false);
    assert.equal(existsSync(join(root, 'node_modules/@types')), false);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort-wasm.wasm')), true);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')), true);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort.node.min.mjs')), true);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm')), false);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort.webgl.js')), false);
    assert.equal(existsSync(join(root, 'node_modules/onnxruntime-web/dist/ort.node.min.mjs.map')), false);

    write('node-win/node.exe');
    write('node-win/LICENSE');
    write('node-win/node_modules/npm/index.js');
    write('node-win/npm.cmd');
    winBuilder.pruneNodeRuntime(join(root, 'node-win'), 'windows-x64');
    assert.equal(existsSync(join(root, 'node-win/node.exe')), true);
    assert.equal(existsSync(join(root, 'node-win/LICENSE')), true);
    assert.equal(existsSync(join(root, 'node-win/node_modules')), false);
    assert.equal(existsSync(join(root, 'node-win/npm.cmd')), false);

    write('node-linux/bin/node');
    write('node-linux/bin/npm');
    write('node-linux/LICENSE');
    write('node-linux/include/node/node.h');
    write('node-linux/lib/node_modules/npm/index.js');
    winBuilder.pruneNodeRuntime(join(root, 'node-linux'), 'linux-x64');
    assert.equal(existsSync(join(root, 'node-linux/bin/node')), true);
    assert.equal(existsSync(join(root, 'node-linux/LICENSE')), true);
    assert.equal(existsSync(join(root, 'node-linux/bin/npm')), false);
    assert.equal(existsSync(join(root, 'node-linux/include')), false);
    assert.equal(existsSync(join(root, 'node-linux/lib')), false);
  });
});

test('offline README links and package-manifest exclude obsolete upgrade helper', () => {
  withTemp((output) => {
    const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    winBuilder.copyPackageDocs(output, version);
    winBuilder.copyTree(join(ROOT, 'skills/autoskill'), join(output, 'autoskill'));
    writeFileSync(join(output, 'package.json'), JSON.stringify({ version, files: ['plugin', 'autoskill-upgrade.py'] }), 'utf8');
    winBuilder.writePackageManifest(output);
    const cfg = JSON.parse(readFileSync(join(output, 'package.json'), 'utf8'));
    assert.equal(cfg.files.includes('autoskill-upgrade.py'), false);
    const readme = readFileSync(join(output, 'README.md'), 'utf8');
    assert.ok(readme.includes('](autoskill/references/commands.md)'));
    assert.ok(readme.includes(`https://github.com/lance-donif/autoSkill/blob/v${version}/reports/`));
  });
});

test('Linux architecture targets, glibc >= 2.28 check, and ELF validation match contract', () => {
  assert.equal(paths.runtimeTarget('linux', 'arm64'), 'linux-arm64');
  assert.equal(paths.runtimeTarget('linux', 'x64'), 'linux-x64');
  assert.equal(paths.runtimeTarget('win32', 'x64'), 'windows-x64');

  const okInfo = { system: 'linux', target: 'linux-arm64', libc: 'glibc', libc_version: '2.28' };
  assert.deepEqual(platforms.runtimeProblems(okInfo), []);
  assert.ok(platforms.runtimeProblems({ ...okInfo, libc_version: '2.27' }).length > 0);
  assert.ok(platforms.runtimeProblems({ ...okInfo, libc: 'musl' }).length > 0);
  assert.ok(platforms.runtimeProblems({ ...okInfo, target: 'linux-loongarch64' }).length > 0);

  withTemp((folder) => {
    const bin = join(folder, 'native');
    const elfX64 = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), Buffer.alloc(12, 0), Buffer.from([62, 0])]);
    writeFileSync(bin, elfX64);
    linuxBuilder.elfCheck(bin, 'x64');
    assert.throws(() => linuxBuilder.elfCheck(bin, 'arm64'), /Wrong ELF architecture/);
  });
});

test('release publishing checks digest, streams Content-Length, and rolls back failed batch promotions', async () => {
  await withTempAsync(async (dir) => {
    const files = [];
    for (const name of [...Object.keys(publisher.TARGETS), 'SHA256SUMS.txt']) {
      const p = join(dir, name);
      writeFileSync(p, 'new archive', 'utf8');
      files.push([p, { file: name, bytes: 11, sha256: sha256(Buffer.from('new archive')) }]);
    }

    const makeRemote = () => {
      const release = {
        id: 1,
        tag_name: 'vtest',
        upload_url: 'https://uploads.example.invalid/release{?name}',
        name: 'old name',
        body: 'old notes',
        draft: false,
        prerelease: false,
      };
      const assets = new Map();
      const old = new Map();
      for (const [idx, [p]] of files.entries()) {
        const asset = { id: 10 + idx, name: p.split(/[\\/]/).pop(), size: 3, digest: 'sha256:old' };
        assets.set(asset.id, { ...asset });
        old.set(asset.id, { ...asset });
      }
      const calls = [];
      let failPred = () => false;
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
      const request = (method, path, body = null, { binary = null } = {}) => {
        calls.push([method, path, body]);
        if (failPred(method, path, body)) throw new Error('injected API failure');
        if (path.startsWith('/releases?')) return [{ ...release }];
        if (path === '/releases/1/assets') return [...assets.values()].map((a) => ({ ...a }));
        if (method === 'POST') {
          const id = Math.max(19, ...assets.keys()) + 1;
          const u = new URL(path);
          const payload = typeof binary === 'string' ? readFileSync(binary) : Buffer.from('new');
          const created = { id, name: u.searchParams.get('name'), size: payload.length, digest: `sha256:${sha256(payload)}` };
          assets.set(id, { ...created });
          return created;
        }
        if (path === '/releases/1') {
          Object.assign(release, body);
          return { ...release };
        }
        const id = Number(path.split('/').pop());
        if (method === 'DELETE') {
          assets.delete(id);
          return null;
        }
        if (method === 'PATCH') {
          Object.assign(assets.get(id), body);
        }
        return { ...assets.get(id) };
      };
      return {
        release,
        assets,
        old,
        calls,
        setFail: (fn) => { failPred = fn; },
        request,
      };
    };

    // Failure during promotion restores original assets without deleting any.
    const r1 = makeRemote();
    r1.setFail((method, path, body) => method === 'PATCH' && path === '/releases/assets/20' && body.name === files[0][1].file);
    await assert.rejects(() => publisher.publish(files, 'new notes', 'vtest', 'commit', { request: r1.request }), /injected/);
    for (const [id, orig] of r1.old) assert.deepEqual(r1.assets.get(id), orig);
    assert.equal(r1.calls.some(([m]) => m === 'DELETE'), false);

    // Success deletes backups only after reading final assets.
    const r2 = makeRemote();
    const [pub, finals] = await publisher.publish(files, 'new notes', 'vtest', 'commit', { request: r2.request });
    assert.equal(pub.body, 'new notes');
    assert.deepEqual(finals.map((a) => a.name), files.map(([, l]) => l.file));
    const lastGet = Math.max(...r2.calls.map(([m, p], i) => (m === 'GET' && p.includes('/assets/') ? i : -1)));
    const firstDel = r2.calls.findIndex(([m]) => m === 'DELETE');
    assert.ok(firstDel > lastGet);

    // winPublisher.api sends Content-Length for binary upload.
    const binPath = join(dir, 'upload.zip');
    writeFileSync(binPath, Buffer.alloc(1024, 1));
    let seenHeaders = null;
    const prevGhToken = process.env.GH_TOKEN;
    const prevReleaseRepo = process.env.RELEASE_REPOSITORY;
    process.env.GH_TOKEN = 'mock-gh-token';
    process.env.RELEASE_REPOSITORY = 'fixture/repo';
    try {
      const resp = await winPublisher.api('POST', 'https://uploads.invalid/fixture', null, {
        binary: binPath,
        fetchFn: (_url, init) => {
          seenHeaders = init.headers;
          return new Response(JSON.stringify({ id: 7 }), { status: 200 });
        },
      });
      assert.deepEqual(resp, { id: 7 });
      assert.equal(seenHeaders['Content-Length'], '1024');
      assert.equal(seenHeaders['Content-Type'], 'application/zip');
    } finally {
      if (prevGhToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGhToken;
      if (prevReleaseRepo === undefined) delete process.env.RELEASE_REPOSITORY;
      else process.env.RELEASE_REPOSITORY = prevReleaseRepo;
    }
  });
});

test('agent-browser split native packages install, verify versions, and reject unsafe guides', () => {
  withTemp((root) => {
    const assets = join(root, 'assets');
    const pkg = join(root, 'package');
    const coreArchive = join(assets, 'agent-browser/core.tgz');
    mkdirSync(dirname(coreArchive), { recursive: true });
    writeFileSync(coreArchive, buildTarGz({
      'package/package.json': JSON.stringify({ name: 'agent-browser', version: '0.43.0' }),
      'package/LICENSE': 'Apache-2.0 fixture',
      'package/skill-data/core/SKILL.md': '# Current guide\n',
      'package/skill-data/core/references/commands.md': 'Current commands\n',
    }));
    const recorded = { agent_browser_version: '0.43.0', sources: { agent_browser: { file: 'core.tgz' } } };
    for (const [target, npmName, filename, payload] of [
      ['linux-x64', 'cli-linux-x64-gnu', 'agent-browser', Buffer.from('\x7fELFx64')],
      ['windows-x64', 'cli-win32-x64-msvc', 'agent-browser.exe', Buffer.from('MZwindows')],
    ]) {
      const nativePath = join(assets, 'agent-browser/native.tgz');
      writeFileSync(nativePath, buildTarGz({
        'package/package.json': JSON.stringify({ name: `@agent-browser/${npmName}`, version: '0.43.0' }),
        [`package/bin/${filename}`]: payload,
      }));
      recorded.sources.agent_browser_native = { file: 'native.tgz' };
      winBuilder.installAgentBrowser(assets, recorded, pkg, target);
      const installed = join(pkg, 'vendor', target, 'agent-browser');
      assert.deepEqual(readFileSync(join(installed, filename)), payload);
      assert.equal(readFileSync(join(installed, 'LICENSE'), 'utf8'), 'Apache-2.0 fixture');
      const source = JSON.parse(readFileSync(join(pkg, 'references/agent-browser-core.offline/source.json'), 'utf8'));
      assert.equal(source.package, 'agent-browser@0.43.0');
    }

    // Wrong platform fails cleanly.
    writeFileSync(join(assets, 'agent-browser/native.tgz'), buildTarGz({
      'package/package.json': JSON.stringify({ name: '@agent-browser/cli-linux-arm64-gnu', version: '0.43.0' }),
      'package/bin/agent-browser': Buffer.from('\x7fELFwrong'),
    }));
    assert.throws(() => winBuilder.installAgentBrowser(assets, recorded, join(root, 'bad-pkg'), 'linux-x64'), /platform or version/);

    // Non-executable shim on POSIX is not selected; explicit AUTOSKILL_AGENT_BROWSER overrides.
    const chosen = join(root, 'chosen/agent-browser');
    mkdirSync(dirname(chosen), { recursive: true });
    writeFileSync(chosen, '#!/bin/sh\n');
    if (process.platform !== 'win32') chmodSync(chosen, 0o755);
    const prev = process.env.AUTOSKILL_AGENT_BROWSER;
    process.env.AUTOSKILL_AGENT_BROWSER = chosen;
    try {
      assert.equal(browserConfig.agentBrowser(), chosen);
    } finally {
      if (prev === undefined) delete process.env.AUTOSKILL_AGENT_BROWSER;
      else process.env.AUTOSKILL_AGENT_BROWSER = prev;
    }
  });
});
