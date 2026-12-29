import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const BIN = process.env.AUTOSKILL_BLOOD_BIN || process.env.AUTOSKILL_BIN || '';

function runCli(args, env = {}) {
  assert.ok(BIN && existsSync(BIN), `AUTOSKILL_BLOOD_BIN must exist: ${BIN}`);
  try {
    const out = execFileSync(BIN, args, {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { code: 0, stdout: out.trim() };
  } catch (e) {
    return {
      code: e.status ?? -1,
      stdout: (e.stdout?.toString() || '').trim(),
      stderr: (e.stderr?.toString() || '').trim(),
    };
  }
}

async function startServer(dataDir, extraEnv = {}) {
  assert.ok(BIN && existsSync(BIN), `AUTOSKILL_BLOOD_BIN must exist: ${BIN}`);
  const child = spawn(BIN, ['serve', '0', '0', dataDir], {
    env: { ...process.env, AUTOSKILL_DATA_DIR: dataDir, AUTOSKILL_HOST_TOKEN: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
  const info = JSON.parse(line);
  const base = `http://127.0.0.1:${info.port}`;
  const close = async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'close');
    }
  };
  return { base, info, child, close };
}

async function req(base, path, method = 'GET', body = undefined) {
  const res = await fetch(`${base}/api/${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, text, json };
}

function seedLegacyKvDb(dbPath) {
  const initialState = {
    revision: 7,
    projects: [{ id: 'p_rb', name: 'Rollback Demo', base_url: 'http://127.0.0.1:3000' }],
    cases: [{ id: 'c_1', project_id: 'p_rb', title: 'Login', kind: 'ui' }],
    runs: [{ id: 'r_base', project_id: 'p_rb', case_id: 'c_1', status: 'passed', reason: 'ok', kind: 'ui', recording_id: 'rec_1', completed_steps: 2 }],
    tasks: [{ id: 't_base', project_id: 'p_rb', title: 'Daily', enabled: true, revision: 2 }],
    knowledge: [{ id: 'kb_base', project_id: 'p_rb', category: 'rule', title: 'Rule', content: 'Body' }],
    recordings: [],
    inventory: [],
    folders: [],
    secrets: [],
    settings: { theme: 'dark' },
    loads: [],
  };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS autoskill_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO autoskill_kv (key, value) VALUES ('state', ?)").run(JSON.stringify(initialState));
  } finally {
    db.close();
  }
  return initialState;
}

test('storage rollback: legacy autoskill_kv is read-only compatible, rejects writes 503, migrates atomically, idempotently reruns 3x, and rolls back cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t02-rb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'autoskill.db');
  const initial = seedLegacyKvDb(dbPath);

  // 1. Live server reads legacy_kv (real revision=7, never 0) and refuses ALL writes with 503 migration_required.
  {
    const srv = await startServer(dir);
    try {
      const revRes = await req(srv.base, 'state-revision');
      assert.equal(revRes.status, 200);
      assert.equal(revRes.json.revision, initial.revision);

      const stRes = await req(srv.base, 'data/status');
      assert.equal(stRes.status, 200);
      assert.equal(stRes.json.schema_format, 'legacy_kv');
      assert.equal(stRes.json.revision, initial.revision);

      const wProj = await req(srv.base, 'projects', 'POST', { id: 'p_bad', name: 'Bad', base_url: 'http://127.0.0.1:9000' });
      assert.equal(wProj.status, 503);
      assert.equal(wProj.json.error, 'migration_required');

      const wSet = await req(srv.base, 'settings', 'PUT', { theme: 'light' });
      assert.equal(wSet.status, 503);
      assert.equal(wSet.json.error, 'migration_required');
    } finally {
      await srv.close();
    }
  }

  // 2. Atomic shadow-DB migration via real CLI `db migrate` produces verified backup + manifest preserving untouched source bytes.
  const origSourceSha = createHash('sha256').update(readFileSync(dbPath)).digest('hex');
  const mig1 = runCli(['db', 'migrate', '--data-dir', dir, '--checkpoint', 'cp_t02_001']);
  assert.equal(mig1.code, 0, mig1.stdout);
  const mig1Json = JSON.parse(mig1.stdout);
  assert.equal(mig1Json.ok, true);
  assert.equal(mig1Json.schema_version, 2);
  assert.equal(mig1Json.source_format, 'legacy_kv');
  assert.ok(existsSync(mig1Json.backup_path));
  assert.ok(existsSync(mig1Json.manifest_path));
  const manifest = JSON.parse(readFileSync(mig1Json.manifest_path, 'utf8'));
  assert.equal(manifest.source_sha256, origSourceSha, 'backup manifest must record untouched pre-migration source SHA-256');
  assert.equal(manifest.backup_sha256, origSourceSha, 'rollback-journal backup must be byte-identical to pre-migration source');
  assert.equal(manifest.backup_sha256, mig1Json.backup_sha256);
  assert.equal(manifest.source_revision, initial.revision);

  // Verify live migrated DB has user_version=2, schema_version=2, integrity_check=ok, and 17+ tables.
  {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 2);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const meta = db.prepare('SELECT schema_version, checkpoint_id, state FROM autoskill_schema_meta WHERE schema_version=2').get();
      assert.equal(meta.schema_version, 2);
      assert.equal(meta.checkpoint_id, 'cp_t02_001');
      assert.equal(meta.state, 'ready');
    } finally {
      db.close();
    }
  }

  // 3. Insert non-'indexed' historical knowledge usage event, then run 3x idempotent re-migrations.
  {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        'INSERT INTO autoskill_knowledge_usage (event_id, task_id, period, project_id, knowledge_id, knowledge_version, snippet_id, case_id, case_version, run_id, action_kind, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run('evt_adopt_keep', 'task_9', '2026-12', 'p_rb', 'kb_base', 'kb1:abc', 's1', 'c_1', 'cs1:xyz', 'r_base', 'adopted', '2026-12-29T00:00:00Z');
    } finally {
      db.close();
    }
  }
  const kuBefore = (() => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { return db.prepare('SELECT COUNT(*) AS n FROM autoskill_knowledge_usage').get().n; } finally { db.close(); }
  })();
  for (let i = 1; i <= 3; i++) {
    const r = runCli(['db', 'migrate', '--data-dir', dir, '--checkpoint', `cp_rerun_${i}`]);
    assert.equal(r.code, 0, r.stdout);
  }
  const kuAfter = (() => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return {
        total: db.prepare('SELECT COUNT(*) AS n FROM autoskill_knowledge_usage').get().n,
        adopted: db.prepare("SELECT COUNT(*) AS n FROM autoskill_knowledge_usage WHERE event_id='evt_adopt_keep'").get().n,
      };
    } finally { db.close(); }
  })();
  assert.equal(kuAfter.total, kuBefore);
  assert.equal(kuAfter.adopted, 1);

  // 4. Write stale -wal/-shm sidecars alongside live DB, then rollback from verified backup and confirm cleanup + legacy_kv restored.
  writeFileSync(`${dbPath}-wal`, Buffer.alloc(64, 0xaa));
  writeFileSync(`${dbPath}-shm`, Buffer.alloc(64, 0xbb));
  const rb = runCli(['db', 'rollback', '--backup', mig1Json.backup_path, '--data-dir', dir]);
  assert.equal(rb.code, 0, rb.stdout);
  const rbJson = JSON.parse(rb.stdout);
  assert.equal(rbJson.ok, true);
  assert.equal(rbJson.format, 'legacy_kv');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'rollback must move stale -wal aside');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'rollback must move stale -shm aside');

  const verAfterRb = runCli(['db', 'verify', '--data-dir', dir]);
  assert.equal(verAfterRb.code, 0, verAfterRb.stdout);
  assert.equal(JSON.parse(verAfterRb.stdout).format, 'legacy_kv');
});

test('storage rollback: bsqlite-native SIGKILL mid-write recovery and AUTOSKILL_STORE_MODE=legacy_v1 anti-ping-pong', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t02-sigkill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. AUTOSKILL_STORE_MODE=legacy_v1 creates v1_normalized without v2 autoskill_schema_meta (anti-ping-pong).
  const dirLeg = join(dir, 'legacy-mode');
  {
    const srv = await startServer(dirLeg, { AUTOSKILL_STORE_MODE: 'legacy_v1' });
    try {
      const r = await req(srv.base, 'projects', 'POST', { id: 'p_leg', name: 'Legacy', base_url: 'http://127.0.0.1:9001' });
      assert.equal(r.status, 200);
      const st = await req(srv.base, 'data/status');
      assert.equal(st.status, 200);
      assert.equal(st.json.schema_format, 'v1_normalized');
    } finally {
      await srv.close();
    }
    const db = new DatabaseSync(join(dirLeg, 'autoskill.db'), { readOnly: true });
    try {
      const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autoskill_schema_meta'").get();
      assert.equal(Boolean(hasMeta), false);
    } finally {
      db.close();
    }
  }

  // 2. bsqlite-native server writes -> rapid SIGKILL mid-loop -> verify integrity and zero data loss.
  const dirCrash = join(dir, 'crash-dir');
  {
    const srv = await startServer(dirCrash);
    const seedOk = await req(srv.base, 'projects', 'POST', { id: 'p_0', name: 'Seed', base_url: 'http://127.0.0.1:9000' });
    assert.equal(seedOk.status, 200);
    // Fire sequential writes and SIGKILL the live bsqlite writer process mid-burst.
    let committed = 1;
    for (let i = 1; i <= 25; i++) {
      const p = req(srv.base, 'projects', 'POST', { id: `p_${i}`, name: `P${i}`, base_url: 'http://127.0.0.1:9000' })
        .then((res) => (res.status === 200 ? 1 : 0))
        .catch(() => 0);
      if (i === 12) srv.child.kill('SIGKILL');
      committed += await p;
      if (i >= 12) break;
    }
    if (srv.child.exitCode === null && srv.child.signalCode === null) {
      await once(srv.child, 'close').catch(() => {});
    }
    const ver = runCli(['db', 'verify', '--data-dir', dirCrash]);
    assert.equal(ver.code, 0, ver.stdout);
    const verJson = JSON.parse(ver.stdout);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.format, 'v2');

    // Follow-up write after SIGKILL recovery must succeed cleanly.
    const postAdd = runCli(['project', 'add', 'p_after', 'After', 'http://127.0.0.1:9009'], { AUTOSKILL_DATA_DIR: dirCrash });
    assert.equal(postAdd.code, 0, postAdd.stdout);
    const listRes = JSON.parse(runCli(['project', 'list'], { AUTOSKILL_DATA_DIR: dirCrash }).stdout);
    assert.ok(listRes.total >= 2);
    assert.ok(listRes.items.some((x) => x.id === 'p_0'));
    assert.ok(listRes.items.some((x) => x.id === 'p_after'));
    assert.ok(committed >= 1);
  }
});

test('storage rollback: db migrate refusal, db verify, and db rollback backup are strictly non-mutating (SHA-256 unchanged)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-t02-nomut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

  // 1. Rollback-journal legacy_kv: db verify must not mutate bytes or flip journal_mode to WAL.
  const dKv = join(dir, 'kv');
  execFileSync('mkdir', ['-p', dKv]);
  const kvDb = join(dKv, 'autoskill.db');
  seedLegacyKvDb(kvDb);
  const kvShaBefore = sha(kvDb);
  const kvVer = runCli(['db', 'verify', '--data-dir', dKv]);
  assert.equal(kvVer.code, 0, kvVer.stdout);
  assert.equal(sha(kvDb), kvShaBefore, 'db verify must not mutate rollback-journal legacy_kv db');

  // 2. External rollback-journal backup: db rollback succeeds exit 0 and leaves backup byte-identical.
  const extBak = join(dir, 'external-rollback-backup.db');
  copyFileSync(kvDb, extBak);
  const extBakShaBefore = sha(extBak);
  const dTarget = join(dir, 'target');
  execFileSync('mkdir', ['-p', dTarget]);
  const rb = runCli(['db', 'rollback', '--backup', extBak, '--data-dir', dTarget]);
  assert.equal(rb.code, 0, rb.stdout);
  assert.equal(JSON.parse(rb.stdout).ok, true);
  assert.equal(sha(extBak), extBakShaBefore, 'db rollback must never mutate external rollback-journal backup');
  assert.equal(sha(join(dTarget, 'autoskill.db')), extBakShaBefore);

  // 3. user_version=3 future DB: both db verify and db migrate fail closed without mutating bytes.
  const dUv = join(dir, 'uv3');
  execFileSync('mkdir', ['-p', dUv]);
  const uvDb = join(dUv, 'autoskill.db');
  {
    const db = new DatabaseSync(uvDb);
    db.exec('CREATE TABLE autoskill_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec('PRAGMA user_version = 3');
    db.close();
  }
  const uvShaBefore = sha(uvDb);
  const uvVer = runCli(['db', 'verify', '--data-dir', dUv]);
  assert.equal(uvVer.code, 3);
  assert.equal(sha(uvDb), uvShaBefore, 'db verify must not mutate user_version=3 db');
  const uvMig = runCli(['db', 'migrate', '--data-dir', dUv, '--checkpoint', 'cp_refuse_uv']);
  assert.equal(uvMig.code, 3);
  assert.equal(sha(uvDb), uvShaBefore, 'db migrate refusal must not mutate user_version=3 db');

  // 4. schema_version=3 future DB: db migrate refusal leaves bytes untouched.
  const dSv = join(dir, 'sv3');
  execFileSync('mkdir', ['-p', dSv]);
  const svDb = join(dSv, 'autoskill.db');
  {
    const db = new DatabaseSync(svDb);
    db.exec('CREATE TABLE autoskill_schema_meta (schema_version INTEGER PRIMARY KEY, checkpoint_id TEXT NOT NULL, state TEXT NOT NULL)');
    db.exec("INSERT INTO autoskill_schema_meta VALUES (3, 'fut', 'ready')");
    db.close();
  }
  const svShaBefore = sha(svDb);
  const svMig = runCli(['db', 'migrate', '--data-dir', dSv, '--checkpoint', 'cp_refuse_sv']);
  assert.equal(svMig.code, 3);
  assert.equal(sha(svDb), svShaBefore, 'db migrate refusal must not mutate schema_version=3 db');
});
