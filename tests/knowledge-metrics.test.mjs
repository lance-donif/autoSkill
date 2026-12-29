import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, openSync, closeSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const BIN = resolve(process.env.AUTOSKILL_BLOOD_BIN || 'autoskill-blood');
const PERIOD = '2026-12';

async function startServe(dir, extraEnv = {}) {
  const child = spawn(BIN, ['serve', '0', '0', dir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dir, AUTOSKILL_HOST_TOKEN: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
  const { port } = JSON.parse(line);
  const base = `http://127.0.0.1:${port}`;
  async function api(method, path, body, expectedStatus = 200, headers = {}) {
    const res = await fetch(`${base}/api/${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    assert.equal(res.status, expectedStatus, `${method} /api/${path} -> ${res.status}: ${text.slice(0, 240)}`);
    return data;
  }
  async function stop() {
    if (child.exitCode === null && child.pid) {
      child.kill();
      await once(child, 'close');
    }
  }
  return { api, stop, base };
}

function runCliAsync(dir, args, extraEnv = {}) {
  return new Promise((resolveP, rejectP) => {
    const child = spawn(BIN, args, {
      env: { ...process.env, AUTOSKILL_DATA_DIR: dir, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', rejectP);
    child.on('close', code => {
      if (code !== 0) rejectP(new Error(`cli exited ${code}: ${stdout} ${stderr}`));
      else resolveP(JSON.parse(stdout.trim()));
    });
  });
}

test('T06-R1: boundary checks, lock-free reads under held .kb.lock, and rollback switch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t06-r1-'));
  const srv = await startServe(dir);
  t.after(async () => { await srv.stop(); rmSync(dir, { recursive: true, force: true }); });

  await srv.api('POST', 'projects', { id: 'p1', name: 'P1', base_url: 'http://127.0.0.1:19991' });
  await srv.api('GET', 'projects/missing/knowledge/metrics?period=2026-12', undefined, 404);
  await srv.api('GET', 'projects/p1/knowledge/metrics?period=2026-13', undefined, 400);
  await srv.api('GET', 'projects/p1/knowledge/metrics?period=bad', undefined, 400);
  await srv.api('GET', 'projects/p1/knowledge/metrics?period=2026-12', undefined, 403, { Origin: 'https://evil.example' });

  // Hold an exclusive flock on `.kb.lock` externally; metrics HTTP & CLI MUST NOT block or return 409 kb_busy.
  const lockPath = join(dir, '.kb.lock');
  const fd = openSync(lockPath, 'a+');
  try {
    execFileSync('python3', ['-c', `
import fcntl, json, subprocess, urllib.request, sys
fd = open(sys.argv[1], 'a+')
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
try:
    with urllib.request.urlopen(sys.argv[2], timeout=5) as r:
        assert r.status == 200
        body = json.loads(r.read().decode())
        assert body['status'] == 'unknown'
    out = subprocess.check_output([sys.argv[3], 'kb', 'metrics', 'p1', '--period', '2026-12'], env={**dict(__import__('os').environ), 'AUTOSKILL_DATA_DIR': sys.argv[4]}, timeout=5)
    assert json.loads(out.decode())['status'] == 'unknown'
finally:
    fcntl.flock(fd, fcntl.LOCK_UN)
    fd.close()
`, lockPath, `${srv.base}/api/projects/p1/knowledge/metrics?period=2026-12`, BIN, dir], { timeout: 15000 });
  } finally {
    closeSync(fd);
  }

  // Rollback switch AUTOSKILL_KNOWLEDGE_METRICS_MODE=off returns 503.
  const srvOff = await startServe(dir, { AUTOSKILL_KNOWLEDGE_METRICS_MODE: 'off' });
  try {
    const dis = await srvOff.api('GET', 'projects/p1/knowledge/metrics?period=2026-12', undefined, 503);
    assert.equal(dis.status, 'disabled');
  } finally {
    await srvOff.stop();
  }
});

test('T06-R2/R3/R4: 4-task funnel, anti-gaming hit, retry idempotence, and ghost adoption rejection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t06-r2-'));
  const srv = await startServe(dir);
  t.after(async () => { await srv.stop(); rmSync(dir, { recursive: true, force: true }); });

  await srv.api('POST', 'projects', { id: 'p', name: 'P', base_url: 'http://127.0.0.1:19992' });
  await srv.api('POST', 'knowledge/upsert', {
    id: 'ex-qty',
    project_id: 'p',
    category: 'design-example',
    title: 'qty example',
    content: '{"field":"qty","value":5}',
  });
  await srv.api('POST', 'knowledge/upsert', {
    id: 'note-qty',
    project_id: 'p',
    category: 'note',
    title: 'unrelated note',
    content: 'qty text unrelated UNREL_NOTE_ONLY',
  });

  // Unrelated non-empty query MUST NOT inflate `hit` count!
  const inf = await srv.api('POST', 'projects/p/design/generate', {
    design_task_id: 'dt-no-hit',
    period: PERIOD,
    query: 'UNREL_NOTE_ONLY',
    int_spec: { field: 'age', min: 1, max: 100, rule_source: 'R', accept: 'ok', reject: 'bad' },
  });
  assert.equal(inf.knowledge_events.retrieved, 1);
  assert.equal(inf.knowledge_events.hit, 0);

  // Zero-hit task MUST still be recorded in autoskill_design_tasks.
  await srv.api('POST', 'projects/p/design/generate', {
    design_task_id: 'dt-zero',
    period: PERIOD,
    query: 'NO_MATCH_ZZZZ',
    int_spec: { field: 'age', min: 1, max: 100, rule_source: 'R', accept: 'ok', reject: 'bad' },
  });

  // Retry storm with omitted design_task_id produces deterministic task ID (no wall.ns).
  const autoReq = { period: PERIOD, query: 'qty', int_spec: { field: 'qty', min: 1, max: 10, rule_source: 'R', accept: 'ok', reject: 'bad' } };
  const a1 = await srv.api('POST', 'projects/p/design/generate', autoReq);
  const a2 = await srv.api('POST', 'projects/p/design/generate', autoReq);
  assert.equal(a1.design_task_id, a2.design_task_id);
  const hitRef = a1.knowledge_refs.find(r => r.knowledge_id === 'ex-qty');
  assert.ok(hitRef);

  // Ghost adoption MUST be rejected (422) and roll back case save atomically!
  const badSave = await srv.api('POST', 'cases', {
    id: 'c-ghost',
    project_id: 'p',
    title: 'Ghost',
    kind: 'api',
    api: { method: 'GET', url: '/ping', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: 'dt-no-hit',
    period: PERIOD,
    knowledge_refs: [{ knowledge_id: 'ex-qty', knowledge_version: 'kb1:fake', snippet_id: 'snip_fake' }],
  }, 422);
  assert.equal(badSave.error, 'adoption_without_hit_snippet');
  const casesAfterReject = await srv.api('GET', 'cases?project_id=p');
  assert.equal(casesAfterReject.total, 0);

  // Valid adoption with omitted period anchors to MIN(period) = 2026-12.
  await srv.api('POST', 'cases', {
    id: 'c-ok',
    project_id: 'p',
    title: 'Valid qty 5',
    kind: 'api',
    api: { method: 'GET', url: '/health', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: a1.design_task_id,
    knowledge_refs: [{
      knowledge_id: hitRef.knowledge_id,
      knowledge_version: hitRef.knowledge_version,
      snippet_id: hitRef.snippet_id,
    }],
  });

  // Unchanged PUT carrying adoption refs still succeeds cleanly & idempotently.
  await srv.api('PUT', 'projects/p/cases/c-ok', {
    id: 'c-ok',
    project_id: 'p',
    title: 'Valid qty 5',
    kind: 'api',
    api: { method: 'GET', url: '/health', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: a1.design_task_id,
    period: PERIOD,
    knowledge_refs: [{
      knowledge_id: hitRef.knowledge_id,
      knowledge_version: hitRef.knowledge_version,
      snippet_id: hitRef.snippet_id,
    }],
  });

  const m = await srv.api('GET', `projects/p/knowledge/metrics?period=${PERIOD}`);
  assert.equal(m.status, 'ok');
  assert.equal(m.counts.design_tasks, 3);
  assert.equal(m.counts.retrieved_tasks, 2);
  assert.equal(m.counts.hit_tasks, 1);
  assert.equal(m.counts.adopted_tasks, 1);
});

test('T06-R5/R6: live HTTP replay links executed+run_status, deletes warn without loss, and tampered event halts reporting', async t => {
  const echo = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  const echoPort = echo.address().port;
  t.after(() => new Promise(resolve => echo.close(resolve)));

  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t06-r5-'));
  const srv = await startServe(dir);
  t.after(async () => { await srv.stop(); rmSync(dir, { recursive: true, force: true }); });

  await srv.api('POST', 'projects', { id: 'p', name: 'ReplayProj', base_url: `http://127.0.0.1:${echoPort}` });
  await srv.api('POST', 'knowledge/upsert', {
    id: 'ex-limit',
    project_id: 'p',
    category: 'design-example',
    title: 'limit example',
    content: '{"field":"limit","value":20}',
  });

  const d = await srv.api('POST', 'projects/p/design/generate', {
    design_task_id: 'dt-rep-1',
    period: PERIOD,
    query: 'limit',
    int_spec: { field: 'limit', min: 1, max: 100, rule_source: 'R', accept: 'ok', reject: 'bad' },
  });
  const ref = d.knowledge_refs.find(r => r.knowledge_id === 'ex-limit');
  assert.ok(ref);

  await srv.api('POST', 'cases', {
    id: 'c-rep',
    project_id: 'p',
    title: 'Limit 20 replay',
    kind: 'api',
    api: { method: 'GET', url: '/health', expect_status: 200, expect_contains: ['ok'] },
    design_task_id: 'dt-rep-1',
    period: PERIOD,
    knowledge_refs: [{ knowledge_id: ref.knowledge_id, knowledge_version: ref.knowledge_version, snippet_id: ref.snippet_id }],
  });

  // Real CLI replay against live local HTTP echo server -> links 'executed' with run_status='passed'.
  const rep = await runCliAsync(dir, ['replay', 'p', 'c-rep', 'run-t06-live-1']);
  assert.equal(rep.status, 'passed');

  const m1 = await srv.api('GET', `projects/p/knowledge/metrics?period=${PERIOD}`);
  assert.equal(m1.status, 'ok');
  assert.equal(m1.counts.executed_tasks, 1);
  assert.equal(m1.execution_linkage_rate.numerator, 1);
  assert.equal(m1.execution_linkage_rate.denominator, 1);
  assert.equal(m1.run_outcomes.passed, 1);
  assert.equal(m1.reconciliation.linked_runs, 1);

  // Delete case & KB doc -> historical counts preserved with non-halting reconciliation warnings!
  await srv.api('DELETE', 'cases?project_id=p', { id: 'c-rep' });
  await srv.api('DELETE', 'knowledge', { id: 'ex-limit', project_id: 'p' });
  const mDel = await srv.api('GET', `projects/p/knowledge/metrics?period=${PERIOD}&recompute=1`);
  assert.equal(mDel.status, 'ok');
  assert.equal(mDel.source, 'recomputed_from_events');
  assert.equal(mDel.counts.adopted_tasks, 1);
  assert.equal(mDel.counts.executed_tasks, 1);
  assert.equal(mDel.reconciliation.deleted_adopted_cases, 1);
  assert.equal(mDel.reconciliation.deleted_knowledge_refs, 1);
  assert.equal(mDel.reconciliation.event_set_digest, m1.reconciliation.event_set_digest);

  // Inject a ghost adopted row directly in SQLite -> metrics MUST halt with 409 anomaly_halted & null rates!
  const db = new DatabaseSync(join(dir, 'autoskill.db'));
  db.prepare(`INSERT INTO autoskill_knowledge_usage
    (event_id, task_id, period, project_id, knowledge_id, knowledge_version, snippet_id, case_id, case_version, run_id, action_kind, run_status, recorded_at)
    VALUES ('evt_tampered_ghost', 'dt-tamper', ?, 'p', 'ghost', 'kb1:g', 'snip_g', 'c_g', 'cs1:g', '', 'adopted', '', '2026-12-29T00:00:00Z')`).run(PERIOD);
  db.close();

  const halted = await srv.api('GET', `projects/p/knowledge/metrics?period=${PERIOD}&recompute=1`, undefined, 409);
  assert.equal(halted.ok, false);
  assert.equal(halted.status, 'anomaly_halted');
  assert.equal(halted.reconciliation.halted, true);
  assert.equal(halted.retrieval_rate.rate, null);
  assert.equal(halted.adoption_rate.rate, null);
  assert.ok(halted.anomalies.length >= 1);
});
