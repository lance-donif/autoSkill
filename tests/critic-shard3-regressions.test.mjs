import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as linuxBuilder from '../scripts/build-linux-bundle.mjs';
import * as winBuilder from '../scripts/build-windows-bundle.mjs';
import * as builder from '../skills/autoskill/app/autoskill/builder.mjs';
import * as codegen from '../skills/autoskill/app/autoskill/replay/codegen.mjs';
import { packZip } from '../skills/autoskill/app/autoskill/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-critic-s3-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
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
    header[156] = 0x30;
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

function makeUiCase(id) {
  return builder.ui_case(id, `回归用例 ${id}`, {
    start_url: '/login',
    actions: [{ action: 'click', locators: [{ by: 'css', value: '#submit' }] }],
    assertions: [{ assertion: 'url_contains', expected: '/login' }],
  });
}

test('codegen emits valid non-colliding ESM for digit-prefixed, non-ASCII, reserved, and colliding case IDs', () => {
  const chains = [
    [makeUiCase('01-login')],
    [makeUiCase('登录用例')],
    [makeUiCase('class')],
    [makeUiCase('main')],
    [makeUiCase('TC-1'), makeUiCase('TC_1')],
  ];

  withTemp((dir) => {
    for (const [idx, chain] of chains.entries()) {
      for (const engine of codegen.EXPORT_ENGINES) {
        const source = codegen.script(chain, 'https://example.test', engine);
        const file = join(dir, `chain_${idx}_${engine}.mjs`);
        writeFileSync(file, source, 'utf8');
        const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
        assert.equal(
          check.status,
          0,
          `${engine} syntax check failed for [${chain.map((c) => c.id).join(', ')}]: ${check.stderr}`,
        );
        // Must not shadow the script's top-level async function main().
        const mainDecls = source.match(/^async function main\(/gm) || [];
        assert.equal(mainDecls.length, 1, `${engine} shadowed main() for [${chain.map((c) => c.id).join(', ')}]`);
      }
    }
  });
});

test('bundle builders validate actual @koromix/koffi-* native addon path before smokeTest', () => {
  const lockSha = sha256(readFileSync(join(ROOT, 'package-lock.json')));
  const elfArm64 = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), Buffer.alloc(12, 0), Buffer.from([183, 0])]);
  const elfX64 = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), Buffer.alloc(12, 0), Buffer.from([62, 0])]);
  const peHeader = Buffer.from('MZfake-pe');

  withTemp((dir) => {
    // 1. Linux arm64 build with wrong-arch (x64) koffi.node at linux_arm64/koffi.node
    const linuxAssets = join(dir, 'linux-assets');
    const linuxOut = join(dir, 'linux-out');
    mkdirSync(join(linuxAssets, 'node'), { recursive: true });
    mkdirSync(join(linuxAssets, 'chrome'), { recursive: true });
    mkdirSync(join(linuxAssets, 'agent-browser'), { recursive: true });
    mkdirSync(join(linuxAssets, 'npm'), { recursive: true });

    const lNode = buildTarGz({ 'node-v24.15.0-linux-arm64/bin/node': elfArm64 });
    const lChrome = packZip([
      { name: 'chrome-linux-arm64/chrome', data: elfArm64 },
      { name: 'chrome-linux-arm64/locales/en-US.pak', data: Buffer.from('en') },
      { name: 'chrome-linux-arm64/locales/zh-CN.pak', data: Buffer.from('zh') },
    ]);
    const abCore = buildTarGz({
      'package/package.json': JSON.stringify({ name: 'agent-browser', version: '0.43.0' }),
      'package/LICENSE': 'Apache-2.0',
      'package/skill-data/core/SKILL.md': '# guide',
    });
    const lAbNative = buildTarGz({
      'package/package.json': JSON.stringify({ name: '@agent-browser/cli-linux-arm64-gnu', version: '0.43.0' }),
      'package/bin/agent-browser': elfArm64,
    });
    const lKoffi = buildTarGz({
      'package/package.json': JSON.stringify({ name: '@koromix/koffi-linux-arm64', version: '3.4.0' }),
      'package/index.js': "module.exports = require('./linux_arm64/koffi.node');\n",
      'package/linux_arm64/koffi.node': elfX64,
    });

    writeFileSync(join(linuxAssets, 'node/node.tar.gz'), lNode);
    writeFileSync(join(linuxAssets, 'chrome/chrome.zip'), lChrome);
    writeFileSync(join(linuxAssets, 'agent-browser/agent-browser.tgz'), abCore);
    writeFileSync(join(linuxAssets, 'agent-browser/agent-browser-native.tgz'), lAbNative);
    writeFileSync(join(linuxAssets, 'npm/koffi-linux-arm64.tgz'), lKoffi);
    writeFileSync(join(linuxAssets, 'download-sources.json'), JSON.stringify({
      target: 'linux-arm64',
      node_version: '24.15.0',
      chrome_version: '157.0.8103.78',
      agent_browser_version: '0.43.0',
      package_lock_sha256: lockSha,
      sources: {
        node: { file: 'node.tar.gz', sha256: sha256(lNode) },
        chrome: { file: 'chrome.zip', sha256: sha256(lChrome) },
        agent_browser: { file: 'agent-browser.tgz', sha256: sha256(abCore) },
        agent_browser_native: { file: 'agent-browser-native.tgz', sha256: sha256(lAbNative) },
      },
      packages: [{
        package_path: 'node_modules/@koromix/koffi-linux-arm64',
        name: '@koromix/koffi-linux-arm64',
        version: '3.4.0',
        file: 'koffi-linux-arm64.tgz',
        sha256: sha256(lKoffi),
      }],
    }));

    assert.throws(() => linuxBuilder.build(linuxAssets, linuxOut, 'arm64'), /Wrong ELF architecture/);

    // 2. Windows x64 build with non-PE (ELF) koffi.node at win32_x64/koffi.node
    const winAssets = join(dir, 'win-assets');
    const winOut = join(dir, 'win-out');
    mkdirSync(join(winAssets, 'node'), { recursive: true });
    mkdirSync(join(winAssets, 'chrome'), { recursive: true });
    mkdirSync(join(winAssets, 'agent-browser'), { recursive: true });
    mkdirSync(join(winAssets, 'npm'), { recursive: true });

    const wNode = packZip([{ name: 'node-v24.15.0-win-x64/node.exe', data: peHeader }]);
    const wChrome = packZip([
      { name: 'chrome-win64/chrome.exe', data: peHeader },
      { name: 'chrome-win64/locales/en-US.pak', data: Buffer.from('en') },
      { name: 'chrome-win64/locales/zh-CN.pak', data: Buffer.from('zh') },
    ]);
    const wAbNative = buildTarGz({
      'package/package.json': JSON.stringify({ name: '@agent-browser/cli-win32-x64-msvc', version: '0.43.0' }),
      'package/bin/agent-browser.exe': peHeader,
    });
    const wKoffi = buildTarGz({
      'package/package.json': JSON.stringify({ name: '@koromix/koffi-win32-x64', version: '3.4.0' }),
      'package/index.js': "module.exports = require('./win32_x64/koffi.node');\n",
      'package/win32_x64/koffi.node': elfX64,
    });

    writeFileSync(join(winAssets, 'node/node.zip'), wNode);
    writeFileSync(join(winAssets, 'chrome/chrome.zip'), wChrome);
    writeFileSync(join(winAssets, 'agent-browser/agent-browser.tgz'), abCore);
    writeFileSync(join(winAssets, 'agent-browser/agent-browser-native.tgz'), wAbNative);
    writeFileSync(join(winAssets, 'npm/koffi-win32-x64.tgz'), wKoffi);
    writeFileSync(join(winAssets, 'download-sources.json'), JSON.stringify({
      target: 'windows-x64',
      node_version: '24.15.0',
      chrome_version: '157.0.8103.78',
      agent_browser_version: '0.43.0',
      package_lock_sha256: lockSha,
      sources: {
        node: { file: 'node.zip', sha256: sha256(wNode) },
        chrome: { file: 'chrome.zip', sha256: sha256(wChrome) },
        agent_browser: { file: 'agent-browser.tgz', sha256: sha256(abCore) },
        agent_browser_native: { file: 'agent-browser-native.tgz', sha256: sha256(wAbNative) },
      },
      packages: [{
        package_path: 'node_modules/@koromix/koffi-win32-x64',
        name: '@koromix/koffi-win32-x64',
        version: '3.4.0',
        file: 'koffi-win32-x64.tgz',
        sha256: sha256(wKoffi),
      }],
    }));

    assert.throws(() => winBuilder.build(winAssets, winOut), /Not a Windows executable/);
  });
});
