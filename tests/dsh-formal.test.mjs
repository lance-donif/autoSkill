import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import { apply, Config, name } from '../plugin/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const INDEX_SRC = readFileSync(resolve(REPO_ROOT, 'plugin/index.js'), 'utf8');
const CLIENT_SRC = readFileSync(resolve(REPO_ROOT, 'plugin/client.js'), 'utf8');
const SKILL_MD = readFileSync(resolve(REPO_ROOT, 'autoSkill/SKILL.md'), 'utf8');

test('dsh-formal: Config exhaustive port x host x ref x workspace matrix', () => {
  assert.equal(name, 'dsh-plugin-autoskill');

  const validPorts = [1024, 8787, 9012, 65535];
  const invalidPorts = [0, -1, 80, 443, 1023, 65536, 70000, 3.14, NaN, Infinity, 'abc', ''];
  const validHosts = [undefined, '', '   ', '127.0.0.1', 'localhost'];
  const invalidHosts = ['0.0.0.0', '::1', 'remote.invalid', '127.0.0.1.evil.com', 'http://127.0.0.1:8787'];
  const workspaces = [undefined, '', 'demo', 'my workspace/数据', '/tmp/a;b$(id)'];

  for (const port of validPorts) {
    for (const host of validHosts) {
      for (const workspace of workspaces) {
        const cfg = Config({
          port: { get: () => port },
          host: { get: () => host },
          workspace: { get: () => workspace },
          autoStart: false,
        });
        // Always normalized to 127.0.0.1 loopback.
        assert.equal(cfg.host, '127.0.0.1');
        assert.equal(cfg.port, port);
        assert.equal(cfg.autoStart, false);
        if (workspace && workspace.trim()) {
          assert.equal(cfg.workspace, resolve(workspace.trim()));
        } else {
          assert.equal('workspace' in cfg, false);
        }
        const std = Config['~standard'].validate({ port, host, workspace });
        assert.equal('issues' in std, false);
        assert.equal(std.value.port, port);
      }
    }
  }

  for (const port of invalidPorts) {
    assert.throws(() => Config({ port }));
    const std = Config['~standard'].validate({ port });
    assert.equal(Array.isArray(std.issues), true);
    assert.equal(std.issues.length, 1);
  }

  for (const host of invalidHosts) {
    assert.throws(() => Config({ host }));
    const std = Config['~standard'].validate({ host });
    assert.equal(Array.isArray(std.issues), true);
    assert.equal(std.issues.length, 1);
  }
});

test('dsh-formal: SKILL.md frontmatter JSON.parse contract matches plugin/index.js', () => {
  // Exact parsing logic from plugin/index.js registerSkill()
  const parts = SKILL_MD.split(/^---\r?$/m);
  assert.ok(parts.length >= 3, 'SKILL.md must contain YAML frontmatter delimiters');
  const rawDescription = parts[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  assert.ok(rawDescription, 'SKILL.md frontmatter must declare description');
  assert.doesNotThrow(() => JSON.parse(rawDescription), 'description must be valid JSON-quoted string for plugin/index.js');
  const parsed = JSON.parse(rawDescription);
  assert.equal(typeof parsed, 'string');
  assert.ok(parsed.length > 20);
  assert.ok(parts.slice(2).join('---').includes('autoskill'));
});

test('dsh-formal: static security invariants on plugin/index.js and plugin/client.js', () => {
  // No shell execution in spawn()
  assert.doesNotMatch(INDEX_SRC, /shell\s*:\s*true/);
  assert.doesNotMatch(INDEX_SRC, /\b(exec|execSync)\s*\(/);
  assert.match(INDEX_SRC, /spawn\(launcher\.command,\s*args,/);

  // Route is read-only GET /api/autoskill.host with no-store on connection.fetch path
  assert.match(INDEX_SRC, /path:\s*'\/api\/autoskill\.host',\s*methods:\s*\['GET'\]/);
  assert.match(INDEX_SRC, /'Cache-Control'\s*:\s*'no-store'/);

  // JSON.stringify used for injected entry and AUTOSKILL_DATA_DIR binding
  assert.match(INDEX_SRC, /JSON\.stringify\(workspace\)/);
  assert.match(INDEX_SRC, /JSON\.stringify\(entry\)/);

  // Client opens external dashboard safely with noopener,noreferrer
  assert.match(CLIENT_SRC, /rel:\s*'noopener noreferrer'/);
  assert.match(CLIENT_SRC, /'noopener,noreferrer'/);
  assert.match(CLIENT_SRC, /credentials:\s*'same-origin'/);
  assert.match(CLIENT_SRC, /cache:\s*'no-store'/);
  assert.doesNotMatch(CLIENT_SRC, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(CLIENT_SRC, /\beval\s*\(/);
});

test('dsh-formal: registerSkill safely quotes workspace paths with spaces, CJK, and shell metacharacters', () => {
  const trickyWorkspaces = [
    'my workspace/数据',
    '/tmp/dir;rm -rf /',
    '/tmp/has"quote$(id)',
  ];
  for (const ws of trickyWorkspaces) {
    let skill = null;
    const cleanups = [];
    const ctx = {
      effect(fn) { cleanups.push(fn()); },
      inject([dep], fn) {
        if (dep === 'skills') {
          fn({
            effect: ctx.effect,
            skills: { register(s) { skill = s; return () => { skill = null; }; } },
          });
        }
      },
    };
    apply(ctx, { autoStart: false, port: 9124, workspace: ws });
    assert.ok(skill);
    assert.equal(skill.name, 'autoskill');
    const expectedResolved = resolve(ws);
    assert.ok(
      skill.content.includes(`AUTOSKILL_DATA_DIR 设置为 ${JSON.stringify(expectedResolved)}`),
      `expected JSON-quoted binding for ${ws}`,
    );
    assert.ok(!skill.content.includes('autoskill.cmd'), 'registerSkill must inject native binary, never autoskill.cmd');
    for (const dispose of cleanups.reverse()) dispose();
    assert.equal(skill, null);
  }
});

test('dsh-formal: client.js exhaustively rejects poisoned dashboard_origin values', async (t) => {
  const cases = [
    { origin: 'http://127.0.0.1:9812', expectAllowed: true, expectOrigin: 'http://127.0.0.1:9812' },
    { origin: 'http://localhost:9812', expectAllowed: true, expectOrigin: 'http://localhost:9812' },
    { origin: 'http://127.0.0.1:9812/extra/path?x=1', expectAllowed: true, expectOrigin: 'http://127.0.0.1:9812' },
    { origin: 'https://127.0.0.1:9812', expectAllowed: false },
    { origin: 'http://0.0.0.0:9812', expectAllowed: false },
    { origin: 'http://127.0.0.1.evil.com:9812', expectAllowed: false },
    { origin: 'http://evil.example:9812', expectAllowed: false },
    { origin: 'javascript:alert(1)', expectAllowed: false },
    { origin: 'file:///etc/passwd', expectAllowed: false },
    { origin: 'data:text/html,<h1>x</h1>', expectAllowed: false },
    { origin: 'not-a-url', expectAllowed: false },
    { origin: '', expectAllowed: false },
  ];

  for (const tc of cases) {
    const react = {
      createElement: (tag, attrs, ...children) => ({ tag, attrs, children }),
      useSyncExternalStore: (_, read) => read(),
      useRef: () => ({ current: null }),
      useLayoutEffect: () => {},
    };
    let plugin, panel;
    const cleanups = [];
    const context = {
      URL, AbortController,
      window: { __ModuleLoader__: { load({ factory }) { plugin = factory(() => react); } } },
      fetch: async () => Response.json({ status: 'ready', dashboard_origin: tc.origin }),
      setTimeout: (fn) => fn,
      clearTimeout: () => {},
    };
    runInNewContext(CLIENT_SRC, context);
    plugin.apply({
      effect(fn) { cleanups.push(fn()); },
      sidebarRight: { openTab() {} },
      slots: {
        inject(_slot, fn) { return fn(); },
        register({ name: slotName }, view) { if (slotName === 'main') panel = view; return () => {}; },
      },
    });
    t.after(() => cleanups.reverse().forEach((d) => d?.()));
    await delay(0);
    const rendered = JSON.stringify(panel());
    if (tc.expectAllowed) {
      assert.ok(rendered.includes(tc.expectOrigin + '/#/dashboard'), `expected allowed origin ${tc.origin}`);
    } else {
      assert.ok(rendered.includes('仪表盘尚未就绪'), `expected rejected origin ${tc.origin}, got ${rendered}`);
    }
  }
});
