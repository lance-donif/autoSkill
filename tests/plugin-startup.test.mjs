import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { apply } from '../plugin/index.mjs';

async function dashboard(t, { readyAfter, earlyExit }) {
  const workspace = await mkdtemp(join(tmpdir(), 'autoskill-startup-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdin.on('finish', () => child.emit('exit', 0));
  let instance;
  let started;
  const spawn = t.mock.method(childProcess, 'spawn', (_node, _args, { env }) => {
    instance = env.AUTOSKILL_INSTANCE_ID;
    started = performance.now();
    if (earlyExit) queueMicrotask(() => child.emit('exit', 7));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, 'fetch', async () => {
    if (performance.now() - started < readyAfter) throw new TypeError('Connection refused');
    return Response.json({ name: 'autoSkill', instance, workspace });
  });
  const routes = new Map();
  const effects = [];
  const warnings = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
    inject(deps, fn) { if (deps[0] === 'connection') fn(ctx); },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } },
    skills: { register: () => () => undefined },
    logger: { warn: (message) => warnings.push(message) },
  };
  const activating = apply(ctx, { workspace, node: process.execPath });
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose?.();
    await activating;
  });
  return { activating, routes, warnings, host: () => routes.get('/api/autoskill.host').fetch() };
}

test('dashboard can finish its handshake after the old 15 second window', { timeout: 25000 }, async (t) => {
  const { activating, routes, warnings, host } = await dashboard(t, { readyAfter: 16000 });
  const starting = await host();
  assert.equal(starting.status, 503);
  assert.equal((await starting.json()).code, 'dashboard_starting');
  assert.equal(routes.has('/api/autoskill.context'), false);
  await activating;
  const ready = await host();
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).dashboard_origin, 'http://127.0.0.1:8787');
  assert.equal(routes.has('/api/autoskill.context'), true);
  assert.deepEqual(warnings, []);
});

test('dashboard early exit reports a startup failure through the host route', async (t) => {
  const { activating, routes, warnings, host } = await dashboard(t, { readyAfter: Infinity, earlyExit: true });
  await activating;
  const failed = await host();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'dashboard_start_failed');
  assert.match(warnings[0], /握手前退出（7）/);
  assert.equal(routes.has('/api/autoskill.context'), false);
});
