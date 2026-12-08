import assert from 'node:assert/strict';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-001/005: inline query and path templates give the same wire request as structured params', async (t) => {
  const { pass, requests } = await fixture(t, (req, res) => {
    const wire = new URL(req.url, 'http://localhost');
    res.end(JSON.stringify({ tags: wire.searchParams.getAll('tag'), valid: /^\/echo\/[\da-f-]{36}$/.test(wire.pathname) }));
  });
  const assertions = { status: 200, json_equals: { '/tags': ['red', 'blue'], '/valid': true } };
  await pass({ path: '/echo/{{uuid}}', params: { tag: ['red', 'blue'] }, assertions });
  await pass({ path: '/echo/{{uuid}}?tag=red&tag=blue', assertions });
  assert.equal(requests.length, 2);
  for (const url of requests) assert.match(url, /^\/echo\/[\da-f-]{36}\?tag=red&tag=blue$/);
});

test('CLI-002: negotiated gzip returns the same decoded JSON, with original headers available for assertions', async (t) => {
  const { pass } = await fixture(t, (req, res) => {
    if (req.url === '/gzip' && req.headers['accept-encoding'] === 'gzip') {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(gzipSync('{"ok":true}'));
    } else res.end('{"ok":true}');
  });
  await pass({ path: '/identity' });
  await pass({ path: '/gzip', headers: { 'Accept-Encoding': 'gzip' }, assertions: {
    status: 200, json_equals: { '/ok': true }, header_contains: { 'Content-Encoding': 'gzip' },
  } });
});

test('CLI-003: text assertions respect the response charset rather than replacing non-UTF-8 bytes', async (t) => {
  const { pass } = await fixture(t, (req, res) => {
    const latin = req.url === '/latin';
    res.setHeader('Content-Type', latin ? 'text/plain; charset="ISO-8859-1"' : 'text/plain; charset=utf-8');
    res.end(Buffer.from('Le café', latin ? 'latin1' : 'utf8'));
  });
  const assertions = { status: 200, body_contains: ['café'] };
  await pass({ path: '/utf8', assertions });
  await pass({ path: '/latin', assertions });
});

test('CLI-004: exact one-, two- and three-codepoint knowledge searches agree across SQLite trigram threshold', async (t) => {
  const { cli } = await fixture(t);
  const saved = await cli(['knowledge', 'write', 'qa', 'notes.md', '--file', '-'], '# 笔记\n模拟🧪盐水。');
  assert.equal(saved.code, 0);
  for (const term of ['盐', '🧪盐', '🧪盐水']) {
    const result = await cli(['knowledge', 'search', 'qa', term]);
    assert.equal(result.code, 0);
    assert.ok(result.body.matches.some((x) => x.path === 'notes.md'), term);
  }
  const miss = await cli(['knowledge', 'search', 'qa', '🧪糖']);
  assert.deepEqual(miss.body.matches, []);
});

test('CLI-008: updating the project URL persists its complete start URL and new HTTP origin', async (t) => {
  const { cli, url } = await fixture(t);
  const old = (await cli(['project', 'show', 'qa'])).body;
  assert.equal(old.start_url, url);
  const target = url.replace('127.0.0.1', 'localhost') + '/area?tab=two';
  assert.equal((await cli(['project', 'update', 'qa', '--url', target])).code, 0);
  const current = (await cli(['project', 'show', 'qa'])).body;
  assert.equal(current.base_url, new URL(target).origin);
  assert.equal(current.start_url, target);
});

test('CLI-017: a valid dotted request field reaches the target with its original value', async (t) => {
  const { pass, requests } = await fixture(t, (req, res) => {
    res.end(JSON.stringify({ provided: req.headers['x-trace-mode'] ?? req.headers['x.trace.mode'] }));
  });
  const assertions = { status: 200, json_equals: { '/provided': 'green' } };
  for (const name of ['X-Trace-Mode', 'X.Trace.Mode']) await pass({ headers: { [name]: 'green' }, assertions });
  assert.equal(requests.length, 2);
});

test('CLI-019: schedule rejects out-of-range offset minutes rather than silently shifting the instant', async (t) => {
  const { cli } = await fixture(t);
  const create = (offset) => cli(['schedule', 'create', '--file', '-'], {
    project_id: 'qa', title: '模拟巡检', rule: { kind: 'at', at: '2099-01-01T08:00:00' + offset },
  });
  assert.match((await create('+02:00')).body.next_due, /^2099-01-01T06:00/);
  assert.match((await create('-01:59')).body.next_due, /^2099-01-01T09:59/);
  for (const offset of ['+01:60', '-0160']) {
    const invalid = await create(offset);
    assert.equal(invalid.code, 2);
    assert.ok(invalid.body.error);
    assert.equal(invalid.body.id, undefined);
  }
});
