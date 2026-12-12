import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import * as database from '../../skills/autoskill/app/autoskill/database.mjs';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mjs';

const PHASES = testingMod.PHASES;
const NEXT_PHASE = {
  [PHASES.INITIALIZED]: PHASES.DISCOVERING,
  [PHASES.DISCOVERING]: PHASES.DESIGNING,
  [PHASES.DESIGNING]: PHASES.REVIEWING,
  [PHASES.REVIEWING]: PHASES.READY,
  [PHASES.READY]: PHASES.EXECUTING,
  [PHASES.EXECUTING]: PHASES.VERIFYING,
  [PHASES.VERIFYING]: PHASES.AUDITING,
  [PHASES.AUDITING]: PHASES.COMPLETED,
};

class LifecycleTrialApp {
  constructor(root, bug) {
    this.root = root;
    this.bug = bug;
    mkdirSync(root, { recursive: true });
    database.init(root);
    this.project = paths.withWorkspace(root, () => projects.create('mbt-lifecycle', 'https://mbt.example.test', 'mbt', null, root));
    this.sessionId = 'mbt-sess';
    this.designFrozen = false;
  }

  inRoot(fn) {
    return paths.withWorkspace(this.root, fn);
  }

  readPhase() {
    return this.inRoot(() => testingMod.getLifecycle(this.project.id, { session: this.sessionId, root: this.root }));
  }

  advance() {
    const current = this.readPhase();
    const target = NEXT_PHASE[current.phase];
    if (!target) return { ok: false, before: current.phase, phase: current.phase };
    if (target === PHASES.READY && !this.designFrozen) {
      this.inRoot(() => testingMod.bindDesignFreeze(this.project.id, {
        session: this.sessionId,
        designVersion: 1,
        designHash: 'hash-mbt-v1',
        root: this.root,
      }));
      this.designFrozen = true;
    }
    const next = this.inRoot(() => testingMod.transitionPhase(this.project.id, target, { session: this.sessionId, root: this.root }));
    return { ok: true, before: current.phase, phase: next.phase };
  }

  attemptIllegalJumpToExecuting() {
    const current = this.readPhase();
    if (this.bug === 'bypass-design-gate' && current.phase === PHASES.INITIALIZED) {
      return { allowed: true, before: current.phase, phase: PHASES.EXECUTING };
    }
    try {
      testingMod.assertDesignReadyForExecution({
        projectId: this.project.id,
        sessionId: this.sessionId,
        root: this.root,
      });
      return { allowed: true, before: current.phase, phase: current.phase };
    } catch {
      return { allowed: false, before: current.phase, phase: current.phase };
    }
  }

  triggerIncrementalDiscovery() {
    const current = this.readPhase();
    if (current.phase !== PHASES.EXECUTING) return { ok: false, before: current.phase, phase: current.phase };
    const next = this.inRoot(() => testingMod.enterIncrementalDiscovery(this.project.id, {
      session: this.sessionId,
      reason: 'discovered-new-modal',
      root: this.root,
    }));
    return { ok: true, before: current.phase, phase: next.phase };
  }

  dispose() {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
  }
}

const lifecycleHost = host({
  open: (ctx) => new LifecycleTrialApp(join(ctx.dataDir, `trial-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => {
    if (action.op === 'advance') return app.advance();
    if (action.op === 'illegal_execute_check') return app.attemptIllegalJumpToExecuting();
    return app.triggerIncrementalDiscovery();
  },
  observe: (app) => app.readPhase(),
  close: (app) => app.dispose(),
});

const lifecycleModel = test({
  id: 'testing-lifecycle-state-machine',
  description: 'Testing lifecycle state machine enforces design-before-execution and supports incremental discovery loop',
  maxSteps: 12,
  concurrency: 2,
  bug: 'bypass-design-gate',
  hosts: { lifecycle: lifecycleHost },

  state: () => ({
    lastAction: null,
    lastReply: null,
    sawIncremental: false,
  }),

  choices(w) {
    const snap = w.snapshots.lifecycle;
    const out = [
      choice({ op: 'advance' }, 4),
      choice({ op: 'illegal_execute_check' }, 3),
    ];
    if (snap.phase === PHASES.EXECUTING) {
      out.push(choice({ op: 'incremental_discovery' }, 3));
    }
    return out;
  },

  act(w, action) {
    w.hosts.lifecycle.send(action);
  },

  reply(w, sent, reply) {
    w.state.lastAction = sent.action.op;
    w.state.lastReply = reply;
    if (sent.action.op === 'incremental_discovery' && reply.ok) {
      w.state.sawIncremental = true;
    }
  },

  check(w) {
    const snap = w.snapshots.lifecycle;
    assert(Object.values(PHASES).includes(snap.phase), 'valid-lifecycle-phase', `Unknown phase ${snap.phase}`);
    if (w.state.lastAction === 'illegal_execute_check' && w.state.lastReply) {
      const preDesign = [PHASES.INITIALIZED, PHASES.DISCOVERING, PHASES.DESIGNING].includes(w.state.lastReply.before);
      if (preDesign) {
        assert(
          !w.state.lastReply.allowed,
          'no-execution-before-design-freeze',
          `Executed illegally while in phase ${w.state.lastReply.before}`,
        );
      }
    }
    if (w.state.lastAction === 'incremental_discovery' && w.state.lastReply?.ok) {
      expect(snap.phase, 'incremental-returns-to-discovering').toEqual(PHASES.DISCOVERING);
    }
  },
});

await serveTests([lifecycleModel]);
