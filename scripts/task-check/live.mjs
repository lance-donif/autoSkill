// Real frontend → loopback HTTP → Blood → SQLite. One server per trace, no shared data.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { start } from '../../tests/support/server.mjs';

globalThis.window = new EventTarget();
const { api, ApiError } = await import('../../frontend/js/core.js');
delete globalThis.window;

const interval = { kind: 'interval', minutes: 60 };
const initial = { id: 't', project_id: 'p', title: '巡检 π' };
export const actions = ['manual', 'create', 'edit', 'invalid', 'enable', 'pause', 'stale', 'drop', 'restore'];

function request(action, snapshot, dataId) {
  const rev = snapshot.tasks[0]?.revision ?? 1;
  const patch = body => ['/tasks/t', 'PATCH', { expected_revision: rev, ...body }];
  switch (action) {
    case 'manual': return ['/tasks', 'POST', initial];
    case 'create': return ['/tasks', 'POST', { ...initial, rule: interval }];
    case 'edit': return patch({ rule: interval });
    case 'invalid': return patch({ rule: { kind: 'interval', minutes: 0 } });
    case 'enable': return patch({ enabled: true });
    case 'pause': return patch({ enabled: false });
    case 'stale': return patch({ expected_revision: rev - 1, title: 'stale' });
    case 'drop': return ['/tasks/t', 'DELETE', { expected_data_id: dataId, expected_revision: rev }];
    case 'restore': return ['/data/import', 'POST', { ...snapshot, confirm_replace: true,
      expected_revision: snapshot.revision, expected_data_id: dataId }];
    default: throw Error('unknown action ' + action);
  }
}

// Reference transition independent of HTTP and persisted representation.
function predict(state, op) {
  if (op === 'restore') return [200, state === 'active' ? 'paused' : state];
  if (op === 'manual' || op === 'create') return state === 'empty'
    ? [200, op === 'manual' ? 'manual' : 'active'] : [400, state];
  if (state === 'empty') return [404, state];
  if (op === 'stale') return [409, state];
  if (op === 'invalid' || (op === 'enable' && state === 'manual')) return [400, state];
  if (op === 'drop') return [200, 'empty'];
  if (op === 'enable') return [200, 'active'];
  if ((op === 'edit' && state === 'manual') || (op === 'pause' && state === 'active')) return [200, 'paused'];
  return [200, state];
}

function classify(tasks) {
  if (!tasks.length) return 'empty';
  const [task] = tasks;
  if (task.rule.kind === 'manual') return 'manual';
  return task.enabled ? 'active' : 'paused';
}

export async function session(run) {
  let cleanup, db;
  const fetchRaw = globalThis.fetch;
  try {
    const { api: raw, base, dir } = await start({ after: fn => { cleanup = fn; } });
    await raw('projects', { id: 'p', name: '演示', base_url: '' });
    const dataId = (await raw('tasks')).data_id;
    db = new DatabaseSync(join(dir, 'autoskill.db'), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    const hasV2 = () => Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autoskill_schema_meta'").get()
    );
    const readKv = db.prepare("SELECT value FROM autoskill_kv WHERE key='state'");
    function assertDbMatchesSnapshot(snapshot) {
      if (hasV2()) {
        const revRow = db.prepare('SELECT revision FROM autoskill_revisions ORDER BY revision DESC LIMIT 1').get();
        const taskRows = db.prepare('SELECT payload_json FROM autoskill_tasks ORDER BY id ASC').all();
        if (revRow) assert.equal(revRow.revision, snapshot.revision);
        if (taskRows.length || snapshot.tasks.length === 0) {
          const v2Tasks = taskRows.map(r => JSON.parse(String(r.payload_json)));
          const sortedSnap = [...snapshot.tasks].sort((a, b) => a.id.localeCompare(b.id));
          assert.deepEqual(v2Tasks, sortedSnap);
          return;
        }
      }
      assert.deepEqual(JSON.parse(readKv.get().value), snapshot);
    }
    let observedStatus;
    globalThis.fetch = async (url, options) => {
      const response = await fetchRaw(new URL(url, base), { ...options, signal: AbortSignal.timeout(5000) });
      observedStatus = response.status;
      return response;
    };
    async function observe() {
      const snapshot = await raw('data/export');
      const list = await api('/tasks');
      assert.equal(list.data_id, dataId);
      assert.equal(list.total, snapshot.tasks.length);
      assert.deepEqual(list.items, snapshot.tasks);
      assertDbMatchesSnapshot(snapshot);
      return snapshot;
    }
    let before = await observe();
    assert.equal(before.tasks.length, 0);
    return await run(async op => {
      const [path, method, body] = request(op, before, dataId);
      const source = classify(before.tasks);
      const [status, target] = predict(source, op);
      const context = source + ' → ' + op;
      observedStatus = undefined;
      let reply;
      try {
        reply = await api(path, { method, body });
      } catch (e) {
        if (!(e instanceof ApiError) || !e.status) throw e;
        assert.equal(e.status, status, context);
      }
      const actual = observedStatus;
      assert.equal(actual, status, context);
      const after = await observe();
      if (status !== 200) {
        assert.equal(reply, undefined, context + ' expected rejection ' + status);
        assert.deepEqual(after, before, context);
      } else {
        assert.ok(reply, context);
        assert.equal(after.revision, before.revision + 1, context);
        if (op === 'restore') {
          const copy = structuredClone(before);
          copy.revision++;
          for (const t of copy.tasks) Object.assign(t, { enabled: false, next_due: '' });
          assert.deepEqual(after, copy, context);
        } else {
          assert.deepEqual({ ...after, tasks: [], revision: 0 }, { ...before, tasks: [], revision: 0 });
          if (target !== 'empty') {
            assert.deepEqual(reply, after.tasks[0], context);
            assert.equal(reply.revision, (before.tasks[0]?.revision ?? 0) + 1, context);
          }
        }
      }
      assert.equal(after.tasks.length, Number(target !== 'empty'), context);
      for (const t of after.tasks) {
        for (const [key, value] of Object.entries(initial)) assert.equal(t[key], value, context);
        assert.equal(t.rule.kind, target === 'manual' ? 'manual' : 'interval', context);
        assert.equal(t.rule.minutes, target === 'manual' ? 0 : 60, context);
        assert.equal(t.rule_text, target === 'manual' ? '手动' : '每 60 分钟', context);
        assert.equal(t.enabled, target === 'active', context);
        if (t.enabled) assert.ok(Number.isFinite(Date.parse(t.next_due)), context);
        else assert.equal(t.next_due, '', context);
      }
      before = after;
      return { state: classify(after.tasks), status: actual, method, path };
    });
  } finally {
    globalThis.fetch = fetchRaw;
    db?.close();
    await cleanup?.();
  }
}

export function trace(ops) {
  return session(async step => {
    let result;
    for (const op of ops) result = await step(op);
    return result;
  });
}
