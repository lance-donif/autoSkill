import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, g, generated, host, test } from '@anomaly/tear/mbt';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as deliveries from '../../skills/autoskill/app/autoskill/server/deliveries.mts';

const DELIVERY_ID = 'deliv-mbt-001';
const OCC_ID = 'occ-mbt-001';
const TASK_ID = 'task-mbt-001';

type WorkerId = 'worker-a' | 'worker-b';

interface OutboxRow {
  state: string;
  owner: string;
  token: string;
  attempts: number;
  payload: string;
  receipt: string;
}

interface OutboxReceipt {
  msg?: string;
}

interface OccRow {
  status: string;
}

type OutboxAction =
  | { readonly op: 'claim'; readonly worker: WorkerId }
  | { readonly op: 'ack'; readonly worker: WorkerId; readonly token: string; readonly seq: number }
  | { readonly op: 'release'; readonly worker: WorkerId; readonly token: string }
  | { readonly op: 'expire' }
  | { readonly op: 'resolve'; readonly retry: boolean; readonly seq: number };

type OutboxReply =
  | { readonly ok: true; readonly state: string; readonly owner: string; readonly token: string; readonly attempts: number }
  | { readonly ok: true; readonly state: string; readonly receipt: Record<string, unknown> }
  | { readonly ok: true; readonly state: string; readonly attempts: number }
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

interface OutboxSnapshot {
  readonly state: string;
  readonly owner: string;
  readonly token: string;
  readonly attempts: number;
  readonly receipt: Record<string, unknown>;
  readonly occurrence_status: string;
}

interface OutboxModelState {
  tokens: Record<WorkerId, string>;
  deliveredReceipt: Record<string, unknown> | null;
  maxAttempts: number;
}

interface DeliveryRow {
  state: string;
  owner: string;
  token: string;
  attempts: number;
  payload: Record<string, unknown>;
  receipt: Record<string, unknown>;
}

function seedOutbox(root: string): void {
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
  readonly root: string;
  readonly bug: string;

  constructor(root: string, bug: string) {
    this.root = root;
    this.bug = bug;
    mkdirSync(join(root, 'sheet'), { recursive: true });
    seedOutbox(root);
  }

  inRoot<T>(fn: () => T): T {
    return paths.withWorkspace(this.root, fn);
  }

  buggyDoubleClaim(worker: WorkerId): DeliveryRow {
    return this.inRoot(() => database.withConnection((conn) => database.transaction(conn, () => {
      const row = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID) as OutboxRow | undefined;
      if (!row) {
        throw new Error(`Missing delivery row ${DELIVERY_ID}`);
      }
      if (row.state === 'delivered' || row.state === 'unknown') {
        return {
          ...row,
          payload: JSON.parse(row.payload) as Record<string, unknown>,
          receipt: JSON.parse(row.receipt) as Record<string, unknown>,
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
      const updated = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID) as OutboxRow | undefined;
      if (!updated) {
        throw new Error(`Missing updated delivery row ${DELIVERY_ID}`);
      }
      return {
        ...updated,
        payload: JSON.parse(updated.payload) as Record<string, unknown>,
        receipt: JSON.parse(updated.receipt) as Record<string, unknown>,
      };
    })));
  }

  act(action: OutboxAction): OutboxReply {
    try {
      if (action.op === 'claim') {
        const res = this.bug === 'double-claim'
          ? this.buggyDoubleClaim(action.worker)
          : (this.inRoot(() => deliveries.claimDelivery(DELIVERY_ID, action.worker, { leaseSeconds: 120 })) as unknown as DeliveryRow);
        return { ok: true, state: res.state, owner: res.owner, token: res.token, attempts: res.attempts };
      }
      if (action.op === 'ack') {
        const res = this.inRoot(() => deliveries.ackDelivery(DELIVERY_ID, action.token, { msg: `m-${action.seq}` })) as unknown as DeliveryRow;
        return { ok: true, state: res.state, receipt: res.receipt };
      }
      if (action.op === 'release') {
        const res = this.inRoot(() => deliveries.releaseDelivery(DELIVERY_ID, action.token, 'transient-network')) as unknown as DeliveryRow;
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
          : { receipt: { msg: `rec-${action.seq}` } satisfies OutboxReceipt, reason: 'investigated-delivered' };
        const res = this.inRoot(() => deliveries.resolveDelivery(DELIVERY_ID, opts)) as unknown as DeliveryRow;
        return { ok: true, state: res.state, receipt: res.receipt };
      }
      return { ok: false, error: 'unknown-op' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  observe(): OutboxSnapshot {
    return this.inRoot(() => database.withConnection((conn) => {
      const row = conn.prepare('SELECT * FROM host_outbox WHERE id = ?').get(DELIVERY_ID) as OutboxRow | undefined;
      const occ = conn.prepare('SELECT status FROM schedule_occurrences WHERE id = ?').get(OCC_ID) as OccRow | undefined;
      if (!row || !occ) {
        throw new Error(`Missing outbox or occurrence row for ${DELIVERY_ID}`);
      }
      return {
        state: row.state,
        owner: row.owner,
        token: row.token,
        attempts: row.attempts,
        receipt: JSON.parse(row.receipt) as Record<string, unknown>,
        occurrence_status: occ.status,
      };
    }));
  }

  close(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

const outboxHost = host<OutboxTrialApp, OutboxAction, OutboxReply, OutboxSnapshot>({
  open: (ctx) => new OutboxTrialApp(join(ctx.dataDir, `trial-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => app.act(action),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

const WORKER_IDS: readonly WorkerId[] = ['worker-a', 'worker-b'];

const deliveryOutboxModel = test<OutboxAction, OutboxModelState, { readonly outbox: typeof outboxHost }>({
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

  choices(w) {
    const snap = w.snapshots.outbox;
    const st = w.state;
    const out = [
      choice<OutboxAction>({ op: 'claim', worker: 'worker-a' }, 3),
      choice<OutboxAction>({ op: 'claim', worker: 'worker-b' }, 3),
    ];
    for (const worker of WORKER_IDS) {
      const token = st.tokens[worker];
      if (token) {
        out.push(
          generated<OutboxAction>(
            `ack-${worker}`,
            g.object({
              op: g.constant('ack' as const),
              worker: g.constant(worker),
              token: g.constant(token),
              seq: g.int(1, 9),
            }),
            2,
          ),
        );
        out.push(choice<OutboxAction>({ op: 'release', worker, token }, 2));
      }
    }
    if (snap.state === 'dispatching') {
      out.push(choice<OutboxAction>({ op: 'expire' }, 2));
    }
    if (snap.state === 'unknown') {
      out.push(choice<OutboxAction>({ op: 'resolve', retry: true, seq: 0 }, 2));
      out.push(
        generated<OutboxAction>(
          'resolve-delivered',
          g.object({ op: g.constant('resolve' as const), retry: g.constant(false), seq: g.int(1, 9) }),
          2,
        ),
      );
    }
    return out;
  },

  act(w, action) {
    w.hosts.outbox.send(action);
  },

  reply(w, sent, rawReply) {
    const act = sent.action;
    const reply = rawReply as OutboxReply;
    if (act.op === 'claim' && reply.ok && 'token' in reply && reply.token) {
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
      if (!act.retry && 'receipt' in reply) w.state.deliveredReceipt = reply.receipt;
    }
    if (act.op === 'ack' && reply.ok && 'receipt' in reply && !w.state.deliveredReceipt) {
      w.state.deliveredReceipt = reply.receipt;
    }
  },

  check(w) {
    const snap = w.snapshots.outbox;
    assert(snap.attempts >= w.state.maxAttempts, 'attempts-monotonic', `attempts regressed to ${snap.attempts}`);

    const held = WORKER_IDS.filter((worker) => Boolean(w.state.tokens[worker])).map(
      (worker) => [worker, w.state.tokens[worker]] as const,
    );
    if (snap.state === 'dispatching') {
      assert(
        held.length <= 1,
        'single-lease-holder',
        `multiple workers received non-empty lease tokens simultaneously: ${JSON.stringify(w.state.tokens)}`,
      );
      if (held.length === 1) {
        const [holder, token] = held[0]!;
        expect(snap.owner, 'dispatching-owner-agrees').toEqual(holder);
        expect(snap.token, 'dispatching-token-agrees').toEqual(token);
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
