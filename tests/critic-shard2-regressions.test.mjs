import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as nativeLocks from '../skills/autoskill/app/autoskill/native-locks.mjs';
import * as paths from '../skills/autoskill/app/autoskill/paths.mjs';
import { createApp } from '../skills/autoskill/app/autoskill/server/app.mjs';
import { FileResponse } from '../skills/autoskill/app/autoskill/server/http.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS = join(ROOT, 'skills', 'autoskill', 'app', 'autoskill', 'main.mjs');

async function findFreePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, '127.0.0.1', done));
  const port = probe.address().port;
  await new Promise((done) => probe.close(done));
  return port;
}

test('FileResponse settles app.handle cleanly when client aborts mid-transfer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-critic-abort-'));
  const bigFile = join(dir, 'payload.bin');
  writeFileSync(bigFile, Buffer.alloc(16 * 1024 * 1024, 0x41));

  const app = paths.withWorkspace(dir, () => createApp(0, { startWorker: false, role: 'dev' }));
  const teardown = await paths.withWorkspace(dir, () => app.lifespan());
  app.get('/test-abort-file', () => new FileResponse(bigFile, { filename: 'payload.bin' }));

  let settled = false;
  let settleNotify;
  const settledPromise = new Promise((resolveDone) => {
    settleNotify = resolveDone;
  });

  const server = createServer((req, res) => {
    paths.withWorkspace(dir, () => {
      void app.handle(req, res).finally(() => {
        settled = true;
        settleNotify();
      });
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections?.();
    });
    await paths.withWorkspace(dir, () => teardown());
    rmSync(dir, { recursive: true, force: true });
  });

  const port = server.address().port;
  await new Promise((resolveAbort) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET /test-abort-file HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
    });
    let received = 0;
    sock.on('data', (chunk) => {
      received += chunk.length;
      if (received >= 1024) {
        sock.destroy();
        resolveAbort();
      }
    });
  });

  const outcome = await Promise.race([
    settledPromise.then(() => 'settled'),
    new Promise((resolveTimeout) => {
      const timer = setTimeout(() => resolveTimeout('timed_out'), 1500);
      timer.unref();
    }),
  ]);
  assert.equal(outcome, 'settled');
  assert.equal(settled, true);
});

test('GET routes and unknown /api fallback accept HEAD requests without 405', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-critic-head-'));
  const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
  process.env.AUTOSKILL_WORKSPACE = workspace;

  const port = await findFreePort();
  let app;
  const server = createServer((req, res) => {
    paths.withWorkspace(workspace, () => {
      void app.handle(req, res);
    });
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  app = createApp(port, { startWorker: false, role: 'dev' });
  const teardown = await paths.withWorkspace(workspace, () => app.lifespan());

  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
    await paths.withWorkspace(workspace, () => teardown());
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    rmSync(workspace, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${port}`;
  const headStatus = await fetch(`${origin}/api/status`, { method: 'HEAD' });
  assert.equal(headStatus.status, 200);
  assert.equal(await headStatus.text(), '');

  const headUnknown = await fetch(`${origin}/api/no-such-endpoint`, { method: 'HEAD' });
  assert.equal(headUnknown.status, 404);
});

test('AUTOSKILL_HOST_PIPE=1 shuts down within 5s when stdin closes during an active SSE stream', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'autoskill-critic-sse-pipe-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const port = await findFreePort();

  const child = spawn(process.execPath, [MAIN_MJS, 'dashboard', '--port', String(port)], {
    cwd: ROOT,
    env: {
      ...process.env,
      AUTOSKILL_WORKSPACE: workspace,
      AUTOSKILL_HOST_PIPE: '1',
      AUTOSKILL_BRIDGE_SERVER: 'off',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });

  await new Promise((resolveReady, rejectReady) => {
    let stdout = '';
    const timer = setTimeout(() => rejectReady(new Error(`Dashboard did not start: ${stderr}`)), 10_000);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes(`:${port}`)) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Dashboard exited early (${code}): ${stderr}`));
    });
  });

  const ac = new AbortController();
  t.after(() => ac.abort());
  const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: ac.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  await reader.read();

  const startedAt = Date.now();
  const exited = new Promise((done) => {
    child.once('exit', (code, signal) => done({ code, signal, elapsedMs: Date.now() - startedAt }));
  });
  child.stdin.end();

  const outcome = await Promise.race([
    exited,
    new Promise((resolveTimeout) => {
      const timer = setTimeout(() => resolveTimeout({ code: null, elapsedMs: Date.now() - startedAt, timedOut: true }), 12_000);
      timer.unref();
    }),
  ]);
  assert.equal(outcome.timedOut ?? false, false, stderr);
  assert.equal(outcome.code, 0, stderr);
  assert.ok(outcome.elapsedMs <= 5000, `Expected shutdown <= 5000ms with active SSE, took ${outcome.elapsedMs}ms`);
});

test('nativeLocks.tryLock supports Windows paths longer than 260 characters', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoskill-critic-lock-'));
  try {
    const deepDir = join(dir, 'a'.repeat(80), 'b'.repeat(80), 'c'.repeat(80), 'd'.repeat(40));
    mkdirSync(deepDir, { recursive: true });
    const lockFile = join(deepDir, 'long-path-lock.lock');
    assert.ok(lockFile.length > 260);
    const release = nativeLocks.tryLock(lockFile, true);
    assert.equal(typeof release, 'function');
    release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
