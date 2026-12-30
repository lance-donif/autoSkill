import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { start } from '../../tests/support/server.mjs';

function openOrderDb(t) {
  const dbDir = mkdtempSync(join('/tmp', 'autoskill-browser-db-'));
  const dbPath = join(dbDir, 'orders.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'buyer',
      status TEXT NOT NULL DEFAULT 'pending_review',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(dbDir, { recursive: true, force: true });
  });
  return { db, dbPath };
}

function listOrders(db) {
  return db.prepare('SELECT id, item, role, status FROM orders ORDER BY id ASC').all();
}

function startTargetSite(t, db, getBroken) {
  const insertOrder = db.prepare(
    'INSERT INTO orders (item, role, status, created_at) VALUES (?, ?, ?, ?)',
  );
  const updateStatus = db.prepare('UPDATE orders SET status = ? WHERE id = ?');
  const insertAudit = db.prepare(
    'INSERT INTO audit_log (order_id, actor_role, action, note, created_at) VALUES (?, ?, ?, ?, ?)',
  );
  const getOrder = db.prepare('SELECT id, item, role, status FROM orders WHERE id = ?');

  const site = createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname === '/submit') {
      const item = parsed.searchParams.get('item') || '';
      const role = parsed.searchParams.get('role') || 'buyer';
      const now = new Date().toISOString();
      const info = insertOrder.run(item, role, 'pending_review', now);
      insertAudit.run(Number(info.lastInsertRowid), role, 'submit', item, now);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('已保存');
      return;
    }
    if (parsed.pathname === '/review') {
      const id = Number(parsed.searchParams.get('id'));
      const role = parsed.searchParams.get('role') || '';
      const action = parsed.searchParams.get('action') || '';
      const order = getOrder.get(id);
      if (!order) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'order_not_found' }));
        return;
      }
      if (role !== 'reviewer') {
        insertAudit.run(id, role || 'unknown', 'review_denied', `forbidden:${action}`, new Date().toISOString());
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'reviewer_role_required' }));
        return;
      }
      if (!['approve', 'reject'].includes(action)) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_action' }));
        return;
      }
      const nextStatus = action === 'approve' ? 'approved' : 'rejected';
      updateStatus.run(nextStatus, id);
      insertAudit.run(id, role, action, nextStatus, new Date().toISOString());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, status: nextStatus }));
      return;
    }
    const broken = getBroken();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<main><input id="customer"><select id="plan"><option>basic</option><option>pro</option></select>
      <button id="preview">预览</button><p id="summary"></p>
      <button id="confirm" disabled>确认</button><p id="receipt"></p></main>
      <script>
        const el = id => document.getElementById(id);
        el('receipt').textContent = sessionStorage.receipt || '';
        el('preview').onclick = () => setTimeout(() => {
          el('summary').textContent = ${broken} ? '预览异常' : el('customer').value + '/' + el('plan').value;
          el('confirm').disabled = false;
        }, 150);
        el('confirm').onclick = async () => {
          const item = el('summary').textContent;
          const reply = await fetch('/submit?item=' + encodeURIComponent(item));
          el('receipt').textContent = sessionStorage.receipt = item + ' ' + await reply.text();
        };
      </script>`);
  });

  site.listen(0, '127.0.0.1');
  t.after(() => site.close());
  return site;
}

test('SQLite order store enforces cross-role review and recovery after interrupted write', async t => {
  const { db } = openOrderDb(t);
  const site = startTargetSite(t, db, () => false);
  await once(site, 'listening');
  const url = 'http://127.0.0.1:' + site.address().port;

  // Buyer submits an order
  const submitRes = await fetch(`${url}/submit?item=${encodeURIComponent('小红/basic')}&role=buyer`);
  assert.equal(submitRes.status, 200);
  const [created] = listOrders(db);
  assert.equal(created.status, 'pending_review');

  // Cross-role guard: buyer cannot review/approve own order
  const deniedRes = await fetch(`${url}/review?id=${created.id}&role=buyer&action=approve`);
  assert.equal(deniedRes.status, 403);
  assert.equal(listOrders(db)[0].status, 'pending_review');

  // Reviewer approves the order
  const approveRes = await fetch(`${url}/review?id=${created.id}&role=reviewer&action=approve`);
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.equal(approved.status, 'approved');
  assert.equal(listOrders(db)[0].status, 'approved');

  // Interrupted write rollback leaves order count unchanged, then clean retry succeeds
  const beforeCount = listOrders(db).length;
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO orders (item, role, status, created_at) VALUES (?, ?, ?, ?)').run(
    '中断订单/pro',
    'buyer',
    'pending_review',
    new Date().toISOString(),
  );
  db.exec('ROLLBACK');
  assert.equal(listOrders(db).length, beforeCount);

  const retryRes = await fetch(`${url}/submit?item=${encodeURIComponent('恢复订单/pro')}&role=buyer`);
  assert.equal(retryRes.status, 200);
  assert.equal(listOrders(db).length, beforeCount + 1);

  const auditCount = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  assert.equal(auditCount, 4);
  t.diagnostic(JSON.stringify({ orders: listOrders(db).length, audit_log: auditCount }));
});

test('scheduled UI case stops at a failed preview, then completes twice with fresh SQLite evidence', { timeout: 240000 }, async t => {
  let broken = true;
  const { db, dbPath } = openOrderDb(t);
  const site = startTargetSite(t, db, () => broken);
  await once(site, 'listening');

  const { api, base } = await start(t);
  const url = 'http://127.0.0.1:' + site.address().port;
  const item = '小明/pro';
  const steps = [
    ['goto', '', url], ['assert_visible', '#customer'], ['fill', '#customer', '小明'],
    ['select', '#plan', 'pro'], ['click', '#preview'], ['assert_text', '#summary', item],
    ['click', '#confirm'], ['assert_text', '#receipt', item + ' 已保存'], ['screenshot', 'main'],
    ['reload'], ['assert_text', '#receipt', item + ' 已保存'],
  ];
  await api('projects', { id: 'p', name: 'Checkout', base_url: url });
  await api('recordings/start', { id: 'r', project_id: 'p', case_id: 'order', title: '确认订单' });
  for (const [action, target, value = ''] of steps) {
    await api('recordings/step', { recording_id: 'r', action, by: target ? 'css' : '', target, value });
  }
  await api('recordings/finish', { recording_id: 'r' });
  await api('tasks', { id: 't', project_id: 'p', title: '回归', case_ids: ['order'] });
  const ids = new Set();
  for (const status of ['failed', 'passed', 'passed']) {
    broken = status === 'failed';
    const response = await fetch(base + '/api/tasks/t/run', { method: 'POST', body: '{}',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(75000) });
    const enqueue = await response.json();
    assert.equal(response.status, 202, JSON.stringify(enqueue));
    assert.ok(enqueue.status_url, JSON.stringify(enqueue));
    const deadline = Date.now() + 90000;
    let job = null;
    while (Date.now() < deadline) {
      const poll = await fetch(base + enqueue.status_url, { signal: AbortSignal.timeout(10000) });
      job = await poll.json();
      assert.equal(poll.status, 200, JSON.stringify(job));
      if (['passed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(job.status)) break;
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(job?.status, status, JSON.stringify(job));
    assert.equal(ids.has(job.run_id), false);
    ids.add(job.run_id);
    const state = await api('data/export');
    const row = state.runs.find(r => r.id === job.run_id);
    assert.ok(row, `run ${job.run_id} missing from data/export`);
    assert.equal(row.status, status);
    assert.equal(row.recording_id, 'r');
    assert.equal(row.completed_steps, broken ? 5 : steps.length, row.reason);
    assert.equal(state.tasks[0].last_run_id, row.id);
    assert.equal(state.tasks[0].last_status, status);
    const replayItem = job.result?.items?.[0];
    assert.ok(replayItem, `missing job.result.items[0] in ${JSON.stringify(job)}`);
    if (broken) {
      const failures = await api('projects/p/knowledge-search?q=failure');
      assert.equal(failures.items.some(k => k.kb_category === 'failure' && k.content.includes('step 6')), true, JSON.stringify(failures));
      assert.match(row.reason, /assert_text_failed: step 6/);
      assert.deepEqual(replayItem.screenshots, []);
    } else {
      assert.deepEqual(replayItem.screenshots, ['screenshots/' + row.id + '/step-9.png']);
      const image = await fetch(base + '/api/runs/' + row.id + '/screenshots/9');
      assert.equal(Buffer.from(await image.arrayBuffer()).toString('hex', 0, 8), '89504e470d0a1a0a');
    }
    const orders = listOrders(db).map(o => o.item);
    assert.deepEqual(orders, Array(ids.size - 1).fill(item));
    t.diagnostic(JSON.stringify({ dbPath, status, completed: row.completed_steps, orders: orders.length }));
  }
});
