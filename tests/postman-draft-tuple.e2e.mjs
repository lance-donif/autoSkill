// Requires a real Newman executable (AUTOSKILL_QA_NEWMAN or newman on PATH).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fixture } from './fixtures/cli-regression-project.mjs';

const exec = promisify(execFile);
const dialect = 'https://json-schema.org/draft/2020-12/schema';

async function exportCases(ctx) {
  const result = await ctx.cli(['export', 'postman', 'qa', '--out', join(ctx.root, 'collection')]);
  assert.equal(result.code, 0, JSON.stringify(result.body));
  return result.body;
}
async function newman(ctx, files, expectedCode, payload) {
  const path = join(ctx.root, 'run.json');
  let code = 0;
  try {
    await exec(process.env.AUTOSKILL_QA_NEWMAN || 'newman', ['run', files.collection, '-e', files.environment,
      '--reporters', 'json', '--reporter-json-export', path, '--timeout-request', '3000'],
    { cwd: ctx.root, env: { ...process.env, HOME: ctx.root, NO_PROXY: '127.0.0.1,localhost' }, timeout: 30000 });
  } catch (err) {
    if (!Number.isInteger(err.code)) throw err;
    code = err.code;
  }
  const { run } = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(run.executions.length, 1);
  const [item] = run.executions;
  assert.equal(item.response.code, 200);
  assert.deepEqual(JSON.parse(Buffer.from(item.response.stream.data).toString()), payload);
  const check = item.assertions.find((a) => a.assertion === '响应结构');
  assert.ok(check && !check.skipped, 'missing schema assertion');
  assert.equal(code, expectedCode, JSON.stringify({ payload, assertions: item.assertions }));
  assert.equal(Boolean(check.error), expectedCode !== 0);
  assert.equal(run.failures.length, expectedCode);
}
test('CLI-062: the same exported tuple must accept USD and reject a real EUR response', async (t) => {
  let body = ['USD', 12];
  const ctx = await fixture(t, (_req, res) => res.end(JSON.stringify(body)));
  const c = await ctx.pass({ assertions: { status: 200, schema: { type: 'array', minItems: 1, prefixItems: [{ const: 'USD' }] } } });
  const files = await exportCases(ctx);
  const digest = () => createHash('sha256').update(readFileSync(files.collection)).digest('hex');
  const before = digest();
  await newman(ctx, files, 0, body);
  body = ['EUR', 12];
  const native = await ctx.cli(['run', 'qa', '--case', c.published_ids[0]]);
  assert.equal(native.body.status, 'Fail');
  await newman(ctx, files, 1, body);
  assert.equal(digest(), before);
});
test('nested tuples preserve their positional and tail schemas; property names and literal data remain data', async (t) => {
  const literal = { prefixItems: 'this is data', properties: ['not', 'schema'] };
  let body = { prefixItems: ['🧪', literal, 12] };
  const ctx = await fixture(t, (_req, res) => res.end(JSON.stringify(body)));
  const schema = { $schema: dialect, type: 'object', required: ['prefixItems'], properties: {
    prefixItems: { type: 'array', minItems: 2, prefixItems: [{ type: 'string', maxLength: 1 }, { const: literal }], items: { type: 'integer' } },
  } };
  const c = await ctx.pass({ assertions: { status: 200, schema } });
  const files = await exportCases(ctx);
  await newman(ctx, files, 0, body);
  for (const bad of [['🧪x', literal, 12], ['🧪', { prefixItems: 'changed', properties: literal.properties }, 12], ['🧪', literal, '12']]) {
    body = { prefixItems: bad };
    assert.equal((await ctx.cli(['run', 'qa', '--case', c.published_ids[0]])).body.status, 'Fail');
    await newman(ctx, files, 1, body);
  }
});
test('a tuple involving unevaluatedItems refuses the export instead of guessing', async (t) => {
  const ctx = await fixture(t, (_req, res) => res.end('["USD"]'));
  await ctx.pass({ assertions: { status: 200, schema: { type: 'array', prefixItems: [{ const: 'USD' }], unevaluatedItems: false } } });
  const folder = join(ctx.root, 'refused');
  const result = await ctx.cli(['export', 'postman', 'qa', '--out', folder]);
  assert.notEqual(result.code, 0);
  assert.match(result.body.error, /unevaluatedItems/);
  assert.equal(existsSync(join(folder, 'collection.json')), false);
  assert.equal(existsSync(join(folder, 'environment.json')), false);
});
test('ordinary non-tuple schema and explicit false tuple tail still have usable positive and negative controls', async (t) => {
  for (const [schema, good, bad] of [
    [{ type: 'object', required: ['ready'], properties: { ready: { const: true } } }, { ready: true }, { ready: false }],
    [{ type: 'array', minItems: 1, prefixItems: [{ const: 'USD' }], items: false }, ['USD'], ['USD', 12]],
  ]) {
    let body = good;
    const ctx = await fixture(t, (_req, res) => res.end(JSON.stringify(body)));
    const c = await ctx.pass({ assertions: { status: 200, schema } });
    const files = await exportCases(ctx);
    await newman(ctx, files, 0, body);
    body = bad;
    assert.equal((await ctx.cli(['run', 'qa', '--case', c.published_ids[0]])).body.status, 'Fail');
    await newman(ctx, files, 1, body);
  }
});

test('tuple const strings that resemble templates are literal JSON data just as in native replay', async (t) => {
  const marker = '${ENV:EXAMPLE_LABEL}';
  let body = [marker];
  const ctx = await fixture(t, (_req, res) => res.end(JSON.stringify(body)));
  const c = await ctx.pass({ assertions: { status: 200, schema: { type: 'array', prefixItems: [{ const: marker }] } } });
  const files = await exportCases(ctx);
  await newman(ctx, files, 0, body);
  body = ['{{EXAMPLE_LABEL}}'];
  assert.equal((await ctx.cli(['run', 'qa', '--case', c.published_ids[0]])).body.status, 'Fail');
  await newman(ctx, files, 1, body);
});
