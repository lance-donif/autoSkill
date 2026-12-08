import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures/cli-regression-project.mjs';

test('CLI-056: a configured external error directory receives only failed replay evidence', async (t) => {
  const archive = mkdtempSync(join(tmpdir(), 'autoskill-mock-external-errors-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  const previous = process.env.AUTOSKILL_ERROR_DIR;
  process.env.AUTOSKILL_ERROR_DIR = archive;
  let current = 'green';
  let ticket = { phase: 'ready' };
  let local;
  try {
    local = await fixture(t, (_req, res) => res.end(JSON.stringify({ version: current, ticket })));
  } finally {
    if (previous === undefined) delete process.env.AUTOSKILL_ERROR_DIR;
    else process.env.AUTOSKILL_ERROR_DIR = previous;
  }
  const { cli, pass, requests } = local;
  const [id] = (await pass({ assertions: { status: 200, json_equals: { '/version': 'green' } } })).published_ids;
  assert.deepEqual(readdirSync(archive), []);
  current = 'red';
  const failing = await cli(['run', 'qa', '--case', id]);
  assert.equal(failing.code, 1);
  assert.equal(failing.body.status, 'Fail');
  assert.deepEqual(requests, ['/case', '/case']);
  const runId = failing.body.run_id ?? failing.body.id;
  const found = readdirSync(archive).map((day) => join(archive, day, 'qa', runId));
  assert.equal(found.length, 1, 'one failed replay, one dated external archive');
  const evidence = JSON.parse(readFileSync(join(found[0], 'errors.json'), 'utf8'));
  assert.equal(evidence.run_id, runId);
  assert.equal(evidence.project_id, 'qa');
  assert.equal(evidence.errors[0].case_id, id);
  assert.equal(evidence.errors[0].request_method, 'GET');
  assert.equal(evidence.errors[0].response_status, 200);
  const md = readFileSync(join(found[0], 'errors.md'), 'utf8');
  assert.ok(md.includes(runId));
  const [other] = (await pass({
    title: '模拟工单状态',
    assertions: { status: 200, json_equals: { '/ticket': { phase: 'ready' } } },
  })).published_ids;
  const canary = 'MOCK-FREEFORM-CUSTOMER-NOTE-056';
  ticket = { phase: 'closed', customer_note: canary };
  const objectFailure = await cli(['run', 'qa', '--case', other]);
  assert.equal(objectFailure.body.status, 'Fail');
  const objectRunId = objectFailure.body.run_id ?? objectFailure.body.id;
  const objectPath = join(archive, readdirSync(archive)[0], 'qa', objectRunId);
  for (const name of ['errors.json', 'errors.md']) {
    const text = readFileSync(join(objectPath, name), 'utf8');
    assert.ok(!text.includes(canary), `${name} must not copy freeform response data`);
    assert.match(text, /\/ticket/);
  }
  assert.match(md, /\/version/);
  assert.deepEqual(evidence.errors[0].assertion_paths, ['/version']);
});
