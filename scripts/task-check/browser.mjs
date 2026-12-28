import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { start } from '../../tests/support/server.mjs';

test('scheduled UI case stops at a failed preview, then completes twice with fresh evidence', { timeout: 240000 }, async t => {
  let broken = true;
  const orders = [];
  const site = createServer((req, res) => {
    if (req.url.startsWith('/submit?')) {
      orders.push(new URLSearchParams(req.url.split('?')[1]).get('item'));
      res.end('已保存');
      return;
    }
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
  await once(site, 'listening');
  t.after(() => site.close());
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
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.status, status, JSON.stringify(result));
    const [run] = result.items;
    assert.equal(run.status, status, run.reason);
    assert.equal(ids.has(run.id), false);
    ids.add(run.id);
    const state = await api('data/export');
    const row = state.runs.find(r => r.id === run.id);
    assert.equal(row.status, status);
    assert.equal(row.recording_id, 'r');
    assert.equal(row.completed_steps, broken ? 5 : steps.length, run.reason);
    assert.equal(state.tasks[0].last_run_id, run.id);
    assert.equal(state.tasks[0].last_status, status);
    if (broken) {
      const failures = await api('projects/p/knowledge-search?q=failure');
      assert.equal(failures.items.some(k => k.category === 'failure' && k.content.includes('step 6')), true);
      assert.match(run.reason, /assert_text_failed: step 6/);
      assert.deepEqual(run.screenshots, []);
    } else {
      assert.deepEqual(run.screenshots, ['screenshots/' + run.id + '/step-9.png']);
      const image = await fetch(base + '/api/runs/' + run.id + '/screenshots/9');
      assert.equal(Buffer.from(await image.arrayBuffer()).toString('hex', 0, 8), '89504e470d0a1a0a');
    }
    assert.deepEqual(orders, Array(ids.size - 1).fill(item));
    t.diagnostic(JSON.stringify({ status, completed: row.completed_steps, orders: orders.length }));
  }
});
