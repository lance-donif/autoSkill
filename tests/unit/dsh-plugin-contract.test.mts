import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import * as plugin from '../../plugin/index.mts';
import { agentIdentity, agentScopeKey } from '../../plugin/host-service.mts';

const root = resolve(import.meta.dirname, '..', '..');

void describe('DSH plugin manifest and compatibility contract', () => {
  void it('supports DSH 0.2.2-rc.1 through the current 0.3 line while staying Windows/Linux only', async () => {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.engines.dsh, '^0.2.2-rc.1 || ^0.3.0-alpha.1');
    assert.deepEqual(pkg.dsh.bundle.platforms, ['win32', 'linux']);
    assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
    assert.equal(pkg.exports['./icon'], './icon.svg');
    assert.ok(pkg.files.includes('locale'));
    assert.ok(pkg.files.includes('icon.svg'));
    const locale = JSON.parse(await readFile(join(root, 'locale', 'zh.json'), 'utf8'));
    assert.ok(locale.meta.title.length > 0);
    assert.ok(locale.meta.description.length > 0);
    const client = await readFile(join(root, 'plugin', 'client.js'), 'utf8');
    assert.ok(!client.includes("h('iframe'"), 'DSH slots must not embed the standalone dashboard in an iframe');
    assert.ok(client.includes("ctx.sidebarRight.openTab('browser'"), 'the dashboard opens through DSH\'s own Browser tab');
    assert.ok(client.includes("target: '_blank'"), 'the standalone dashboard opens in a new browser tab');
    assert.ok(!client.includes('autoskill-schedules'), 'the sidebar exposes only the dashboard entry');
    const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8');
    assert.match(patch, /- id: ui-sidebar-browser/);
  });

  void it('exports a native DSH Config schema with defaults and range validation', () => {
    const configSchema = plugin.Config as ((input: { port?: number; workspace?: string }) => { port?: number; workspace?: string }) & { '~standard': unknown };
    assert.equal(typeof configSchema, 'function');
    assert.ok(configSchema['~standard']);
    assert.deepEqual(configSchema({}), { port: 8787 });
    assert.equal(configSchema({ port: 9000, workspace: '/tmp/autoSkill' }).workspace, '/tmp/autoSkill');
    assert.throws(() => configSchema({ port: 1023 }), /port/);
    assert.throws(() => configSchema({ port: 65536 }), /port/);
  });

  void it('normalizes the real DSH Agent id to main without breaking a separately identified worker', () => {
    assert.deepEqual(agentIdentity({ id: 'session-1', session: { id: 'session-1' } }), {
      hostSessionId: 'session-1',
      agentId: 'main',
    });
    assert.equal(agentScopeKey('session-1', 'main'), 'session-1');
    assert.deepEqual(agentIdentity({ id: 'worker-1', session: { id: 'session-1' } }), {
      hostSessionId: 'session-1',
      agentId: 'worker-1',
    });
  });

  void it('rejects invalid configuration instead of returning an apparently active plugin', async () => {
    const ctx = {
      effect() { return () => { /* no resource in this fake */ }; },
      inject() { /* no optional dependency in this fake */ },
      skills: { register() { return undefined; } },
      logger: { warn() { /* expected validation warning */ } },
    };
    await assert.rejects(plugin.apply(ctx, { port: 1 }), /autoSkill 配置无效/);
  });

  void it('rejects when the dashboard child exits before the handshake', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'autoskill-plugin-contract-'));
    const cleanups: Array<() => unknown> = [];
    try {
      const ctx = {
        effect(fn: () => (() => void) | (() => Promise<void>) | undefined) {
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
          return cleanup;
        },
        inject() { /* no optional dependency in this fake */ },
        skills: { register() { return undefined; } },
        logger: { warn() { /* expected startup warning */ }, info() { /* unused */ } },
      };
      await assert.rejects(
        plugin.apply(ctx, {
          port: 65000,
          node: join(temp, 'missing-node.exe'),
          workspace: join(temp, 'data'),
        }),
        /握手前退出/,
      );
    } finally {
      for (const cleanup of cleanups) {
        await cleanup();
      }
      await rm(temp, { recursive: true, force: true });
    }
  });
});
