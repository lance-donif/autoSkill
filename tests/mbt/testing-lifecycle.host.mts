import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as testingMod from '../../skills/autoskill/app/autoskill/testing/index.mts';

const PHASES = testingMod.PHASES;
const NEXT_PHASE: Readonly<Record<string, string>> = Object.freeze({
  [PHASES.INITIALIZED]: PHASES.DISCOVERING,
  [PHASES.DISCOVERING]: PHASES.DESIGNING,
  [PHASES.DESIGNING]: PHASES.REVIEWING,
  [PHASES.REVIEWING]: PHASES.READY,
  [PHASES.READY]: PHASES.EXECUTING,
  [PHASES.EXECUTING]: PHASES.VERIFYING,
  [PHASES.VERIFYING]: PHASES.AUDITING,
  [PHASES.AUDITING]: PHASES.COMPLETED,
});
const ROLLBACK_SOURCES: ReadonlySet<string> = new Set([PHASES.EXECUTING, PHASES.VERIFYING, PHASES.AUDITING]);

interface LifecycleProject {
  id: string;
}

interface LifecycleState {
  phase: string;
  design_version: number;
  design_hash: string;
}

interface DesignCase {
  case_id: string;
  feature_id: string;
  scenario_id: string;
  module: string;
  title: string;
  preconditions: string;
  steps: string[];
  expected: string[];
}

interface DesignPlan {
  features: Array<{ feature_id: string; module: string; name: string }>;
  cases: DesignCase[];
}

interface LifecycleSnapshot {
  readonly phase: string;
  readonly design_version: number;
  readonly design_hash: string;
  readonly task_b_phase: string;
  readonly task_b_version: number;
}

type LifecycleAction =
  | { readonly op: 'advance_a' }
  | { readonly op: 'advance_b' }
  | { readonly op: 'illegal_execute_check' }
  | { readonly op: 'rollback_designing' }
  | { readonly op: 'rollback_discovering' };

type AdvanceReply = {
  readonly ok: boolean;
  readonly taskId: string;
  readonly before: string;
  readonly phase: string;
  readonly peerUnchanged: boolean;
};

type IllegalJumpReply = {
  readonly allowed: boolean;
  readonly before: string;
  readonly phase: string;
};

type RollbackReply =
  | { readonly ok: false; readonly before: string; readonly phase: string }
  | { readonly ok: true; readonly upgraded: false; readonly before: string; readonly phase: string }
  | {
      readonly ok: true;
      readonly upgraded: true;
      readonly before: string;
      readonly phase: string;
      readonly oldVer: number;
      readonly newVer: number;
      readonly staleModifiedValid: boolean;
      readonly unchangedValid: boolean;
    };

type LifecycleReply = AdvanceReply | IllegalJumpReply | RollbackReply;

interface LifecycleModelState {
  lastAction: LifecycleAction['op'] | null;
  lastReply: LifecycleReply | null;
}

class LifecycleTrialApp {
  readonly root: string;
  readonly bug: string;
  readonly project: LifecycleProject;
  readonly taskA: string;
  readonly taskB: string;
  revCounter: number;
  lastModifiedVersion: number;

  constructor(root: string, bug: string) {
    this.root = root;
    this.bug = bug;
    mkdirSync(root, { recursive: true });
    database.init(root);
    this.project = paths.withWorkspace(root, () =>
      projects.create('mbt-lifecycle', 'https://mbt.example.test', 'mbt', null, root),
    ) as unknown as LifecycleProject;
    this.taskA = 'mbt-task-a';
    this.taskB = 'mbt-task-b';
    this.revCounter = 0;
    this.lastModifiedVersion = 0;
  }

  inRoot<T>(fn: () => T): T {
    return paths.withWorkspace(this.root, fn);
  }

  observeAll(): LifecycleSnapshot {
    return this.inRoot(() => {
      const a = testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root }) as LifecycleState;
      const b = testingMod.getLifecycle(this.project.id, { taskId: this.taskB, root: this.root }) as LifecycleState;
      return {
        phase: a.phase,
        design_version: a.design_version,
        design_hash: a.design_hash,
        task_b_phase: b.phase,
        task_b_version: b.design_version,
      };
    });
  }

  ensureInitialDesignFrozen(taskId: string): LifecycleState {
    return this.inRoot(() => {
      const dp = testingMod.getDesignPlan(this.project.id, { taskId, root: this.root }) as unknown as DesignPlan;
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
      return testingMod.freezeDesignPlan(this.project.id, {}, { taskId, root: this.root }) as LifecycleState;
    });
  }

  advance(which: 'a' | 'b' = 'a'): AdvanceReply {
    const taskId = which === 'b' ? this.taskB : this.taskA;
    const beforePeer = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, {
        taskId: which === 'b' ? this.taskA : this.taskB,
        root: this.root,
      }),
    ) as LifecycleState;
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId, root: this.root }),
    ) as LifecycleState;
    const target = NEXT_PHASE[current.phase];
    if (!target) return { ok: false, taskId, before: current.phase, phase: current.phase, peerUnchanged: true };
    if (target === PHASES.READY) {
      const frozen = this.ensureInitialDesignFrozen(taskId);
      const afterPeer = this.inRoot(() =>
        testingMod.getLifecycle(this.project.id, {
          taskId: which === 'b' ? this.taskA : this.taskB,
          root: this.root,
        }),
      ) as LifecycleState;
      return {
        ok: true,
        taskId,
        before: current.phase,
        phase: frozen.phase,
        peerUnchanged: beforePeer.phase === afterPeer.phase && beforePeer.design_hash === afterPeer.design_hash,
      };
    }
    if (target === PHASES.COMPLETED) {
      this.inRoot(() => {
        const lc = testingMod.getLifecycle(this.project.id, { taskId, root: this.root }) as LifecycleState;
        const dp = testingMod.getDesignPlan(this.project.id, { taskId, root: this.root }) as unknown as DesignPlan;
        for (const c of dp.cases) {
          testingMod.recordCaseVerification(
            this.project.id,
            c.case_id,
            { status: 'Pass', designVersion: lc.design_version, designHash: lc.design_hash },
            { taskId, root: this.root },
          );
        }
      });
    }
    const next = this.inRoot(() =>
      testingMod.transitionLifecycle(this.project.id, target, { taskId, root: this.root }),
    ) as LifecycleState;
    if (next.phase === PHASES.EXECUTING && which === 'a') {
      this.inRoot(() => {
        const lc = testingMod.getLifecycle(this.project.id, { taskId, root: this.root }) as LifecycleState;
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
    ) as LifecycleState;
    return {
      ok: true,
      taskId,
      before: current.phase,
      phase: next.phase,
      peerUnchanged: beforePeer.phase === afterPeer.phase && beforePeer.design_hash === afterPeer.design_hash,
    };
  }

  attemptIllegalJumpToExecuting(): IllegalJumpReply {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root }),
    ) as LifecycleState;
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

  rollbackAndUpgradeDesign(targetPhase: string): RollbackReply {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskA, root: this.root }),
    ) as LifecycleState;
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
      }) as LifecycleState;
      if (targetPhase === PHASES.DESIGNING) {
        const dp = testingMod.getDesignPlan(this.project.id, { taskId: this.taskA, root: this.root }) as unknown as DesignPlan;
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
        ) as LifecycleState;
        this.lastModifiedVersion = frozen.design_version;
        const staleModifiedValid = Boolean(
          testingMod.isCaseEvidenceValid(
            this.project.id,
            'TC-001',
            { designVersion: oldVer },
            { taskId: this.taskA, root: this.root },
          ),
        );
        const unchangedValid = Boolean(
          testingMod.isCaseEvidenceValid(
            this.project.id,
            'TC-002',
            { designVersion: oldVer },
            { taskId: this.taskA, root: this.root },
          ),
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

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
  }
}

const lifecycleHost = host<LifecycleTrialApp, LifecycleAction, LifecycleReply, LifecycleSnapshot>({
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

const lifecycleModel = test<LifecycleAction, LifecycleModelState, { readonly lifecycle: typeof lifecycleHost }>({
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
      choice<LifecycleAction>({ op: 'advance_a' }, 5),
      choice<LifecycleAction>({ op: 'advance_b' }, 2),
      choice<LifecycleAction>({ op: 'illegal_execute_check' }, 3),
    ];
    if (ROLLBACK_SOURCES.has(snap.phase)) {
      out.push(choice<LifecycleAction>({ op: 'rollback_discovering' }, 2));
      out.push(choice<LifecycleAction>({ op: 'rollback_designing' }, 3));
    }
    return out;
  },

  act(w, action) {
    w.hosts.lifecycle.send(action);
  },

  reply(w, sent, rawReply) {
    w.state.lastAction = sent.action.op;
    w.state.lastReply = rawReply as LifecycleReply;
  },

  check(w) {
    const snap = w.snapshots.lifecycle;
    const validPhases: string[] = Object.values(PHASES);
    assert(validPhases.includes(snap.phase), 'valid-lifecycle-phase', `Unknown phase ${snap.phase}`);
    assert(
      validPhases.includes(snap.task_b_phase),
      'valid-peer-task-phase',
      `Unknown peer task phase ${snap.task_b_phase}`,
    );

    const r = w.state.lastReply;
    if ((w.state.lastAction === 'advance_a' || w.state.lastAction === 'advance_b') && r && 'peerUnchanged' in r) {
      assert(r.peerUnchanged, 'multi-task-session-isolation', 'Peer task state was mutated across sessions');
    }
    if (w.state.lastAction === 'illegal_execute_check' && r && 'allowed' in r) {
      const preFreeze: string[] = [PHASES.INITIALIZED, PHASES.DISCOVERING, PHASES.DESIGNING, PHASES.REVIEWING];
      if (preFreeze.includes(r.before) && !snap.design_hash) {
        assert(
          !r.allowed,
          'no-execution-before-design-freeze',
          `Executed illegally while in phase ${r.before}`,
        );
      }
    }
    if (w.state.lastAction === 'rollback_discovering' && r && 'ok' in r && r.ok) {
      expect(snap.phase, 'incremental-returns-to-discovering').toEqual(PHASES.DISCOVERING);
    }
    if (w.state.lastAction === 'rollback_designing' && r && 'ok' in r && r.ok && 'upgraded' in r && r.upgraded) {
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
