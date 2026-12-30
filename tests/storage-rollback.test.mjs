import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('storage rollback: greenfield schema v4 rejects legacy autoskill_kv fail-closed and preserves bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-v4-rb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'autoskill.db');
  seedLegacyKvDb(dbPath);
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const origSourceSha = sha(dbPath);

  // 1. Live server rejects legacy_kv writes fail-closed with 503.
  {
    const srv = await startServer(dir);
    try {
      const wProj = await req(srv.base, 'projects', 'POST', { id: 'p_bad', name: 'Bad', base_url: 'http://127.0.0.1:9000' });
      assert.equal(wProj.status, 503);

      const wSet = await req(srv.base, 'settings', 'PUT', { theme: 'light' });
      assert.equal(wSet.status, 503);
    } finally {
      await srv.close();
    }
  }

  // 2. db verify and db migrate fail closed (exit 3) on legacy_kv without mutating source bytes.
  const ver = runCli(['db', 'verify', '--data-dir', dir]);
  assert.equal(ver.code, 3, ver.stdout);
  assert.equal(JSON.parse(ver.stdout).error, 'unsupported_source_format');
  assert.equal(sha(dbPath), origSourceSha, 'db verify refusal must not mutate legacy_kv db');

  const mig = runCli(['db', 'migrate', '--data-dir', dir, '--checkpoint', 'cp_v4_refuse']);
  assert.equal(mig.code, 3, mig.stdout);
  assert.equal(JSON.parse(mig.stdout).error, 'unsupported_source_format');
  assert.equal(sha(dbPath), origSourceSha, 'db migrate refusal must not mutate legacy_kv db');
});

test('storage rollback: bsqlite-native schema v4 SIGKILL mid-write recovery and zero payload_json columns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-v4-sigkill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dirCrash = join(dir, 'crash-dir');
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
  assert.equal(verJson.format, 'v4');

  // Follow-up write after SIGKILL recovery must succeed cleanly (run before node:sqlite,
  // whose readOnly close leaves a 0-byte -shm sidecar that bsqlite v0.0.27 rejects on Windows).
  const postAdd = runCli(['project', 'add', 'p_after', 'After', 'http://127.0.0.1:9009'], { AUTOSKILL_DATA_DIR: dirCrash });
  assert.equal(postAdd.code, 0, postAdd.stdout);
  const listRes = JSON.parse(runCli(['project', 'list'], { AUTOSKILL_DATA_DIR: dirCrash }).stdout);
  assert.ok(listRes.total >= 2);
  assert.ok(listRes.items.some((x) => x.id === 'p_0'));
  assert.ok(listRes.items.some((x) => x.id === 'p_after'));
  assert.ok(committed >= 1);

  // Verify user_version=4, schema_version=4, integrity_check=ok, and zero payload_json columns.
  {
    const db = new DatabaseSync(join(dirCrash, 'autoskill.db'), { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 4);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      const meta = db.prepare('SELECT schema_version, state FROM autoskill_schema_meta WHERE schema_version=4').get();
      assert.equal(meta.schema_version, 4);
      assert.equal(meta.state, 'ready');
      for (const tbl of ['autoskill_projects', 'autoskill_cases', 'autoskill_runs', 'autoskill_tasks']) {
        const cols = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => String(c.name));
        assert.equal(cols.includes('payload_json'), false, `${tbl} must not have payload_json in v4`);
      }
    } finally {
      db.close();
    }
  }
});

test('storage rollback: db migrate refusal, db verify, and db rollback backup are strictly non-mutating (SHA-256 unchanged)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-v4-nomut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

  // 1. Real Schema v4 backup: db verify and db rollback leave backup byte-identical.
  const dSrc = join(dir, 'v4src');
  mkdirSync(dSrc, { recursive: true });
  const addRes = runCli(['project', 'add', 'p_bak', 'Backup Demo', 'http://127.0.0.1:9000'], { AUTOSKILL_DATA_DIR: dSrc });
  assert.equal(addRes.code, 0, addRes.stdout);
  const srcDb = join(dSrc, 'autoskill.db');
  const v4Ver = runCli(['db', 'verify', '--data-dir', dSrc]);
  assert.equal(v4Ver.code, 0, v4Ver.stdout);
  assert.equal(JSON.parse(v4Ver.stdout).format, 'v4');

  const extBak = join(dir, 'external-v4-backup.db');
  copyFileSync(srcDb, extBak);
  const extBakShaBefore = sha(extBak);
  const dTarget = join(dir, 'target');
  mkdirSync(dTarget, { recursive: true });
  writeFileSync(join(dTarget, 'autoskill.db-wal'), Buffer.alloc(64, 0xaa));
  writeFileSync(join(dTarget, 'autoskill.db-shm'), Buffer.alloc(64, 0xbb));
  const rb = runCli(['db', 'rollback', '--backup', extBak, '--data-dir', dTarget]);
  assert.equal(rb.code, 0, rb.stdout);
  assert.equal(JSON.parse(rb.stdout).ok, true);
  assert.equal(JSON.parse(rb.stdout).format, 'v4');
  assert.equal(existsSync(join(dTarget, 'autoskill.db-wal')), false, 'rollback must move stale -wal aside');
  assert.equal(existsSync(join(dTarget, 'autoskill.db-shm')), false, 'rollback must move stale -shm aside');
  assert.equal(sha(extBak), extBakShaBefore, 'db rollback must never mutate external backup');
  assert.equal(sha(join(dTarget, 'autoskill.db')), extBakShaBefore);

  // 2. user_version=5 future DB: both db verify and db migrate fail closed without mutating bytes.
  const dUv = join(dir, 'uv5');
  mkdirSync(dUv, { recursive: true });
  const uvDb = join(dUv, 'autoskill.db');
  {
    const db = new DatabaseSync(uvDb);
    db.exec('CREATE TABLE autoskill_settings (id INTEGER PRIMARY KEY)');
    db.exec('PRAGMA user_version = 5');
    db.close();
  }
  const uvShaBefore = sha(uvDb);
  const uvVer = runCli(['db', 'verify', '--data-dir', dUv]);
  assert.equal(uvVer.code, 3);
  assert.equal(JSON.parse(uvVer.stdout).error, 'future_schema_version');
  assert.equal(sha(uvDb), uvShaBefore, 'db verify must not mutate user_version=5 db');
  const uvMig = runCli(['db', 'migrate', '--data-dir', dUv, '--checkpoint', 'cp_refuse_uv']);
  assert.equal(uvMig.code, 3);
  assert.equal(JSON.parse(uvMig.stdout).error, 'future_schema_version');
  assert.equal(sha(uvDb), uvShaBefore, 'db migrate refusal must not mutate user_version=5 db');

  // 3. schema_version=5 future DB: db migrate refusal leaves bytes untouched.
  const dSv = join(dir, 'sv5');
  mkdirSync(dSv, { recursive: true });
  const svDb = join(dSv, 'autoskill.db');
  {
    const db = new DatabaseSync(svDb);
    db.exec('CREATE TABLE autoskill_schema_meta (schema_version INTEGER PRIMARY KEY, checkpoint_id TEXT NOT NULL, state TEXT NOT NULL)');
    db.exec("INSERT INTO autoskill_schema_meta VALUES (5, 'fut', 'ready')");
    db.close();
  }
  const svShaBefore = sha(svDb);
  const svMig = runCli(['db', 'migrate', '--data-dir', dSv, '--checkpoint', 'cp_refuse_sv']);
  assert.equal(svMig.code, 3);
  assert.equal(JSON.parse(svMig.stdout).error, 'future_schema_version');
  assert.equal(sha(svDb), svShaBefore, 'db migrate refusal must not mutate schema_version=5 db');
});
