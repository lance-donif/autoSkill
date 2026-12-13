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
const NEXT_PHASE = Object.freeze({
  [PHASES.INITIALIZED]: PHASES.DISCOVERING,
  [PHASES.DISCOVERING]: PHASES.DESIGNING,
  [PHASES.DESIGNING]: PHASES.REVIEWING,
  [PHASES.REVIEWING]: PHASES.READY,
  [PHASES.READY]: PHASES.EXECUTING,
  [PHASES.EXECUTING]: PHASES.VERIFYING,
  [PHASES.VERIFYING]: PHASES.AUDITING,
  [PHASES.AUDITING]: PHASES.COMPLETED,
});
const ROLLBACK_SOURCES = new Set([PHASES.EXECUTING, PHASES.VERIFYING, PHASES.AUDITING]);

class LifecycleTrialApp {
  constructor(root, bug) {
    this.root = root;
    this.bug = bug;
    mkdirSync(root, { recursive: true });
    database.init(root);
    this.project = paths.withWorkspace(root, () =>
      projects.create('mbt-lifecycle', 'https://mbt.example.test', 'mbt', null, root),
    );
    this.taskA = 'mbt-task-a';
    this.taskB = 'mbt-task-b';
    this.revCounter = 0;
    this.lastModifiedVersion = 0;
  }

  inRoot(fn) {
    return paths.withWorkspace(this.root, fn);
  }

  observeAll() {
    return this.inRoot(() => {
      const a = testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root });
      const b = testingMod.getLifecycle(this.project.id, { taskId: this.taskB, root: this.root });
      return {
        phase: a.phase,
        design_version: a.design_version,
        design_hash: a.design_hash,
        task_b_phase: b.phase,
        task_b_version: b.design_version,
      };
    });
  }

  ensureInitialDesignFrozen(taskId) {
    return this.inRoot(() => {
      const dp = testingMod.getDesignPlan(this.project.id, { taskId, root: this.root });
      if (!dp.cases.length) {
        testingMod.appendDesignPlan(
          this.project.id,
          {
            features: [{ feature_id: 'F-001', module: 'Order', name: 'Checkout' }],
            cases: [
              { case_id: 'TC-001', feature_id: 'F-001', scenario_id: 'S-001', module: 'Order', title: 'Submit valid order', preconditions: 'Logged in', steps: ['Submit order'], expected: ['Order saved'] },
              { case_id: 'TC-002', feature_id: 'F-001', scenario_id: 'S-002', module: 'Order', title: 'Query order list', preconditions: 'Logged in', steps: ['Search order'], expected: ['Order listed'] },
            ],
          },
          { taskId, idempotencyKey: `${taskId}-init`, root: this.root },
        );
      }
      return testingMod.freezeDesignPlan(this.project.id, {}, { taskId, root: this.root });
    });
  }

  advance(which = 'a') {
    const taskId = which === 'b' ? this.taskB : this.taskA;
    const beforePeer = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, {
        taskId: which === 'b' ? this.taskA : this.taskB,
        root: this.root,
      }),
    );
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId, root: this.root }),
    );
    const target = NEXT_PHASE[current.phase];
    if (!target) return { ok: false, taskId, before: current.phase, phase: current.phase, peerUnchanged: true };
    if (target === PHASES.READY) {
      const frozen = this.ensureInitialDesignFrozen(taskId);
      const afterPeer = this.inRoot(() =>
        testingMod.getLifecycle(this.project.id, {
          taskId: which === 'b' ? this.taskA : this.taskB,
          root: this.root,
        }),
      );
      return {
        ok: true,
        taskId,
        before: current.phase,
        phase: frozen.phase,
        peerUnchanged: beforePeer.phase === afterPeer.phase && beforePeer.design_hash === afterPeer.design_hash,
      };
    }
    const next = this.inRoot(() =>
      testingMod.transitionLifecycle(this.project.id, target, { taskId, root: this.root }),
    );
    if (next.phase === PHASES.EXECUTING && which === 'a') {
      this.inRoot(() => {
        const lc = testingMod.getLifecycle(this.project.id, { taskId, root: this.root });
        testingMod.recordCaseVerification(
          this.project.id,
          'TC-001',
          { status: 'Pass', designVersion: lc.design_version, designHash: lc.design_hash },
          { taskId, root: this.root },
        );
        testingMod.recordCaseVerification(
          this.project.id,
          'TC-002',
          { status: 'Pass', designVersion: lc.design_version, designHash: lc.design_hash },
          { taskId, root: this.root },
        );
      });
    }
    const afterPeer = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, {
        taskId: which === 'b' ? this.taskA : this.taskB,
        root: this.root,
      }),
    );
    return {
      ok: true,
      taskId,
      before: current.phase,
      phase: next.phase,
      peerUnchanged: beforePeer.phase === afterPeer.phase && beforePeer.design_hash === afterPeer.design_hash,
    };
  }

  attemptIllegalJumpToExecuting() {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root }),
    );
    if (this.bug === 'bypass-design-gate' && current.phase === PHASES.INITIALIZED) {
      return { allowed: true, before: current.phase, phase: PHASES.EXECUTING };
    }
    try {
      testingMod.assertDesignReadyForExecution({
        projectId: this.project.id,
        sessionId: this.taskA,
        root: this.root,
      });
      return { allowed: true, before: current.phase, phase: current.phase };
    } catch {
      return { allowed: false, before: current.phase, phase: current.phase };
    }
  }

  rollbackAndUpgradeDesign(targetPhase) {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root }),
    );
    if (!ROLLBACK_SOURCES.has(current.phase)) {
      return { ok: false, before: current.phase, phase: current.phase };
    }
    const oldVer = current.design_version;
    this.revCounter += 1;
    return this.inRoot(() => {
      const rolled = testingMod.transitionLifecycle(this.project.id, targetPhase, {
        taskId: this.taskA,
        reason: `incremental-${this.revCounter}`,
        root: this.root,
      });
      if (targetPhase === PHASES.DESIGNING) {
        const dp = testingMod.getDesignPlan(this.project.id, { taskId: this.taskA, root: this.root });
        const upgradedCases = dp.cases.map((c) =>
          c.case_id === 'TC-001'
            ? { ...c, expected: [`Order saved rev-${this.revCounter}`] }
            : c,
        );
        upgradedCases.push({
          case_id: `TC-INC-${this.revCounter}`,
          feature_id: 'F-001',
          scenario_id: `S-INC-${this.revCounter}`,
          module: 'Order',
          title: `Incremental modal check ${this.revCounter}`,
          preconditions: 'Logged in',
          steps: ['Open new modal'],
          expected: ['Modal persists'],
        });
        const frozen = testingMod.freezeDesignPlan(
          this.project.id,
          { features: dp.features, cases: upgradedCases },
          { taskId: this.taskA, root: this.root },
        );
        this.lastModifiedVersion = frozen.design_version;
        const staleModifiedValid = testingMod.isCaseEvidenceValid(
          this.project.id,
          'TC-001',
          { designVersion: oldVer },
          { taskId: this.taskA, root: this.root },
        );
        const unchangedValid = testingMod.isCaseEvidenceValid(
          this.project.id,
          'TC-002',
          { designVersion: oldVer },
          { taskId: this.taskA, root: this.root },
        );
        return {
          ok: true,
          upgraded: true,
          before: current.phase,
          phase: frozen.phase,
          oldVer,
          newVer: frozen.design_version,
          staleModifiedValid,
          unchangedValid,
        };
      }
      return { ok: true, upgraded: false, before: current.phase, phase: rolled.phase };
    });
  }

  dispose() {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
  }
}

const lifecycleHost = host({
  open: (ctx) => new LifecycleTrialApp(join(ctx.dataDir, `trial-${randomUUID().slice(0, 8)}`), ctx.bug ?? ''),
  act: (app, action) => {
    if (action.op === 'advance_a') return app.advance('a');
    if (action.op === 'advance_b') return app.advance('b');
    if (action.op === 'illegal_execute_check') return app.attemptIllegalJumpToExecuting();
    if (action.op === 'rollback_designing') return app.rollbackAndUpgradeDesign(PHASES.DESIGNING);
    return app.rollbackAndUpgradeDesign(PHASES.DISCOVERING);
  },
  observe: (app) => app.observeAll(),
  close: (app) => app.dispose(),
});

const lifecycleModel = test({
  id: 'testing-lifecycle-state-machine',
  description:
    '9-state lifecycle enforces design-before-execution, multi-task isolation, incremental rollback, and cross-version evidence invalidation',
  maxSteps: 16,
  concurrency: 2,
  bug: 'bypass-design-gate',
  hosts: { lifecycle: lifecycleHost },

  state: () => ({
    lastAction: null,
    lastReply: null,
  }),

  choices(w) {
    const snap = w.snapshots.lifecycle;
    const out = [
      choice({ op: 'advance_a' }, 5),
      choice({ op: 'advance_b' }, 2),
      choice({ op: 'illegal_execute_check' }, 3),
    ];
    if (ROLLBACK_SOURCES.has(snap.phase)) {
      out.push(choice({ op: 'rollback_discovering' }, 2));
      out.push(choice({ op: 'rollback_designing' }, 3));
    }
    return out;
  },

  act(w, action) {
    w.hosts.lifecycle.send(action);
  },

  reply(w, sent, reply) {
    w.state.lastAction = sent.action.op;
    w.state.lastReply = reply;
  },

  check(w) {
    const snap = w.snapshots.lifecycle;
    const validPhases = Object.values(PHASES);
    assert(validPhases.includes(snap.phase), 'valid-lifecycle-phase', `Unknown phase ${snap.phase}`);
    assert(
      validPhases.includes(snap.task_b_phase),
      'valid-peer-task-phase',
      `Unknown peer task phase ${snap.task_b_phase}`,
    );

    const r = w.state.lastReply;
    if ((w.state.lastAction === 'advance_a' || w.state.lastAction === 'advance_b') && r) {
      assert(r.peerUnchanged, 'multi-task-session-isolation', 'Peer task state was mutated across sessions');
    }
    if (w.state.lastAction === 'illegal_execute_check' && r) {
      const preFreeze = [PHASES.INITIALIZED, PHASES.DISCOVERING, PHASES.DESIGNING, PHASES.REVIEWING].includes(r.before);
      if (preFreeze && !snap.design_hash) {
        assert(
          !r.allowed,
          'no-execution-before-design-freeze',
          `Executed illegally while in phase ${r.before}`,
        );
      }
    }
    if (w.state.lastAction === 'rollback_discovering' && r?.ok) {
      expect(snap.phase, 'incremental-returns-to-discovering').toEqual(PHASES.DISCOVERING);
    }
    if (w.state.lastAction === 'rollback_designing' && r?.ok && r.upgraded) {
      assert(r.newVer > r.oldVer, 'incremental-design-increments-version', 'Expected design_version to increment');
      assert(
        !r.staleModifiedValid,
        'stale-design-version-evidence-invalidated',
        'Modified case must reject old design_version evidence',
      );
      assert(
        r.unchangedValid,
        'unchanged-case-evidence-preserved',
        'Unchanged case must retain valid verification evidence',
      );
    }
  },
});

await serveTests([lifecycleModel]);
