import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeServer, SEED, USERS, validateTicket } from '../skills/autoskill/examples/ticket-desk/server.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function startFixture(t, titleMax = 80) {
  const server = await makeServer(0, '127.0.0.1', titleMax);
  t.after(async () => {
    await new Promise((done) => {
      server.close(() => done());
      server.closeIdleConnections?.();
    });
  });
  return { server, origin: `http://127.0.0.1:${server.serverPort}` };
}

async function jsonRequest(origin, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, data: text ? JSON.parse(text) : null };
}

async function loginAs(origin, username) {
  const res = await jsonRequest(origin, '/api/login', {
    method: 'POST',
    body: { username, password: USERS[username].password },
  });
  assert.equal(res.status, 200);
  return {
    token: res.data.token,
    user: res.data.user,
    cookie: res.headers.get('set-cookie')?.split(';')[0] || '',
    auth: { Authorization: `Bearer ${res.data.token}` },
  };
}

test('validateTicket enforces required title, titleMax, priority and description rules', () => {
  const [valid, validErrors] = validateTicket({ title: '  页面报错  ', priority: 'high', description: '详情' }, 10);
  assert.deepEqual(validErrors, {});
  assert.deepEqual(valid, { title: '页面报错', priority: 'high', description: '详情' });

  const [, emptyErrors] = validateTicket({ title: '   ', priority: 'urgent', description: 123 }, 10);
  assert.deepEqual(emptyErrors, { title: 'required', priority: 'invalid', description: 'invalid' });

  const [, longErrors] = validateTicket({ title: '12345678901' }, 10);
  assert.deepEqual(longErrors, { title: 'too_long' });

  const [, bodyErrors] = validateTicket(['not-an-object']);
  assert.deepEqual(bodyErrors, { body: 'must be a JSON object' });
});

test('health, config, static assets and traversal protection work without authentication', async (t) => {
  const { origin } = await startFixture(t, 40);

  const health = await jsonRequest(origin, '/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { status: 'ok', service: 'ticket-desk' });

  const config = await jsonRequest(origin, '/api/config');
  assert.equal(config.status, 200);
  assert.deepEqual(config.data, { title_max: 40 });

  const indexRes = await fetch(`${origin}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') || '', /text\/html/);
  const html = await indexRes.text();
  assert.match(html, /<!doctype html>|<html/i);

  const traversalRes = await fetch(`${origin}/../../package.json`);
  assert.equal(traversalRes.status, 404);
});

test('login, cookie/bearer auth, logout and session expiry preserve ticket-desk semantics', async (t) => {
  const { origin } = await startFixture(t);

  const unauth = await jsonRequest(origin, '/api/me');
  assert.equal(unauth.status, 401);
  assert.equal(unauth.data.code, 'UNAUTHENTICATED');

  const badLogin = await jsonRequest(origin, '/api/login', {
    method: 'POST',
    body: { username: 'mock_admin', password: 'mock-wrong-pass' },
  });
  assert.equal(badLogin.status, 401);
  assert.equal(badLogin.data.code, 'INVALID_CREDENTIALS');

  const admin = await loginAs(origin, 'mock_admin');
  assert.match(admin.cookie, /^td_session=/);
  const meByCookie = await jsonRequest(origin, '/api/me', { headers: { Cookie: admin.cookie } });
  assert.equal(meByCookie.status, 200);
  assert.equal(meByCookie.data.username, 'mock_admin');
  assert.equal(meByCookie.data.role, 'admin');

  const expireRes = await jsonRequest(origin, '/api/test/expire-sessions', { method: 'POST' });
  assert.equal(expireRes.status, 200);
  assert.equal(expireRes.data.expired, 1);

  const afterExpire = await jsonRequest(origin, '/api/me', { headers: admin.auth });
  assert.equal(afterExpire.status, 401);

  const fresh = await loginAs(origin, 'mock_viewer');
  const logout = await jsonRequest(origin, '/api/logout', { method: 'POST', headers: fresh.auth });
  assert.equal(logout.status, 200);
  assert.equal((await jsonRequest(origin, '/api/me', { headers: fresh.auth })).status, 401);
});

test('ticket CRUD, filtering, role guard, bug mode, config update and reset match contract', async (t) => {
  const { origin } = await startFixture(t, 20);
  const admin = await loginAs(origin, 'mock_admin');
  const viewer = await loginAs(origin, 'mock_viewer');

  const listAll = await jsonRequest(origin, '/api/tickets', { headers: viewer.auth });
  assert.equal(listAll.status, 200);
  assert.equal(listAll.data.items.length, SEED.length);

  const filtered = await jsonRequest(origin, '/api/tickets?status=open&q=%E6%8C%89%E9%92%AE', { headers: viewer.auth });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.data.items.length, 1);
  assert.equal(filtered.data.items[0].priority, 'high');

  const forbiddenCreate = await jsonRequest(origin, '/api/tickets', {
    method: 'POST',
    headers: viewer.auth,
    body: { title: '无权限新增', priority: 'low' },
  });
  assert.equal(forbiddenCreate.status, 403);
  assert.equal(forbiddenCreate.data.code, 'FORBIDDEN');

  const created = await jsonRequest(origin, '/api/tickets', {
    method: 'POST',
    headers: admin.auth,
    body: { title: '新增工单校验', priority: 'high', description: '详情描述' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.id, 'T-1004');
  assert.equal(created.data.status, 'open');

  const tooLong = await jsonRequest(origin, '/api/tickets', {
    method: 'POST',
    headers: admin.auth,
    body: { title: '123456789012345678901', priority: 'low' },
  });
  assert.equal(tooLong.status, 422);
  assert.equal(tooLong.data.fields.title, 'too_long');

  const updated = await jsonRequest(origin, `/api/tickets/${created.data.id}`, {
    method: 'PATCH',
    headers: admin.auth,
    body: { status: 'resolved' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.status, 'resolved');
  assert.equal(updated.data.priority, 'high');

  const deleted = await jsonRequest(origin, `/api/tickets/${created.data.id}`, {
    method: 'DELETE',
    headers: admin.auth,
  });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.data, { deleted: true, id: created.data.id });

  await jsonRequest(origin, '/api/test/bug', { method: 'POST', body: { on: true } });
  const buggyCreate = await jsonRequest(origin, '/api/tickets', {
    method: 'POST',
    headers: admin.auth,
    body: { title: 'Bug 模式下强制 medium', priority: 'high' },
  });
  assert.equal(buggyCreate.status, 201);
  assert.equal(buggyCreate.data.priority, 'medium');

  const cfgUpdate = await jsonRequest(origin, '/api/test/config', { method: 'POST', body: { title_max: 50 } });
  assert.equal(cfgUpdate.status, 200);
  assert.equal(cfgUpdate.data.title_max, 50);

  await jsonRequest(origin, '/api/test/reset', { method: 'POST' });
  const unauthAfterReset = await jsonRequest(origin, '/api/tickets', { headers: admin.auth });
  assert.equal(unauthAfterReset.status, 401);
  const adminAfter = await loginAs(origin, 'mock_admin');
  const afterReset = await jsonRequest(origin, '/api/tickets', { headers: adminAfter.auth });
  assert.equal(afterReset.status, 200);
  assert.equal(afterReset.data.items.length, SEED.length);
});

test('ticket-desk server starts cleanly as a standalone Node CLI process', async (t) => {
  const child = spawn(
    process.execPath,
    [join(ROOT, 'skills', 'autoskill', 'examples', 'ticket-desk', 'server.mjs'), '--port', '0', '--title-max', '64'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((done) => child.once('exit', done));
    }
  });
  const origin = await new Promise((resolveOrigin, rejectOrigin) => {
    let stdout = '';
    const timer = setTimeout(() => rejectOrigin(new Error(`ticket-desk CLI did not start: ${stderr}`)), 10000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolveOrigin(match[0]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectOrigin(new Error(`ticket-desk CLI exited ${code}: ${stderr}`));
    });
  });
  const config = await jsonRequest(origin, '/api/config');
  assert.equal(config.status, 200);
  assert.deepEqual(config.data, { title_max: 64 });
});
