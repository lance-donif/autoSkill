import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as browserConfig from '../../skills/autoskill/app/autoskill/browser-config.mjs';

const PE_HEADER = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
const ELF_HEADER = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function writeBinary(file, header = PE_HEADER) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, header);
  if (process.platform !== 'win32') chmodSync(file, 0o755);
}

describe('agent-browser binary resolution across offline bundle, source checkout, and PATH', () => {
  it('resolves the installed agent-browser binary in this source checkout', () => {
    const resolved = browserConfig.agentBrowser();
    assert.ok(resolved, 'expected agentBrowser() to locate the installed binary in node_modules');
  });

  it('prefers AUTOSKILL_AGENT_BROWSER and bundled vendor over node_modules and PATH', () => {
    const root = mkdtempSync(join(tmpdir(), 'autoskill-ab-res-'));
    try {
      const repoSkill = join(root, 'repo', 'skills', 'autoskill');
      const repoVendor = join(repoSkill, 'vendor', 'windows-x64');
      const bundledExe = join(repoVendor, 'agent-browser', 'agent-browser.exe');
      const repoNmExe = join(root, 'repo', 'node_modules', '@agent-browser', 'cli-win32-x64-msvc', 'bin', 'agent-browser.exe');
      const envExe = join(root, 'override', 'agent-browser.exe');
      const pathDir = join(root, 'npm-global');
      const pathShim = join(pathDir, 'agent-browser');
      const pathGlobalExe = join(pathDir, 'node_modules', '@agent-browser', 'cli-win32-x64-msvc', 'bin', 'agent-browser.exe');

      mkdirSync(repoSkill, { recursive: true });
      writeFileSync(join(root, 'repo', 'package-lock.json'), '{}\n', 'utf8');
      writeBinary(repoNmExe);
      writeBinary(pathGlobalExe);
      mkdirSync(pathDir, { recursive: true });
      writeFileSync(pathShim, '#!/bin/sh\n', 'utf8');
      if (process.platform !== 'win32') chmodSync(pathShim, 0o755);

      // 1. Source checkout falls back to repo node_modules when vendor is absent.
      assert.equal(
        browserConfig.agentBrowser({ skillDir: repoSkill, vendorDir: repoVendor, env: { PATH: '' }, target: 'windows-x64' }),
        repoNmExe,
      );

      // 2. Bundled vendor takes precedence over repo node_modules and PATH.
      writeBinary(bundledExe);
      assert.equal(
        browserConfig.agentBrowser({ skillDir: repoSkill, vendorDir: repoVendor, env: { PATH: pathDir }, target: 'windows-x64' }),
        bundledExe,
      );

      // 3. Explicit AUTOSKILL_AGENT_BROWSER overrides bundled vendor.
      writeBinary(envExe);
      assert.equal(
        browserConfig.agentBrowser({
          skillDir: repoSkill,
          vendorDir: repoVendor,
          env: { AUTOSKILL_AGENT_BROWSER: envExe, PATH: pathDir },
          target: 'windows-x64',
        }),
        envExe,
      );

      // 4. PATH npm shim finds hoisted global node_modules/@agent-browser/cli-*.
      const isolatedSkill = join(root, 'isolated', 'autoskill');
      mkdirSync(isolatedSkill, { recursive: true });
      assert.equal(
        browserConfig.agentBrowser({
          skillDir: isolatedSkill,
          vendorDir: join(isolatedSkill, 'vendor', 'windows-x64'),
          env: { PATH: pathDir },
          target: 'windows-x64',
        }),
        pathGlobalExe,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not escape an offline bundle directory and reports tailored missing messages', () => {
    const root = mkdtempSync(join(tmpdir(), 'autoskill-ab-bundle-'));
    try {
      const bundleSkill = join(root, 'downloads', 'autoskill');
      const parentNmExe = join(root, 'node_modules', '@agent-browser', 'cli-linux-x64-gnu', 'bin', 'agent-browser');
      mkdirSync(bundleSkill, { recursive: true });
      writeBinary(parentNmExe, ELF_HEADER);

      assert.equal(
        browserConfig.agentBrowser({
          skillDir: bundleSkill,
          vendorDir: join(bundleSkill, 'vendor', 'linux-x64'),
          env: { PATH: '' },
          target: 'linux-x64',
        }),
        null,
      );

      const bundleMsg = browserConfig.missingAgentBrowserMessage({
        skillDir: bundleSkill,
        vendorDir: join(bundleSkill, 'vendor', 'linux-x64'),
        target: 'linux-x64',
      });
      assert.match(bundleMsg, /没有找到随包的 agent-browser/);

      const sourceRepo = join(root, 'src');
      const sourceSkill = join(sourceRepo, 'skills', 'autoskill');
      mkdirSync(sourceSkill, { recursive: true });
      writeFileSync(join(sourceRepo, 'package-lock.json'), '{}\n', 'utf8');
      const sourceMsg = browserConfig.missingAgentBrowserMessage({
        skillDir: sourceSkill,
        vendorDir: join(sourceSkill, 'vendor', 'linux-x64'),
        target: 'linux-x64',
      });
      assert.match(sourceMsg, /npm ci --offline=false --ignore-scripts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
