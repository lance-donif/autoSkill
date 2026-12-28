// Feed the proved routing function's decisions to the actual JS → HTTP → SQLite path.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { start } from '../tests/support/server.mjs';

globalThis.window = new EventTarget();
const { api, ApiError } = await import('../frontend/js/core.js');
delete globalThis.window;

test('Lean project API matrix agrees with frontend responses and persisted effects', async t => {
  const rows = readFileSync(process.argv[2], 'utf8').trim().split(/\r?\n/);
  const seen = new Set();
  const { base, api: server } = await start(t);
  const request = globalThis.fetch;
  let origin, actualStatus;
  // Node needs an absolute URL. Set Origin as a browser would.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.startsWith('/')) return request(url, options);
    const res = await request(base + url, {
      ...options, headers: { ...options.headers, Origin: origin }, signal: AbortSignal.timeout(5000),
    });
    actualStatus = res.status;
    return res;
  });
  const initial = { id: 'demo', name: 'Before', base_url: 'http://localhost' };
  for (const row of rows) {
    const [method, path, trusted, status, payload, effect] = row.split(' ');
    seen.add([method, path, trusted].join(' '));
    await server('projects', initial);
    const before = await server('state-revision');
    origin = trusted === 'true' ? base : 'https://other.invalid';
    actualStatus = undefined;
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      ? { ...initial, name: 'After' } : undefined;
    const result = api(path, { method, body });
    if (payload === 'true') assert.ok(await result, row);
    else await assert.rejects(result, e => e instanceof ApiError && e.status === Number(status), row);
    assert.equal(actualStatus, Number(status), row);
    const projects = await server('projects');
    const names = projects.items.map(p => p.name);
    assert.deepEqual(names, { keep: ['Before'], replace: ['After'], remove: [] }[effect], row);
    assert.equal((await server('state-revision')).revision, before.revision + Number(effect !== 'keep'), row);
  }
  assert.equal(rows.length, 36);
  assert.equal(seen.size, 36);
});
