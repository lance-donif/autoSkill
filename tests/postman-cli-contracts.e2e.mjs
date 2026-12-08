// Run against a real Newman installation, not a JavaScript evaluator or a request stub.
// AUTOSKILL_QA_NEWMAN is an optional absolute path to the Newman executable.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fixture } from './fixtures/cli-regression-project.mjs';

const exec = promisify(execFile);
async function exportAndRun({ cli, root }, expectedFailure = null) {
  const exported = await cli(['export', 'postman', 'qa', '--out', join(root, 'collection')]);
  assert.equal(exported.code, 0, JSON.stringify(exported.body));
  const report = join(root, 'newman.json');
  const bin = process.env.AUTOSKILL_QA_NEWMAN || 'newman';
  const args = ['run', exported.body.collection, '-e', exported.body.environment, '--reporters', 'json',
    '--reporter-json-export', report, '--timeout-request', '4000'];
  let code = 0;
  try {
    await exec(bin, args, { cwd: root, timeout: 40000, env: { ...process.env, HOME: root, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' } });
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    code = error.code;
  }
  const { run } = JSON.parse(readFileSync(report, 'utf8'));
  const failures = run.failures.map((f) => f.error?.message);
  assert.ok(run.executions.length);
  for (const result of run.executions) assert.ok(result.response?.code, 'missing HTTP response');
  if (expectedFailure) {
    assert.equal(code, 1);
    assert.ok(failures.length && failures.some((message) => expectedFailure.test(message)), JSON.stringify(failures));
  } else {
    assert.deepEqual(failures, []);
    assert.equal(code, 0);
  }
  return JSON.parse(readFileSync(exported.body.environment, 'utf8')).values;
}

test('CLI-010: exported body and header assertions consume variables extracted by the preceding request', async (t) => {
  const ctx = await fixture(t, (_req, res) => { res.setHeader('X-Color', 'green'); res.end('{"ok":true,"color":"green"}'); });
  const first = await ctx.pass({ extract: { color: '/color' } });
  await ctx.pass({ depends_on: first.published_ids, assertions: { status: 200, header_contains: { 'X-Color': '{{color}}' }, body_contains: ['{{color}}'] } });
  await exportAndRun(ctx);
});

test('CLI-011: a request reuses one generated UUID in path and query on native and exported replay', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const id = u.pathname.split('/').at(-1);
    res.end(JSON.stringify({ ok: true, valid: /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id), same: u.searchParams.get('copy') === id }));
  });
  await ctx.pass();
  await ctx.pass({ path: '/echo/{{uuid}}', params: { copy: '{{uuid}}' }, assertions: { status: 200, json_equals: { '/valid': true, '/same': true } } });
  await exportAndRun(ctx);
});

test('CLI-012: only referenced ordinary active environment variables are needed for standalone Newman replay', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    res.end(JSON.stringify({ ok: true, value: new URL(req.url, 'http://localhost').searchParams.get('color') }));
  });
  const r = await ctx.cli(['project', 'update', 'qa', '--environments', '-', '--active-environment', 'stage'], [
    { id: 'stage', name: '模拟环境', base_url: ctx.url, is_default: true, variables: { COLOR: 'green', UNUSED: 'not-needed' } },
  ]);
  assert.equal(r.code, 0);
  await ctx.pass({ params: { color: '{{COLOR}}' }, assertions: { status: 200, json_equals: { '/value': 'green' } } });
  const values = await exportAndRun(ctx);
  assert.equal(values.find((v) => v.key === 'COLOR')?.value, 'green');
  assert.ok(!values.some((v) => v.key === 'UNUSED'));
});

test('CLI-013: Postman export retains a trailing slash in the actual request', async (t) => {
  const ctx = await fixture(t, (req, res) => res.end(JSON.stringify({ route: req.url })));
  for (const path of ['/plain', '/directory/']) await ctx.pass({ path, assertions: { status: 200, json_equals: { '/route': path } } });
  const before = ctx.requests.length;
  await exportAndRun(ctx);
  assert.deepEqual(ctx.requests.slice(before), ['/plain', '/directory/']);
});

test('CLI-018: Newman reports a redirect response itself when the native case asserts its status and location', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    if (req.url === '/jump') { res.writeHead(302, { Location: '/landing' }); res.end(); }
    else res.end('{"ok":true}');
  });
  await ctx.pass({ path: '/control' });
  await ctx.pass({ path: '/jump', assertions: { status: 302, header_contains: { Location: '/landing' } } });
  const before = ctx.requests.length;
  await exportAndRun(ctx);
  assert.deepEqual(ctx.requests.slice(before), ['/control', '/jump']);
});

test('CLI-028: native and Newman preserve the distinction between query null and an empty string', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    res.end(JSON.stringify({ values: new URL(req.url, 'http://localhost').searchParams.getAll('term') }));
  });
  for (const [term, expected] of [['red', 'red'], ['', ''], [null, 'null']]) {
    await ctx.pass({ params: { term }, assertions: { status: 200, json_equals: { '/values': [expected] } } });
  }
  const before = ctx.requests.length;
  await exportAndRun(ctx);
  assert.deepEqual(ctx.requests.slice(before).map((raw) => new URL(raw, 'http://localhost').searchParams.get('term')), ['red', '', 'null']);
});

test('CLI-029: Newman preserves literal pluses in structured query keys and values', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    res.end(JSON.stringify(Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)));
  });
  for (const [key, value] of [['term', 'Blue'], ['term', 'C++'], ['q+key', 'A%2B & B+']]) {
    await ctx.pass({ params: { [key]: value }, assertions: { status: 200, json_equals: { ['/'.concat(key)]: value } } });
  }
  const updated = await ctx.cli(['project', 'update', 'qa', '--environments', '-', '--active-environment', 'stage'], [
    { id: 'stage', name: '模拟环境', base_url: ctx.url, is_default: true, variables: { TERM_PLUS: 'C++' } },
  ]);
  assert.equal(updated.code, 0);
  await ctx.pass({ params: { term: '{{TERM_PLUS}}' }, assertions: { status: 200, json_equals: { '/term': 'C++' } } });
  const before = ctx.requests.length;
  await exportAndRun(ctx);
  const raw = ctx.requests.slice(before);
  assert.match(raw[1], /term=C%2B%2B/i);
  assert.deepEqual([...new URL(raw[2], 'http://localhost').searchParams], [['q+key', 'A%2B & B+']]);
  assert.match(raw[3], /term=C%2B%2B/i);
});

test('CLI-012 regression: an environment seed is used before extraction, then the extracted value wins', async (t) => {
  const ctx = await fixture(t, (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    res.end(JSON.stringify({ seed: u.searchParams.get('x'), header: req.headers['x-color'], color: 'green' }));
  });
  const r = await ctx.cli(['project', 'update', 'qa', '--environments', '-', '--active-environment', 'stage'], [
    { id: 'stage', name: '模拟环境', base_url: ctx.url, is_default: true, variables: { COLOR: 'stale' } },
  ]);
  assert.equal(r.code, 0);
  const first = await ctx.pass({ path: '/produce', params: { x: '{{COLOR}}' }, extract: { COLOR: '/color' },
    assertions: { status: 200, json_equals: { '/seed': 'stale' } } });
  await ctx.pass({ path: '/consume', params: { x: '{{COLOR}}' }, headers: { 'X-Color': '{{COLOR}}' }, depends_on: first.published_ids,
    assertions: { status: 200, json_equals: { '/seed': 'green', '/header': 'green' } } });
  const before = ctx.requests.length;
  await exportAndRun(ctx);
  assert.deepEqual(ctx.requests.slice(before), ['/produce?x=stale', '/consume?x=green']);
});

test('CLI-034: Postman JSON Pointer addresses JSON array indices, not JavaScript array properties', async (t) => {
  let changed = false;
  const ctx = await fixture(t, (req, res) => {
    res.end(JSON.stringify(req.url === '/index' ? ['a', 'b'] : changed ? ['a', 'b'] : { length: 2 }));
  });
  await ctx.pass({ path: '/index', assertions: { status: 200, json_equals: { '/0': 'a', '/1': 'b' } } });
  const c = await ctx.pass({ path: '/inventory', assertions: { status: 200, json_equals: { '/length': 2 } } });
  await exportAndRun(ctx);
  changed = true;
  const direct = await ctx.cli(['run', 'qa', '--case', c.published_ids[0]]);
  assert.equal(direct.body.status, 'Fail');
  await exportAndRun(ctx, /undefined|不存在/);
});
