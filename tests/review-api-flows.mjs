// Independent local HTTP lifecycle contracts for the Node 24 code review rule.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as candidatePublication from '../skills/autoskill/app/autoskill/candidate-publication.mjs';
import * as store from '../skills/autoskill/app/autoskill/core/store.mjs';
import * as dataRefs from '../skills/autoskill/app/autoskill/data-refs.mjs';
import * as database from '../skills/autoskill/app/autoskill/database.mjs';
import * as executionInputs from '../skills/autoskill/app/autoskill/execution-inputs.mjs';
import * as projects from '../skills/autoskill/app/autoskill/projects.mjs';
import { Compiler } from '../skills/autoskill/app/autoskill/recorder/compile.mjs';
import * as api from '../skills/autoskill/app/autoskill/replay/api.mjs';
import * as runner from '../skills/autoskill/app/autoskill/runner.mjs';

const EVIDENCE = [];
const REQ = 'REQ-API-REVIEW';
const ORDER = ['Z-login', 'Y-create', 'X-read', 'W-update', 'V-confirm', 'B-delete', 'A-absent'];
const INPUT_A = {
  payload: { quantity: 2, enabled: true, optional: null, labels: ['blue'] },
  updated_payload: { quantity: 3, enabled: false, optional: 'checked', labels: [] },
};
const INPUT_B = {
  payload: { quantity: 5, enabled: false, optional: 'different', labels: ['red'] },
  updated_payload: { quantity: 8, enabled: true, optional: null, labels: ['green'] },
};

function apiCase(identity, method, path, assertions, { dependencies = [], ...fields } = {}) {
  return {
    schema_version: '1.1.0',
    id: identity,
    kind: 'api',
    revision: 1,
    lifecycle: 'active',
    requirement_ids: [REQ],
    module: '本地记录生命周期',
    title: identity,
    priority: 'P1',
    preconditions: '使用本次登录和本次创建的记录',
    steps: ['执行本步业务操作并检查独立预期'],
    test_data: '独立审查合成数据',
    expected: '记录按明确输入创建、修改，清理后查不到',
    source: 'local-fixture-contract-v1',
    risk: method === 'GET' ? 'read' : method === 'DELETE' ? 'delete' : 'write',
    tags: [],
    extensions: {
      oracle: { source: 'requirement', requirement_ids: [REQ] },
      execution: { api_only: true },
      ...(dependencies.length ? { depends_on: [...dependencies] } : {}),
    },
    api_source: 'source-and-official-docs',
    source_ref: 'local-fixture-contract-v1',
    method,
    path,
    assertions: structuredClone(assertions),
    ...structuredClone(fields),
  };
}

function lifecycle(deleteStatus = 204) {
  const headers = { Cookie: 'session={{session_token}}; csrf={{csrf_token}}' };
  const login = apiCase(ORDER[0], 'POST', '/login', { status: 200, json_equals: { '/role': 'auditor' } }, { json: { user: 'reviewer' } });
  login.extensions.extract = { session_token: '/token', csrf_token: '/csrf' };
  const create = apiCase(ORDER[1], 'POST', '/records', {
    status: 201,
    json_equals: { '/name': 'record-{{RAND}}', '/payload': '{{payload}}', '/state': 'draft' },
  }, { dependencies: [ORDER[0]], headers, json: { name: 'record-{{RAND}}', payload: '{{payload}}' } });
  create.extensions.extract = { record_id: '/id' };
  const read = apiCase(ORDER[2], 'GET', '/records/{{record_id}}', {
    status: 200,
    json_equals: { '/name': 'record-{{RAND}}', '/payload': '{{payload}}', '/state': 'draft' },
  }, { dependencies: [ORDER[1]], headers });
  const update = apiCase(ORDER[3], 'PATCH', '/records/{{record_id}}', {
    status: 200,
    json_equals: { '/payload': '{{updated_payload}}', '/state': 'reviewed' },
  }, { dependencies: [ORDER[2]], headers, json: { payload: '{{updated_payload}}', state: 'reviewed' } });
  const confirm = apiCase(ORDER[4], 'GET', '/records/{{record_id}}', {
    status: 200,
    json_equals: { '/payload': '{{updated_payload}}', '/state': 'reviewed' },
  }, { dependencies: [ORDER[3]], headers });
  const del = apiCase(ORDER[5], 'DELETE', '/records/{{record_id}}', { status: deleteStatus }, { dependencies: [ORDER[4]], headers });
  del.extensions.postconditions = [ORDER[6]];
  const absent = apiCase(ORDER[6], 'GET', '/records', { status: 200, json_equals: { '/items': [] } }, {
    dependencies: [ORDER[5]],
    headers,
    params: { id: '{{record_id}}' },
  });
  return [login, create, read, update, confirm, del, absent];
}

async function startLifecycleServer() {
  const state = {
    records: new Map(),
    sessions: new Map(),
    serial: 0,
    loginCount: 0,
    deleteStatus: 204,
    retainOnDelete: false,
    events: [],
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: preserved tooling/test harness control flow
    req.on('end', () => {
      const reply = (status, value = null) => {
        const body = value === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value), 'utf8');
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
        res.end(body);
        state.events.push({ method: req.method, path: req.url, status });
      };
      const parseCookies = (raw) => {
        const out = {};
        for (const pair of String(raw || '').split(';')) {
          const eq = pair.indexOf('=');
          if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
        }
        return out;
      };
      const authenticated = () => {
        const cookies = parseCookies(req.headers.cookie);
        if (cookies.session && state.sessions.get(cookies.session) === cookies.csrf) return true;
        reply(401, { error: 'unauthenticated' });
        return false;
      };
      const bodyRaw = Buffer.concat(chunks).toString('utf8');
      const body = bodyRaw ? JSON.parse(bodyRaw) : {};
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'POST' && url.pathname === '/login') {
        if (JSON.stringify(body) !== JSON.stringify({ user: 'reviewer' })) {
          reply(400, { error: 'invalid_login' });
          return;
        }
        state.loginCount += 1;
        const token = `synthetic-session-${state.loginCount}`;
        const csrf = `synthetic-csrf-${state.loginCount}`;
        state.sessions.set(token, csrf);
        reply(200, { token, csrf, role: 'auditor' });
        return;
      }
      if (!authenticated()) return;
      if (req.method === 'POST') {
        if (url.pathname !== '/records' || !body.payload || typeof body.payload !== 'object') {
          reply(400, { error: 'invalid_record' });
          return;
        }
        state.serial += 1;
        const rec = { id: state.serial, name: body.name, payload: body.payload, state: 'draft' };
        state.records.set(rec.id, rec);
        reply(201, rec);
        return;
      }
      if (req.method === 'GET') {
        if (url.pathname === '/records') {
          const id = Number(url.searchParams.get('id'));
          reply(200, { items: state.records.has(id) ? [state.records.get(id)] : [] });
          return;
        }
        const id = Number(url.pathname.split('/').pop());
        if (state.records.has(id)) reply(200, state.records.get(id));
        else reply(404, { error: 'not_found' });
        return;
      }
      if (req.method === 'PATCH') {
        const id = Number(url.pathname.split('/').pop());
        if (!state.records.has(id)) {
          reply(404, { error: 'not_found' });
          return;
        }
        Object.assign(state.records.get(id), body);
        reply(200, state.records.get(id));
        return;
      }
      if (req.method === 'DELETE') {
        const id = Number(url.pathname.split('/').pop());
        if (!state.retainOnDelete) state.records.delete(id);
        reply(state.deleteStatus);
        return;
      }
      reply(404, { error: 'not_found' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    state,
    close: () => new Promise((r) => { server.close(r); server.closeIdleConnections?.(); }),
  };
}

function attemptTimings(rows) {
  const timings = [];
  for (const row of Object.values(rows)) {
    const detail = JSON.parse(row.detail);
    for (const ref of detail.attempts || []) {
      const receipt = JSON.parse(readFileSync(dataRefs.resolve(ref.path), 'utf8'));
      timings.push({
        id: receipt.id,
        case_id: receipt.case_id,
        run_id: receipt.run_id,
        kind: receipt.kind,
        state: receipt.state,
        started_at: receipt.started_at,
        finished_at: receipt.finished_at,
      });
    }
  }
  return timings.sort((a, b) => (a.started_at !== b.started_at ? a.started_at.localeCompare(b.started_at) : a.id.localeCompare(b.id)));
}

function assertLifecycleExecutionOrder(rows, events) {
  assert.deepEqual(new Set(Object.keys(rows)), new Set(ORDER));
  assert.equal(events.length, 7);
  const resourcePath = events[2].path;
  assert.match(resourcePath, /^\/records\/[1-9][0-9]*$/);
  const id = resourcePath.split('/').pop();
  assert.deepEqual(
    events.map((e) => [e.method, e.path]),
    [
      ['POST', '/login'],
      ['POST', '/records'],
      ['GET', resourcePath],
      ['PATCH', resourcePath],
      ['GET', resourcePath],
      ['DELETE', resourcePath],
      ['GET', `/records?id=${id}`],
    ],
  );
  const timings = attemptTimings(rows);
  const deletion = timings.find((i) => i.case_id === ORDER[5] && i.kind === 'case');
  const absence = timings.find((i) => i.case_id === ORDER[6] && i.kind === 'case');
  const derived = timings.find((i) => i.case_id === ORDER[5] && i.kind === 'postcondition');
  assert.ok(deletion.finished_at <= absence.started_at);
  assert.ok(absence.finished_at <= derived.started_at);
  assert.ok([deletion, absence, derived].every((i) => i.state === 'completed'));
}

async function withWorkspace(fn) {
  const ws = mkdtempSync(join(tmpdir(), 'autoskill-api-review-'));
  const keys = ['AUTOSKILL_WORKSPACE', 'AUTOSKILL_HEADED', 'AUTOSKILL_CASE_SKILL', 'AUTOSKILL_SESSION', 'NO_PROXY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.AUTOSKILL_WORKSPACE = ws;
  process.env.AUTOSKILL_HEADED = '0';
  process.env.AUTOSKILL_CASE_SKILL = join(ws, 'case-plan');
  process.env.AUTOSKILL_SESSION = 'api-independent-review';
  process.env.NO_PROXY = '127.0.0.1,localhost';
  try {
    database.init(ws);
    return await fn(ws);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(ws, { recursive: true, force: true });
  }
}

export async function runAll() {
  const pid = 'api-independent-review';
  const createProj = (url = 'http://127.0.0.1:17891') => {
    projects.createProject('独立接口审查', url, '', pid);
    projects.syncRequirementRecords(pid, [{
      id: REQ,
      module: '记录',
      title: '本次记录完整生命周期',
      source: 'local-fixture-contract-v1',
    }]);
  };

  const tests = [
    ['cookie_templates_validate_and_save_without_literal_tokens', async () => {
      await withWorkspace(() => {
        createProj();
        const defs = lifecycle().slice(0, 2);
        for (const c of defs) assert.deepEqual(store.credentialErrors(c), []);
        assert.equal(api.fill(defs[1].headers, { session_token: 'mock-fresh-token', csrf_token: 'mock-fresh-csrf' }).Cookie, 'session=mock-fresh-token; csrf=mock-fresh-csrf');
        projects.saveCases(pid, defs, { expectedHashes: Object.fromEntries(defs.map((c) => [c.id, null])) });
        assert.deepEqual(projects.cases(pid), defs);
        for (const cookie of ['session=literal', 'session={{session_token}}; csrf=literal']) {
          assert.ok(store.credentialErrors({ headers: { Cookie: cookie } }).length > 0);
        }
      });
    }],
    ['compiler_correlates_json_token_used_as_cookie', async () => {
      await withWorkspace(() => {
        createProj();
        const compiler = new Compiler(pid, { secrets: [] }, null, null);
        const login = {
          method: 'POST',
          path: '/login',
          params: {},
          headers: { 'content-type': 'application/json' },
          json: { user: 'reviewer' },
          form: null,
          body_note: '',
          status: 200,
          mime: 'application/json',
          response: { token: 'mock-captured-token', role: 'auditor' },
          cookies: {},
        };
        compiler.addBusiness(login, '独立审查', {});
        compiler.addBusiness({
          ...login,
          method: 'GET',
          path: '/records',
          json: null,
          headers: { cookie: 'session=mock-captured-token' },
          response: { items: [] },
        }, '独立审查', {});
        const [producer, consumer] = compiler.cases;
        assert.ok((consumer.extensions.depends_on || []).includes(producer.id));
        const tokenName = Object.entries(producer.extensions.extract || {}).find(([, ptr]) => ptr === '/token')?.[0];
        assert.ok(tokenName);
        assert.equal(api.fill(consumer.headers, { [tokenName]: 'mock-fresh-token' }).Cookie, 'session=mock-fresh-token');
        assert.equal(JSON.stringify(compiler.cases).includes('mock-captured-token'), false);
        assert.deepEqual(store.credentialErrors(consumer), []);
      });
    }],
    ['status_201_alone_has_no_complete_business_verification', () => {
      const c = apiCase('status-only', 'DELETE', '/records/1', { status: 201 });
      const outcome = { status: 'Pass', category: '', assertions: [{ name: '状态码', passed: true, expected: 201, actual: 201 }] };
      assert.equal(runner.verification(c, outcome).business_status, 'Unverified');
    }],
    ['real_lifecycle_publishes_and_reuses_same_order', async () => {
      await withWorkspace(async () => {
        const srv = await startLifecycleServer();
        try {
          createProj(`http://127.0.0.1:${srv.port}`);
          const cases = lifecycle();
          const prepared = await runner.create(pid, cases.map((c) => c.id), 'playwright', {
            candidateCases: cases,
            candidateAuth: { api_case: ORDER[0] },
            apiOnly: true,
            inputs: INPUT_A,
            headed: false,
          });
          await runner.execute(prepared.id);
          const run = database.one('SELECT * FROM runs WHERE id = ?', [prepared.id]);
          const rows = Object.fromEntries(database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id]).map((r) => [r.case_id, r]));
          assert.equal(run.status, 'Pass');
          assertLifecycleExecutionOrder(rows, srv.state.events);
          assert.equal(srv.state.records.size, 0);
          assert.ok(Object.values(rows).every((r) => executionInputs.resultEvidence(run, r)));

          const receipt = candidatePublication.publish(pid, cases, [run.id], {
            repetitions: 1,
            expectedHashes: Object.fromEntries(cases.map((c) => [c.id, null])),
            recordingObservations: false,
          });
          assert.deepEqual(new Set(receipt.published_ids), new Set(ORDER));
          projects.setAuth(pid, { api_case: ORDER[0] });
          const reusedStart = srv.state.events.length;
          const reused = await runner.create(pid, null, 'playwright', { apiOnly: true, inputs: INPUT_B, headed: false });
          await runner.execute(reused.id);
          const reusedRun = database.one('SELECT * FROM runs WHERE id = ?', [reused.id]);
          const reusedRows = database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [reused.id]);
          assert.equal(reusedRun.status, 'Pass');
          assert.equal(reusedRows.length, ORDER.length);
          assertLifecycleExecutionOrder(
            Object.fromEntries(reusedRows.map((r) => [r.case_id, r])),
            srv.state.events.slice(reusedStart),
          );
          assert.equal(srv.state.loginCount, 2);
          assert.notEqual(run.input_hash, reusedRun.input_hash);
          EVIDENCE.push({ test: 'real_lifecycle_publishes_and_reuses_same_order', run_id: run.id, reused_run_id: reusedRun.id });
        } finally {
          await srv.close();
        }
      });
    }],
    ['delete_201_is_verified_by_declared_real_postcondition', async () => {
      await withWorkspace(async () => {
        const srv = await startLifecycleServer();
        try {
          srv.state.deleteStatus = 201;
          createProj(`http://127.0.0.1:${srv.port}`);
          const cases = lifecycle(201);
          const prep = await runner.create(pid, [ORDER[5]], 'playwright', {
            candidateCases: cases,
            candidateAuth: { api_case: ORDER[0] },
            apiOnly: true,
            inputs: INPUT_A,
            headed: false,
          });
          await runner.execute(prep.id);
          const run = database.one('SELECT * FROM runs WHERE id = ?', [prep.id]);
          const rows = Object.fromEntries(database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [run.id]).map((r) => [r.case_id, r]));
          assertLifecycleExecutionOrder(rows, srv.state.events);
          assert.equal(run.status, 'Pass');
        } finally {
          await srv.close();
        }
      });
    }],
    ['delete_success_response_with_failed_absence_is_not_published', async () => {
      await withWorkspace(async () => {
        const srv = await startLifecycleServer();
        try {
          srv.state.retainOnDelete = true;
          createProj(`http://127.0.0.1:${srv.port}`);
          const cases = lifecycle();
          const prep = await runner.create(pid, cases.map((c) => c.id), 'playwright', {
            candidateCases: cases,
            candidateAuth: { api_case: ORDER[0] },
            apiOnly: true,
            inputs: INPUT_A,
            headed: false,
          });
          await runner.execute(prep.id);
          const rows = Object.fromEntries(database.rows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [prep.id]).map((r) => [r.case_id, r]));
          assert.equal(rows[ORDER[6]].status, 'Fail');
          const receipt = candidatePublication.publish(pid, cases, [prep.id], {
            repetitions: 1,
            expectedHashes: Object.fromEntries(cases.map((c) => [c.id, null])),
            recordingObservations: false,
          });
          assert.equal(receipt.published_ids.includes(ORDER[5]), false);
          assert.equal(receipt.published_ids.includes(ORDER[6]), false);
        } finally {
          await srv.close();
        }
      });
    }],
    ['postcondition_requires_independent_oracle_and_action_dependency', async () => {
      await withWorkspace(async () => {
        createProj();
        const mutators = [
          (c) => { c.at(-1).extensions.oracle = { source: 'observation' }; },
          (c) => { c.at(-1).extensions.depends_on = [ORDER[1]]; },
          (c) => { c.at(-2).extensions.postconditions = ['missing-check']; },
          (c) => { c.at(-2).extensions.postconditions = []; },
        ];
        for (const mutate of mutators) {
          const cases = lifecycle();
          mutate(cases);
          await assert.rejects(() => runner.prepare(pid, [ORDER[5]], 'playwright', {
            candidateCases: cases,
            apiOnly: true,
            inputs: INPUT_A,
          }));
        }
      });
    }],
  ];

  const failures = [];
  const errors = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
    } catch (err) {
      failures.push({ test: name, traceback: err?.stack || String(err) });
    }
  }
  return {
    tests_run: tests.length,
    ok: !failures.length && !errors.length,
    failures,
    errors,
    skipped: [],
    executions: EVIDENCE,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  let jsonOutput = null;
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] === '--json-output') jsonOutput = resolve(process.argv[++i]);
  }
  const summary = await runAll();
  if (jsonOutput) {
    mkdirSync(dirname(jsonOutput), { recursive: true });
    writeFileSync(jsonOutput, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  process.exit(summary.ok ? 0 : 1);
}
