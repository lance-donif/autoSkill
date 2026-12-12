import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, g, generated, host, test } from '@anomaly/tear/mbt';
import * as database from '../../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mjs';
import * as deliveries from '../../skills/autoskill/app/autoskill/server/deliveries.mjs';

const DELIVERY_ID = 'deliv-mbt-001';
const OCC_ID = 'occ-mbt-001';
const TASK_ID = 'task-mbt-001';

function seedOutbox(root) {
  database.init(root);
  const stamp = database.now();
  database.withConnection((conn) => database.transaction(conn, () => {
    conn.prepare(
      `INSERT INTO projects (id, name, category, base_url, created_at, updated_at)
       VALUES ('mbt-proj', 'MBT Outbox Project', 'test', 'https://mbt.example.test', ?, ?)`,
    ).run(stamp, stamp);
    conn.prepare(
      `INSERT INTO tasks (id, project_id, title, engine, case_ids, rule, enabled, next_due, last_run_id, created_at, updated_at)
       VALUES (?, 'mbt-proj', '定时巡检', 'http', '[]', '{"kind":"interval","minutes":30}', 1, ?, NULL, ?, ?)`,
    ).run(TASK_ID, stamp, stamp, stamp);
    conn.prepare(
      `INSERT INTO schedule_occurrences (id, task_id, revision, due_at, status, run_id, delivery_id, reason, created_at)
       VALUES (?, ?, 1, ?, 'awaiting_host', '', ?, '', ?)`,
    ).run(OCC_ID, TASK_ID, stamp, DELIVERY_ID, stamp);
    conn.prepare(
      `INSERT INTO host_outbox (id, task_id, occurrence_id, host, payload, state, owner, token, lease_until, receipt, attempts, reason, created_at, updated_at)
       VALUES (?, ?, ?, 'dsh', '{"workflow_id":"wf-1"}', 'pending', '', '', NULL, '{}', 0, '', ?, ?)`,
    ).run(DELIVERY_ID, TASK_ID, OCC_ID, stamp, stamp);
  }), { root });
}

class OutboxTrialApp {
  constructor(root, bug) {
    this.root = root;
    this.bug = bug;
    mkdirSync(join(root, 'sheet'), { recursive: true });
    seedOutbox(root);
  }

  inRoot(fn) {
    return paths.withWorkspace(this.root, fn);
  }

  buggyDoubleClaim(worker) {
    return this.inRoot(() => database.withConnection((conn) => database.transaction(conn, () => {
      const row = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID);
      if (row.state === 'delivered' || row.state === 'unknown') {
        return {
          ...row,
          payload: JSON.parse(row.payload),
          receipt: JSON.parse(row.receipt),
          token: '',
        };
      }
      // Planted bug: omits `if (row.state !== 'pending')` guard, allowing a competing worker to steal an active lease.
      const token = randomUUID().replaceAll('-', '');
      const stamp = database.now();
      const deadline = new Date(Date.now() + 120_000).toISOString().replace(/Z$/, '+00:00');
      conn.prepare(
        `UPDATE host_outbox SET state = 'dispatching', owner = ?, token = ?, lease_until = ?,
         attempts = attempts + 1, updated_at = ? WHERE id = ?`,
      ).run(worker, token, deadline, stamp, DELIVERY_ID);
      const updated = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID);
      return {
        ...updated,
        payload: JSON.parse(updated.payload),
        receipt: JSON.parse(updated.receipt),
      };
    })));
  }

  act(action) {
    try {
      if (action.op === 'claim') {
        const res = this.bug === 'double-claim'
          ? this.buggyDoubleClaim(action.worker)
          : this.inRoot(() => deliveries.claimDelivery(DELIVERY_ID, action.worker, { leaseSeconds: 120 }));
        return { ok: true, state: res.state, owner: res.owner, token: res.token, attempts: res.attempts };
      }
      if (action.op === 'ack') {
        const res = this.inRoot(() => deliveries.ackDelivery(DELIVERY_ID, action.token, { msg: `m-${action.seq}` }));
        return { ok: true, state: res.state, receipt: res.receipt };
      }
      if (action.op === 'release') {
        const res = this.inRoot(() => deliveries.releaseDelivery(DELIVERY_ID, action.token, 'transient-network'));
        return { ok: true, state: res.state, attempts: res.attempts };
      }
      if (action.op === 'expire') {
        this.inRoot(() => {
          database.execute(
            "UPDATE host_outbox SET lease_until = '1999-01-01T00:00:00.000+00:00' WHERE id = ? AND state = 'dispatching'",
            [DELIVERY_ID],
          );
          deliveries.pendingDeliveries('dsh');
        });
        return { ok: true };
      }
      if (action.op === 'resolve') {
        const opts = action.retry
          ? { retry: true, reason: 'investigated-not-delivered' }
          : { receipt: { msg: `rec-${action.seq}` }, reason: 'investigated-delivered' };
        const res = this.inRoot(() => deliveries.resolveDelivery(DELIVERY_ID, opts));
        return { ok: true, state: res.state, receipt: res.receipt };
      }
      return { ok: false, error: 'unknown-op' };
    } catch (error) {
      return { ok: false, error: String(error.message || error) };
    }
  }

  observe() {
    return this.inRoot(() => database.withConnection((conn) => {
      const row = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID);
      const occ = conn.prepare('SELECT status FROM schedule_occurrences WHERE id = ?').get(OCC_ID);
      return {
        state: row.state,
        owner: row.owner,
        token: row.token,
        attempts: row.attempts,
        receipt: JSON.parse(row.receipt),
        occurrence_status: occ.status,
      };
    }));
  }

  close() {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const outboxHost = host({
  open: (ctx) => new OutboxTrialApp(join(ctx.dataDir, `trial-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

function buildChoices(w) {
  const snap = w.snapshots.outbox;
  const st = w.state;
  const out = [
    choice({ op: 'claim', worker: 'worker-a' }, 3),
    choice({ op: 'claim', worker: 'worker-b' }, 3),
  ];
  for (const [worker, token] of Object.entries(st.tokens)) {
    if (token) {
      out.push(
        generated(
          `ack-${worker}`,
          g.object({
            op: g.constant('ack'),
            worker: g.constant(worker),
            token: g.constant(token),
            seq: g.int(1, 9),
          }),
          2,
        ),
      );
      out.push(choice({ op: 'release', worker, token }, 2));
    }
  }
  if (snap.state === 'dispatching') {
    out.push(choice({ op: 'expire' }, 2));
  }
  if (snap.state === 'unknown') {
    out.push(choice({ op: 'resolve', retry: true, seq: 0 }, 2));
    out.push(
      generated(
        'resolve-delivered',
        g.object({ op: g.constant('resolve'), retry: g.constant(false), seq: g.int(1, 9) }),
        2,
      ),
    );
  }
  return out;
}

const deliveryOutboxModel = test({
  id: 'delivery-outbox-lease',
  description: 'Concurrent DSH host outbox lease exclusivity, expiry investigation, and receipt immutability',
  maxSteps: 12,
  concurrency: 2,
  bug: 'double-claim',
  hosts: { outbox: outboxHost },

  state: () => ({
    tokens: { 'worker-a': '', 'worker-b': '' },
    deliveredReceipt: null,
    maxAttempts: 0,
  }),

  choices: buildChoices,

  act(w, action) {
    w.hosts.outbox.send(action);
  },

  reply(w, sent, reply) {
    const act = sent.action;
    if (act.op === 'claim' && reply.ok && reply.token) {
      w.state.tokens[act.worker] = reply.token;
      if (reply.attempts > w.state.maxAttempts) w.state.maxAttempts = reply.attempts;
    }
    if (act.op === 'release' && reply.ok) {
      w.state.tokens[act.worker] = '';
    }
    if (act.op === 'expire' && reply.ok) {
      w.state.tokens['worker-a'] = '';
      w.state.tokens['worker-b'] = '';
    }
    if (act.op === 'resolve' && reply.ok) {
      w.state.tokens['worker-a'] = '';
      w.state.tokens['worker-b'] = '';
      if (!act.retry) w.state.deliveredReceipt = reply.receipt;
    }
    if (act.op === 'ack' && reply.ok && !w.state.deliveredReceipt) {
      w.state.deliveredReceipt = reply.receipt;
    }
  },

  check(w) {
    const snap = w.snapshots.outbox;
    assert(snap.attempts >= w.state.maxAttempts, 'attempts-monotonic', `attempts regressed to ${snap.attempts}`);

    const held = Object.entries(w.state.tokens).filter(([, tok]) => Boolean(tok));
    if (snap.state === 'dispatching') {
      assert(
        held.length <= 1,
        'single-lease-holder',
        `multiple workers received non-empty lease tokens simultaneously: ${JSON.stringify(w.state.tokens)}`,
      );
      if (held.length === 1) {
        expect(snap.owner, 'dispatching-owner-agrees').toEqual(held[0][0]);
        expect(snap.token, 'dispatching-token-agrees').toEqual(held[0][1]);
      }
    }

    if (w.state.deliveredReceipt !== null) {
      expect(snap.state, 'delivered-state-terminal').toEqual('delivered');
      expect(snap.receipt, 'delivered-receipt-immutable').toEqual(w.state.deliveredReceipt);
      expect(snap.occurrence_status, 'occurrence-marked-delivered').toEqual('host_delivered');
    }
  },
});

await serveTests([deliveryOutboxModel]);
