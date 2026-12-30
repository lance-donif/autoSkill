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
    function assertDbMatchesSnapshot(snapshot) {
      const revRow = db.prepare('SELECT revision FROM autoskill_revisions WHERE id = 1').get();
      assert.equal(revRow ? Number(revRow.revision) : 0, snapshot.revision);
      const taskRows = db.prepare('SELECT * FROM autoskill_tasks ORDER BY id ASC').all();
      const hasTaskCases = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autoskill_task_cases'").get());
      const taskCaseStmt = hasTaskCases
        ? db.prepare('SELECT case_id FROM autoskill_task_cases WHERE task_id = ? ORDER BY ord ASC')
        : null;
      const dbTasks = taskRows.map(r => ({
        id: String(r.id),
        project_id: String(r.project_id),
        title: String(r.title),
        environment_id: String(r.environment_id || ''),
        account_id: String(r.account_id || ''),
        headed: Boolean(r.headed),
        enabled: Boolean(r.enabled),
        case_ids: taskCaseStmt ? taskCaseStmt.all(r.id).map(cr => String(cr.case_id)) : [],
        rule: {
          kind: String(r.rule_kind || 'manual'),
          minutes: Number(r.rule_minutes || 0),
          time: String(r.rule_time || ''),
          days: r.rule_days_csv ? String(r.rule_days_csv).split(',').filter(Boolean).map(Number) : [],
          timezone: String(r.rule_timezone || 'Asia/Shanghai'),
          at: String(r.rule_at || ''),
        },
        rule_text: String(r.rule_text || ''),
        next_due: String(r.next_due || ''),
        last_status: String(r.last_status || ''),
        last_run_id: String(r.last_run_id || ''),
        last_finished: String(r.last_finished || ''),
        revision: Number(r.revision || 1),
      }));
      const sortedSnap = [...snapshot.tasks].sort((a, b) => a.id.localeCompare(b.id));
      assert.equal(dbTasks.length, sortedSnap.length);
      for (let i = 0; i < sortedSnap.length; i++) {
        const dt = dbTasks[i];
        const st = sortedSnap[i];
        assert.equal(dt.id, st.id);
        assert.equal(dt.project_id, st.project_id);
        assert.equal(dt.title, st.title);
        assert.equal(dt.environment_id, st.environment_id ?? '');
        assert.equal(dt.account_id, st.account_id ?? '');
        assert.equal(dt.headed, Boolean(st.headed));
        assert.equal(dt.enabled, Boolean(st.enabled));
        assert.deepEqual(dt.case_ids, st.case_ids ?? []);
        assert.equal(dt.rule.kind, st.rule?.kind ?? 'manual');
        assert.equal(dt.rule.minutes, st.rule?.minutes ?? 0);
        assert.equal(dt.rule.time, st.rule?.time ?? '');
        assert.deepEqual(dt.rule.days, st.rule?.days ?? []);
        assert.equal(dt.rule.timezone, st.rule?.timezone ?? 'Asia/Shanghai');
        assert.equal(dt.rule.at, st.rule?.at ?? '');
        assert.equal(dt.rule_text, st.rule_text ?? '');
        assert.equal(dt.next_due, st.next_due ?? '');
        assert.equal(dt.last_status, st.last_status ?? '');
        assert.equal(dt.last_run_id, st.last_run_id ?? '');
        assert.equal(dt.last_finished, st.last_finished ?? '');
        assert.equal(dt.revision, st.revision ?? 1);
      }
      const projRows = db.prepare('SELECT id, name, base_url, active_environment_id, active_account_id FROM autoskill_projects ORDER BY id ASC').all();
      const sortedProjs = [...snapshot.projects].sort((a, b) => a.id.localeCompare(b.id));
      assert.equal(projRows.length, sortedProjs.length);
      for (let i = 0; i < sortedProjs.length; i++) {
        const dp = projRows[i];
        const sp = sortedProjs[i];
        assert.equal(String(dp.id), sp.id);
        assert.equal(String(dp.name), sp.name);
        assert.equal(String(dp.base_url || ''), sp.base_url ?? '');
        assert.equal(String(dp.active_environment_id || ''), sp.active_environment_id ?? '');
        assert.equal(String(dp.active_account_id || ''), sp.active_account_id ?? '');
      }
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
