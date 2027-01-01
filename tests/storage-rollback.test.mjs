import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Legacy autoskill_kv refusal, non-mutating db verify/migrate/rollback SHA-256 checks,
// and user_version=5/schema_version=5 refusal have been migrated to Blood:
// see cli/verify_storage_rollback_tests.blood.
// Only the live OS SIGKILL mid-write recovery drill remains here.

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
