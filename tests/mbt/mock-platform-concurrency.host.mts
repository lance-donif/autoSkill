import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { serveTests } from '@anomaly/tear/host';
import { assert, choice, expect, host, test } from '@anomaly/tear/mbt';
import { simulateCompactionRecovery } from '../../plugin/host-compaction.mts';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as platformAccounts from '../../skills/autoskill/app/autoskill/platform-accounts.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import * as requestReceipts from '../../skills/autoskill/app/autoskill/request-receipts.mts';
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
const EXECUTABLE_PHASES: ReadonlySet<string> = new Set([PHASES.READY, PHASES.EXECUTING]);
const AGENT_IDS = Object.freeze(['agent-01', 'agent-02', 'agent-03'] as const);
const ACCOUNT_IDS = Object.freeze(['acc-buyer-01', 'acc-operator-02'] as const);
const BUG_SWITCHES = Object.freeze(['stock_not_deducted', 'soft_200_error'] as const);

type AgentId = (typeof AGENT_IDS)[number];
type AccountId = (typeof ACCOUNT_IDS)[number];
type BugSwitch = (typeof BUG_SWITCHES)[number];
type SubmitVariant = 'v1' | 'v2';

interface ConcurrencyProject {
  id: string;
}

interface ConcurrencyLifecycle {
  phase: string;
  design_version: number;
  design_hash: string;
}

interface LeaseEntry {
  account_id: string;
  holder_id: string;
}

interface SavedCaseEntry {
  id: string;
}

interface DesignCaseItem {
  case_id?: string;
  id?: string;
  feature_id: string;
  scenario_id: string;
  module: string;
  title: string;
  preconditions: string;
  steps: string[];
  expected: string[];
}

interface DesignPlanState {
  cases: DesignCaseItem[];
}

interface LeaseAcquireResult {
  leased?: boolean;
  account_id?: string | null;
  holder_id?: string | null;
  reason?: string | null;
}

interface LeaseReleaseResult {
  released?: boolean;
  account_ids?: string[];
}

interface ReceiptReplayResult {
  case_id: string;
}

interface ReceiptRow {
  cnt?: number;
}

interface ParsedCompactionState {
  project_id?: string;
  agent_id?: string;
  phase?: string;
  design_version?: number;
  design_hash?: string;
  write_receipts_total?: number;
}

interface AgentHistoryEvent {
  project_id: string;
  task_id: string;
  agent_id: string;
  goal?: string;
  phase: string;
  design_version?: number;
  design_hash?: string;
  frozen_case_ids?: string[];
  operation?: string;
  request_id?: string;
  request_state?: string;
  data?: Record<string, unknown>;
}

interface ConcurrencySnapshot {
  readonly phase: string;
  readonly design_version: number;
  readonly design_frozen: boolean;
  readonly leases: readonly LeaseEntry[];
  readonly saved_case_ids: readonly string[];
  readonly saved_case_count: number;
  readonly receipt_count: number;
  readonly active_bugs: readonly string[];
  readonly compaction_count: number;
}

type ConcurrencyAction =
  | { readonly op: 'acquire_lease'; readonly agentId: AgentId }
  | { readonly op: 'release_lease'; readonly agentId: string }
  | { readonly op: 'advance_lifecycle' }
  | { readonly op: 'rollback_designing' }
  | { readonly op: 'submit_case'; readonly agentId: AgentId; readonly slot: number; readonly variant: SubmitVariant }
  | { readonly op: 'compact_recover'; readonly agentId: AgentId }
  | { readonly op: 'toggle_bug'; readonly bugId: BugSwitch };

type AcquireLeaseReply = {
  readonly ok: true;
  readonly leased: boolean;
  readonly account_id: string | null;
  readonly holder_id: string | null;
  readonly reason: string | null;
};

type ReleaseLeaseReply = {
  readonly ok: true;
  readonly released: boolean;
  readonly released_ids: string[];
};

type AdvanceLifecycleReply = {
  readonly ok: boolean;
  readonly before: string;
  readonly phase: string;
  readonly design_version: number;
};

type RollbackDesigningReply = {
  readonly ok: boolean;
  readonly before: string;
  readonly phase: string;
};

type SubmitCaseReply = {
  readonly ok: boolean;
  readonly code: string | null;
  readonly idempotent: boolean;
  readonly case_id: string | null;
};

type CompactRecoverReply = {
  readonly ok: true;
  readonly has_prefix: boolean;
  readonly project_id: string | null;
  readonly agent_id: string | null;
  readonly phase: string | null;
  readonly design_version: number;
  readonly has_design_hash: boolean;
  readonly write_receipts_total: number;
};

type ToggleBugReply = {
  readonly ok: boolean;
  readonly bug_id?: string;
  readonly active: boolean;
  readonly active_bugs: string[];
};

type ConcurrencyReply =
  | AcquireLeaseReply
  | ReleaseLeaseReply
  | AdvanceLifecycleReply
  | RollbackDesigningReply
  | SubmitCaseReply
  | CompactRecoverReply
  | ToggleBugReply;

interface ExpectedLease {
  leased: boolean;
  accountId: AccountId | null;
}

interface ExpectedSubmit {
  ok: boolean;
  code: string | null;
  idempotent: boolean;
  caseId?: string;
}

interface ReferenceModelState {
  phase: string;
  designVersion: number;
  designFrozen: boolean;
  leasesByAccount: Record<AccountId, string | null>;
  receiptsByScopeKey: Record<string, SubmitVariant>;
  agentReceiptCounts: Record<AgentId, number>;
  savedCases: string[];
  activeBugs: string[];
  compactionCount: number;
  lastAction: ConcurrencyAction | null;
  lastReply: ConcurrencyReply | null;
  lastExpectedLease?: ExpectedLease;
  lastExpectedRelease?: boolean;
  lastExpectedSubmit?: ExpectedSubmit;
}

const ALL_MODELED_EDGES = Object.freeze([
  'lifecycle:INITIALIZED->DISCOVERING',
  'lifecycle:DISCOVERING->DESIGNING',
  'lifecycle:DESIGNING->REVIEWING',
  'lifecycle:REVIEWING->READY',
  'lifecycle:READY->EXECUTING',
  'lifecycle:EXECUTING->VERIFYING',
  'lifecycle:VERIFYING->AUDITING',
  'lifecycle:AUDITING->COMPLETED',
  'rollback:to_DESIGNING',
  'lease:acquired',
  'lease:contention_rejected',
  'lease:released',
  'submit:gate_blocked',
  'submit:created',
  'submit:idempotent_replay',
  'submit:conflict_rejected',
  'compaction:recovered',
  'bug:toggled_on',
  'bug:toggled_off',
]);

let trialCounter = 0;

function recordEdge(edgeName: string): void {
  const outPath = process.env.MBT_COVERAGE_OUT;
  if (!outPath) return;
  try {
    appendFileSync(outPath, `${edgeName}\n`, 'utf8');
  } catch {
    // Best-effort coverage log when running local edge audit.
  }
}

function buildInitialDesignCases(): DesignCaseItem[] {
  const cases: DesignCaseItem[] = [];
  for (const agentId of AGENT_IDS) {
    const tag = agentId.slice(-2);
    for (const slot of [1, 2]) {
      const cid = `TC-SUB-${tag}-${slot}`;
      cases.push({
        case_id: cid,
        id: cid,
        feature_id: 'F-ORDER-01',
        scenario_id: `S-${tag}-${slot}`,
        module: '订单并发中心',
        title: `并发订单校验_${cid}`,
        preconditions: '订单网关在线且租约账号就绪',
        steps: [`智能体 ${agentId} 提交订单请求槽位 ${slot}`],
        expected: ['订单接口返回 201 且账本一致'],
      });
    }
  }
  return cases;
}

function ensureWorkflowTable(root: string): void {
  database.withConnection(
    (conn) => {
      conn.exec(requestReceipts.SCHEMA);
    },
    { root },
  );
}

function seedAccountsAndProject(root: string): ConcurrencyProject {
  const project = paths.withWorkspace(root, () =>
    projects.create('mbt-concurrency-platform', 'https://mbt-concurrency.example.test', '电商', 'mbt-conc-proj', root),
  ) as unknown as ConcurrencyProject;
  platformAccounts.upsertPlatform(
    'mbt-shop-plat',
    {
      name: '并发商城测试平台',
      login_url: 'https://mbt-concurrency.example.test/login',
      auth_mode: 'account_password',
    },
    root,
  );
  platformAccounts.upsertAccount(
    'acc-buyer-01',
    {
      platform_id: 'mbt-shop-plat',
      username: 'mock_buyer_01',
      password: 'mock-pass-buyer-01',
      label: '并发买家一号',
    },
    root,
  );
  platformAccounts.upsertAccount(
    'acc-operator-02',
    {
      platform_id: 'mbt-shop-plat',
      username: 'mock_operator_02',
      password: 'mock-pass-operator-02',
      label: '并发运营二号',
    },
    root,
  );
  projects.updateProject(
    project.id,
    {
      environments: [
        {
          id: 'env-test',
          name: '并发测试环境',
          base_url: 'https://mbt-concurrency.example.test',
          platform_id: 'mbt-shop-plat',
          account_ids: [...ACCOUNT_IDS],
          default_account_id: ACCOUNT_IDS[0],
        },
      ],
      active_environment_id: 'env-test',
    },
    root,
  );
  return project;
}

class ConcurrencyTrialApp {
  readonly root: string;
  readonly bug: string;
  readonly project: ConcurrencyProject;
  readonly taskId: string;
  revCounter: number;
  dupCounter: number;
  compactionCount: number;
  readonly activeBugs: Set<string>;
  readonly buggyExtraHolders: Map<string, string>;
  readonly agentHistory: Map<string, AgentHistoryEvent[]>;

  constructor(root: string, bug: string) {
    this.root = root;
    this.bug = bug;
    mkdirSync(root, { recursive: true });
    database.init(root);
    ensureWorkflowTable(root);
    this.project = seedAccountsAndProject(root);
    this.taskId = 'mbt-conc-task';
    this.revCounter = 0;
    this.dupCounter = 0;
    this.compactionCount = 0;
    this.activeBugs = new Set();
    this.buggyExtraHolders = new Map();
    this.agentHistory = new Map(
      AGENT_IDS.map((id) => [
        id,
        [
          {
            project_id: this.project.id,
            task_id: this.taskId,
            agent_id: id,
            goal: '多智能体门控并发状态机验证',
            phase: PHASES.INITIALIZED,
          },
        ],
      ]),
    );
  }

  inRoot<T>(fn: () => T): T {
    return paths.withWorkspace(this.root, fn);
  }

  pushAgentLifecycleEvent(lc: ConcurrencyLifecycle, extra: Partial<AgentHistoryEvent> = {}): void {
    const dp = this.inRoot(() =>
      testingMod.getDesignPlan(this.project.id, { taskId: this.taskId, root: this.root }),
    ) as unknown as DesignPlanState;
    const frozenIds = dp.cases
      .map((c) => c.case_id || c.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    for (const id of AGENT_IDS) {
      const list = this.agentHistory.get(id);
      if (!list) continue;
      list.push({
        project_id: this.project.id,
        task_id: this.taskId,
        agent_id: id,
        phase: lc.phase,
        design_version: Number(lc.design_version ?? 0),
        design_hash: lc.design_hash,
        ...(frozenIds.length ? { frozen_case_ids: frozenIds } : {}),
        ...extra,
      });
    }
  }

  observeAll(): ConcurrencySnapshot {
    return this.inRoot(() => {
      const lc = testingMod.getLifecycle(this.project.id, { taskId: this.taskId, root: this.root }) as ConcurrencyLifecycle;
      const rawLeases = platformAccounts.listAccountLeases(this.project.id, this.root) as LeaseEntry[];
      const leases: LeaseEntry[] = rawLeases.map((item) => ({
        account_id: item.account_id,
        holder_id: item.holder_id,
      }));
      for (const [holderId, accId] of this.buggyExtraHolders.entries()) {
        if (!leases.some((l) => l.holder_id === holderId && l.account_id === accId)) {
          leases.push({ account_id: accId, holder_id: holderId });
        }
      }
      leases.sort((a, b) => a.account_id.localeCompare(b.account_id) || a.holder_id.localeCompare(b.holder_id));

      const savedCaseIds = (projects.cases(this.project.id, { root: this.root }) as SavedCaseEntry[])
        .map((c) => c.id)
        .sort();
      const receiptRow = database.one('SELECT COUNT(*) AS cnt FROM workflow_requests', [], this.root) as ReceiptRow | null | undefined;

      return {
        phase: lc.phase,
        design_version: Number(lc.design_version ?? 0),
        design_frozen: Boolean(lc.design_hash),
        leases,
        saved_case_ids: savedCaseIds,
        saved_case_count: savedCaseIds.length,
        receipt_count: Number(receiptRow?.cnt ?? 0),
        active_bugs: [...this.activeBugs].sort(),
        compaction_count: this.compactionCount,
      };
    });
  }

  acquireLease(agentId: AgentId): AcquireLeaseReply {
    if (this.bug === 'double-account-lease') {
      const current = platformAccounts.listAccountLeases(this.project.id, this.root) as LeaseEntry[];
      const primaryLease = current.find((l) => l.account_id === ACCOUNT_IDS[0]);
      const alreadyHolds = current.some((l) => l.holder_id === agentId);
      if (primaryLease && primaryLease.holder_id !== agentId && !alreadyHolds) {
        this.buggyExtraHolders.set(agentId, ACCOUNT_IDS[0]);
        return {
          ok: true,
          leased: true,
          account_id: ACCOUNT_IDS[0],
          holder_id: agentId,
          reason: null,
        };
      }
    }
    const res = platformAccounts.acquireAccountLease(this.project.id, agentId, {
      accountIds: [...ACCOUNT_IDS],
      ttlMs: 300_000,
      root: this.root,
    } as unknown as Parameters<typeof platformAccounts.acquireAccountLease>[2]) as LeaseAcquireResult;
    recordEdge(res.leased ? 'lease:acquired' : 'lease:contention_rejected');
    return {
      ok: true,
      leased: Boolean(res.leased),
      account_id: res.account_id ?? null,
      holder_id: res.holder_id ?? null,
      reason: res.reason ?? null,
    };
  }

  releaseLease(agentId: string): ReleaseLeaseReply {
    const hadBuggy = this.buggyExtraHolders.delete(agentId);
    const res = platformAccounts.releaseAccountLease(this.project.id, agentId, { root: this.root }) as LeaseReleaseResult;
    const released = Boolean(res.released || hadBuggy);
    if (released) recordEdge('lease:released');
    return {
      ok: true,
      released,
      released_ids: [...(res.account_ids ?? [])].sort(),
    };
  }

  ensureDesignFrozen(): ConcurrencyLifecycle {
    return this.inRoot(() => {
      const dp = testingMod.getDesignPlan(this.project.id, { taskId: this.taskId, root: this.root }) as unknown as DesignPlanState;
      if (!dp.cases.length) {
        testingMod.appendDesignPlan(
          this.project.id,
          {
            features: [{ feature_id: 'F-ORDER-01', module: '订单并发中心', name: '多智能体并发下单' }],
            cases: buildInitialDesignCases(),
          },
          { taskId: this.taskId, idempotencyKey: `${this.taskId}-seed`, root: this.root },
        );
      }
      return testingMod.freezeDesignPlan(this.project.id, {}, { taskId: this.taskId, root: this.root }) as ConcurrencyLifecycle;
    });
  }

  advanceLifecycle(): AdvanceLifecycleReply {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskId, root: this.root }),
    ) as ConcurrencyLifecycle;
    const target = NEXT_PHASE[current.phase];
    if (!target) {
      return { ok: false, before: current.phase, phase: current.phase, design_version: current.design_version };
    }
    if (target === PHASES.READY) {
      const frozen = this.ensureDesignFrozen();
      recordEdge(`lifecycle:${current.phase}->${frozen.phase}`);
      this.pushAgentLifecycleEvent(frozen);
      return {
        ok: true,
        before: current.phase,
        phase: frozen.phase,
        design_version: frozen.design_version,
      };
    }
    if (target === PHASES.COMPLETED) {
      this.inRoot(() => {
        const dp = testingMod.getDesignPlan(this.project.id, { taskId: this.taskId, root: this.root }) as unknown as DesignPlanState;
        for (const c of dp.cases) {
          const cid = c.case_id || c.id;
          if (!cid) continue;
          testingMod.recordCaseVerification(
            this.project.id,
            cid,
            { status: 'Pass', designVersion: current.design_version, designHash: current.design_hash },
            { taskId: this.taskId, root: this.root },
          );
        }
      });
    }
    const next = this.inRoot(() =>
      testingMod.transitionLifecycle(this.project.id, target, { taskId: this.taskId, root: this.root }),
    ) as ConcurrencyLifecycle;
    recordEdge(`lifecycle:${current.phase}->${next.phase}`);
    this.pushAgentLifecycleEvent(next);
    return {
      ok: true,
      before: current.phase,
      phase: next.phase,
      design_version: next.design_version,
    };
  }

  rollbackDesigning(): RollbackDesigningReply {
    const current = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskId, root: this.root }),
    ) as ConcurrencyLifecycle;
    if (!ROLLBACK_SOURCES.has(current.phase)) {
      return { ok: false, before: current.phase, phase: current.phase };
    }
    this.revCounter += 1;
    const rolled = this.inRoot(() => {
      testingMod.transitionLifecycle(this.project.id, PHASES.DESIGNING, {
        taskId: this.taskId,
        reason: `incremental-rev-${this.revCounter}`,
        root: this.root,
      });
      const cid = `TC-INC-${this.revCounter}`;
      testingMod.appendDesignPlan(
        this.project.id,
        {
          features: [{ feature_id: 'F-ORDER-01', module: '订单并发中心', name: '多智能体并发下单' }],
          cases: [
            {
              case_id: cid,
              id: cid,
              feature_id: 'F-ORDER-01',
              scenario_id: `S-INC-${this.revCounter}`,
              module: '订单并发中心',
              title: `增量回归场景_${this.revCounter}`,
              preconditions: '服务在线',
              steps: ['调用增量订单核验接口'],
              expected: ['返回 200'],
            },
          ],
        },
        { taskId: this.taskId, idempotencyKey: `inc-append-${this.revCounter}`, root: this.root },
      );
      return testingMod.getLifecycle(this.project.id, { taskId: this.taskId, root: this.root }) as ConcurrencyLifecycle;
    });
    recordEdge('rollback:to_DESIGNING');
    this.pushAgentLifecycleEvent(rolled);
    return { ok: true, before: current.phase, phase: rolled.phase };
  }

  persistCaseAndTransition(lc: ConcurrencyLifecycle, caseId: string, variant: SubmitVariant): ConcurrencyLifecycle {
    const apiCase = {
      ...builder.api_case(
        caseId,
        `并发接口订单用例_${caseId}_${variant}`,
        'POST',
        `/api/items?variant=${variant}`,
        { status: 201, json_equals: { '/ok': true } },
        {
          module: '订单并发中心',
          headers: { Authorization: 'Bearer mock-token-mbt-conc' },
          json: { title: `订单_${caseId}`, amount: variant === 'v1' ? 180 : 260, quantity: 1 },
        } as unknown as Parameters<typeof builder.api_case>[5],
      ),
      preconditions: '订单服务在线且设计已冻结',
      steps: [`发送 ${variant} 订单创建请求`],
      expected: '返回 HTTP 201 且订单持久化',
      requirement_ids: ['REQ-MBT-01'],
      extensions: {
        design_version: lc.design_version,
        design_binding: {
          project_id: this.project.id,
          task_id: this.taskId,
          case_id: caseId,
          design_version: lc.design_version,
          design_hash: lc.design_hash,
        },
      },
    };
    projects.saveCases(this.project.id, [apiCase], {
      requirementRecords: [{ id: 'REQ-MBT-01', module: '订单并发中心', title: '并发订单入库规格', source: 'spec' }],
      root: this.root,
    });
    let nextLc = lc;
    if (lc.phase === PHASES.READY) {
      nextLc = testingMod.transitionLifecycle(this.project.id, PHASES.EXECUTING, {
        taskId: this.taskId,
        root: this.root,
      }) as ConcurrencyLifecycle;
      recordEdge('lifecycle:READY->EXECUTING');
    }
    return nextLc;
  }

  submitCase(agentId: AgentId, slot: number, variant: SubmitVariant): SubmitCaseReply {
    try {
      const gate = testingMod.assertDesignReadyForExecution({
        projectId: this.project.id,
        taskId: this.taskId,
        root: this.root,
      }) as { lifecycle: ConcurrencyLifecycle };
      const lc = gate.lifecycle;
      const scope = `${this.project.id}:${agentId}`;
      const reqKey = `req-slot-${slot}`;
      const baseCaseId = `TC-SUB-${agentId.slice(-2)}-${slot}`;
      const payload = { case_id: baseCaseId, variant };

      if (this.bug === 'duplicate-submit-on-retry') {
        this.dupCounter += 1;
        const dupId = `${baseCaseId}-DUP${this.dupCounter}`;
        this.inRoot(() => this.persistCaseAndTransition(lc, dupId, variant));
        return { ok: true, code: null, idempotent: false, case_id: dupId };
      }

      const existing = this.inRoot(() =>
        database.withConnection(
          (conn) => requestReceipts.request(conn, scope, reqKey, 'case.submit', payload),
          { root: this.root },
        ),
      );
      if (existing) {
        const cached = requestReceipts.replay(existing) as ReceiptReplayResult;
        recordEdge('submit:idempotent_replay');
        return { ok: true, code: null, idempotent: true, case_id: cached.case_id };
      }
      const nextLc = this.inRoot(() => this.persistCaseAndTransition(lc, baseCaseId, variant));
      const savedResp = this.inRoot(() =>
        database.withConnection(
          (conn) =>
            requestReceipts.receipt(conn, scope, reqKey, {
              case_id: baseCaseId,
              variant,
              design_version: nextLc.design_version,
            }),
          { root: this.root },
        ),
      ) as ReceiptReplayResult;
      const history = this.agentHistory.get(agentId);
      if (history) {
        history.push({
          operation: 'case.submit',
          request_id: reqKey,
          request_state: 'completed',
          project_id: this.project.id,
          task_id: this.taskId,
          agent_id: agentId,
          phase: nextLc.phase,
          design_version: nextLc.design_version,
          design_hash: nextLc.design_hash,
          data: { published_ids: [baseCaseId] },
        });
      }
      recordEdge('submit:created');
      return { ok: true, code: null, idempotent: false, case_id: savedResp.case_id };
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
          ? error.code
          : 'submit_error';
      if (code === 'idempotency_conflict') recordEdge('submit:conflict_rejected');
      else {
        recordEdge('submit:gate_blocked');
      }
      return { ok: false, code, idempotent: false, case_id: null };
    }
  }

  compactAndRecover(agentId: AgentId): CompactRecoverReply {
    this.compactionCount += 1;
    const lc = this.inRoot(() =>
      testingMod.getLifecycle(this.project.id, { taskId: this.taskId, root: this.root }),
    ) as ConcurrencyLifecycle;
    this.pushAgentLifecycleEvent(lc);
    const events = this.agentHistory.get(agentId) ?? [];
    const recovered = simulateCompactionRecovery(events, { tier: '128k' }) as { recoveryText: string };
    const prefixIdx = recovered.recoveryText.indexOf('{');
    const parsed = (prefixIdx >= 0 ? JSON.parse(recovered.recoveryText.slice(prefixIdx)) : {}) as ParsedCompactionState;
    recordEdge('compaction:recovered');
    return {
      ok: true,
      has_prefix: recovered.recoveryText.includes('[压缩恢复状态]'),
      project_id: parsed.project_id ?? null,
      agent_id: parsed.agent_id ?? null,
      phase: parsed.phase ?? null,
      design_version: parsed.design_version ?? 0,
      has_design_hash: Boolean(parsed.design_hash),
      write_receipts_total: Number(parsed.write_receipts_total ?? 0),
    };
  }

  toggleBug(bugId: BugSwitch): ToggleBugReply {
    if (!BUG_SWITCHES.includes(bugId)) {
      return { ok: false, active: false, active_bugs: [...this.activeBugs].sort() };
    }
    let active = false;
    if (this.activeBugs.has(bugId)) {
      this.activeBugs.delete(bugId);
      recordEdge('bug:toggled_off');
    } else {
      this.activeBugs.add(bugId);
      active = true;
      recordEdge('bug:toggled_on');
    }
    return {
      ok: true,
      bug_id: bugId,
      active,
      active_bugs: [...this.activeBugs].sort(),
    };
  }

  act(action: ConcurrencyAction): ConcurrencyReply {
    if (action.op === 'acquire_lease') return this.acquireLease(action.agentId);
    if (action.op === 'release_lease') return this.releaseLease(action.agentId);
    if (action.op === 'advance_lifecycle') return this.advanceLifecycle();
    if (action.op === 'rollback_designing') return this.rollbackDesigning();
    if (action.op === 'submit_case') return this.submitCase(action.agentId, action.slot, action.variant);
    if (action.op === 'compact_recover') return this.compactAndRecover(action.agentId);
    return this.toggleBug(action.bugId);
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 4 });
  }
}

const concurrencyHost = host<ConcurrencyTrialApp, ConcurrencyAction, ConcurrencyReply, ConcurrencySnapshot>({
  open: (ctx) => {
    trialCounter += 1;
    return new ConcurrencyTrialApp(join(ctx.dataDir, `conc-trial-${trialCounter}`), ctx.bug ?? '');
  },
  act: (app, action) => app.act(action),
  observe: (app) => app.observeAll(),
  close: (app) => app.dispose(),
});

function createReferenceModelState(): ReferenceModelState {
  return {
    phase: PHASES.INITIALIZED,
    designVersion: 0,
    designFrozen: false,
    leasesByAccount: {
      'acc-buyer-01': null,
      'acc-operator-02': null,
    },
    receiptsByScopeKey: {},
    agentReceiptCounts: {
      'agent-01': 0,
      'agent-02': 0,
      'agent-03': 0,
    },
    savedCases: [],
    activeBugs: [],
    compactionCount: 0,
    lastAction: null,
    lastReply: null,
  };
}

function expectedModelAcquire(st: ReferenceModelState, agentId: AgentId): ExpectedLease {
  for (const accId of ACCOUNT_IDS) {
    if (st.leasesByAccount[accId] === agentId) {
      return { leased: true, accountId: accId };
    }
  }
  for (const accId of ACCOUNT_IDS) {
    if (st.leasesByAccount[accId] === null) {
      return { leased: true, accountId: accId };
    }
  }
  return { leased: false, accountId: null };
}

function applyLeaseReplyToModel(
  st: ReferenceModelState,
  act: Extract<ConcurrencyAction, { op: 'acquire_lease' | 'release_lease' }>,
  reply: ConcurrencyReply,
): void {
  if (act.op === 'acquire_lease') {
    const expected = expectedModelAcquire(st, act.agentId);
    if (expected.leased && expected.accountId !== null) {
      st.leasesByAccount[expected.accountId] = act.agentId;
    }
    st.lastExpectedLease = expected;
    return;
  }
  for (const accId of ACCOUNT_IDS) {
    if (st.leasesByAccount[accId] === act.agentId) {
      st.leasesByAccount[accId] = null;
    }
  }
  st.lastExpectedRelease = 'released' in reply ? reply.released : undefined;
}

function applyLifecycleReplyToModel(
  st: ReferenceModelState,
  act: Extract<ConcurrencyAction, { op: 'advance_lifecycle' | 'rollback_designing' }>,
): void {
  if (act.op === 'advance_lifecycle') {
    const next = NEXT_PHASE[st.phase];
    if (!next) return;
    st.phase = next;
    if (next === PHASES.READY && !st.designFrozen) {
      st.designVersion += 1;
      st.designFrozen = true;
    }
    return;
  }
  if (ROLLBACK_SOURCES.has(st.phase)) {
    st.phase = PHASES.DESIGNING;
    st.designVersion += 1;
  }
}

function applySubmitReplyToModel(
  st: ReferenceModelState,
  act: Extract<ConcurrencyAction, { op: 'submit_case' }>,
): void {
  const gateOpen = EXECUTABLE_PHASES.has(st.phase) && st.designFrozen;
  if (!gateOpen) {
    st.lastExpectedSubmit = { ok: false, code: 'DESIGN_GATE_FAILED', idempotent: false };
    return;
  }
  const scopeKey = `${act.agentId}:req-slot-${act.slot}`;
  const existingVariant = st.receiptsByScopeKey[scopeKey];
  const caseId = `TC-SUB-${act.agentId.slice(-2)}-${act.slot}`;
  if (existingVariant === undefined) {
    st.receiptsByScopeKey[scopeKey] = act.variant;
    st.agentReceiptCounts[act.agentId] += 1;
    if (!st.savedCases.includes(caseId)) {
      st.savedCases = [...st.savedCases, caseId].sort();
    }
    if (st.phase === PHASES.READY) {
      st.phase = PHASES.EXECUTING;
    }
    st.lastExpectedSubmit = { ok: true, code: null, idempotent: false, caseId };
    return;
  }
  if (existingVariant === act.variant) {
    st.lastExpectedSubmit = { ok: true, code: null, idempotent: true, caseId };
    return;
  }
  st.lastExpectedSubmit = { ok: false, code: 'idempotency_conflict', idempotent: false };
}

function checkLeaseInvariants(st: { readonly leasesByAccount: Readonly<Record<AccountId, string | null>> }, snap: ConcurrencySnapshot): void {
  const expectedLeases: LeaseEntry[] = [];
  for (const accId of ACCOUNT_IDS) {
    const holder = st.leasesByAccount[accId];
    if (holder) expectedLeases.push({ account_id: accId, holder_id: holder });
  }
  expectedLeases.sort((a, b) => a.account_id.localeCompare(b.account_id));

  const seenAccounts = new Set<string>();
  const seenHolders = new Set<string>();
  for (const lease of snap.leases) {
    assert(
      !seenAccounts.has(lease.account_id),
      'exclusive-account-lease-invariant',
      `Account ${lease.account_id} leased to multiple agents simultaneously: ${JSON.stringify(snap.leases)}`,
    );
    assert(
      !seenHolders.has(lease.holder_id),
      'single-account-per-agent-invariant',
      `Agent ${lease.holder_id} holds multiple accounts simultaneously`,
    );
    seenAccounts.add(lease.account_id);
    seenHolders.add(lease.holder_id);
  }
  expect(snap.leases, 'reference-model-lease-parity').toEqual(expectedLeases);
}

function checkLastReplyInvariants(
  st: {
    readonly lastAction: ConcurrencyAction | null;
    readonly lastReply:
      | AcquireLeaseReply
      | { readonly ok: true; readonly released: boolean; readonly released_ids: readonly string[] }
      | AdvanceLifecycleReply
      | RollbackDesigningReply
      | SubmitCaseReply
      | CompactRecoverReply
      | { readonly ok: boolean; readonly bug_id?: string; readonly active: boolean; readonly active_bugs: readonly string[] }
      | null;
    readonly lastExpectedSubmit?: { readonly ok: boolean; readonly code: string | null; readonly idempotent: boolean; readonly caseId?: string };
    readonly agentReceiptCounts: Readonly<Record<AgentId, number>>;
  },
  snap: ConcurrencySnapshot,
): void {
  const act = st.lastAction;
  const rep = st.lastReply;
  if (!act || !rep) return;

  if (act.op === 'submit_case' && st.lastExpectedSubmit && 'idempotent' in rep) {
    const exp = st.lastExpectedSubmit;
    assert(
      rep.ok === exp.ok && rep.idempotent === exp.idempotent,
      'idempotent-case-submit-invariant',
      `Submit mismatch for ${JSON.stringify(act)}: expected ${JSON.stringify(exp)}, got ${JSON.stringify(rep)}`,
    );
    if (!exp.ok) {
      expect(rep.code, 'submit-rejection-code-parity').toEqual(exp.code);
    }
  }
  if (act.op === 'compact_recover' && 'has_prefix' in rep) {
    assert(rep.has_prefix, 'compaction-recovery-header-present', 'Missing [压缩恢复状态] prefix');
    expect(rep.phase, 'compaction-checkpoint-phase-parity').toEqual(snap.phase);
    expect(rep.design_version, 'compaction-checkpoint-version-parity').toEqual(snap.design_version);
    expect(rep.has_design_hash, 'compaction-checkpoint-hash-parity').toEqual(snap.design_frozen);
    expect(rep.write_receipts_total, 'compaction-checkpoint-receipts-parity').toEqual(
      st.agentReceiptCounts[act.agentId],
    );
  }
}

const concurrencyModel = test<ConcurrencyAction, ReferenceModelState, { readonly platform: typeof concurrencyHost }>({
  id: 'mock-platform-concurrency-state-machine',
  description:
    'Multi-agent account lease exclusivity, 9-state lifecycle gate, idempotent case.submit, compaction recovery, and defect switch parity',
  maxSteps: 18,
  concurrency: 2,
  bug: 'double-account-lease',
  hosts: { platform: concurrencyHost },

  state: createReferenceModelState,
  choices(w) {
    const snap = w.snapshots.platform;
    const out = [
      choice<ConcurrencyAction>({ op: 'advance_lifecycle' }, 5),
      choice<ConcurrencyAction>({ op: 'acquire_lease', agentId: 'agent-01' }, 3),
      choice<ConcurrencyAction>({ op: 'acquire_lease', agentId: 'agent-02' }, 3),
      choice<ConcurrencyAction>({ op: 'acquire_lease', agentId: 'agent-03' }, 3),
      choice<ConcurrencyAction>({ op: 'submit_case', agentId: 'agent-01', slot: 1, variant: 'v1' }, 3),
      choice<ConcurrencyAction>({ op: 'submit_case', agentId: 'agent-01', slot: 1, variant: 'v2' }, 2),
      choice<ConcurrencyAction>({ op: 'submit_case', agentId: 'agent-02', slot: 1, variant: 'v1' }, 3),
      choice<ConcurrencyAction>({ op: 'compact_recover', agentId: 'agent-01' }, 2),
      choice<ConcurrencyAction>({ op: 'toggle_bug', bugId: 'stock_not_deducted' }, 2),
      choice<ConcurrencyAction>({ op: 'toggle_bug', bugId: 'soft_200_error' }, 2),
    ];
    for (const lease of snap.leases) {
      out.push(choice<ConcurrencyAction>({ op: 'release_lease', agentId: lease.holder_id }, 2));
    }
    if (ROLLBACK_SOURCES.has(snap.phase)) {
      out.push(choice<ConcurrencyAction>({ op: 'rollback_designing' }, 3));
    }
    return out;
  },

  act(w, action) {
    w.hosts.platform.send(action);
  },

  reply(w, sent, rawReply) {
    const act = sent.action;
    const reply = rawReply as ConcurrencyReply;
    const st = w.state;
    st.lastAction = act;
    st.lastReply = reply;

    if (act.op === 'acquire_lease' || act.op === 'release_lease') {
      applyLeaseReplyToModel(st, act, reply);
      return;
    }
    if (act.op === 'advance_lifecycle' || act.op === 'rollback_designing') {
      applyLifecycleReplyToModel(st, act);
      return;
    }
    if (act.op === 'submit_case') {
      applySubmitReplyToModel(st, act);
      return;
    }
    if (act.op === 'compact_recover') {
      st.compactionCount += 1;
      return;
    }
    if (act.op === 'toggle_bug') {
      if (st.activeBugs.includes(act.bugId)) {
        st.activeBugs = st.activeBugs.filter((id) => id !== act.bugId);
      } else {
        st.activeBugs = [...st.activeBugs, act.bugId].sort();
      }
    }
  },

  check(w) {
    const snap = w.snapshots.platform;
    const st = w.state;

    expect(snap.phase, 'reference-model-phase-parity').toEqual(st.phase);
    expect(snap.design_version, 'reference-model-design-version-parity').toEqual(st.designVersion);
    expect(snap.design_frozen, 'reference-model-design-frozen-parity').toEqual(st.designFrozen);
    checkLeaseInvariants(st, snap);
    expect(snap.saved_case_ids, 'idempotent-case-submit-invariant').toEqual(st.savedCases);
    expect(snap.receipt_count, 'workflow-receipt-count-parity').toEqual(
      Object.keys(st.receiptsByScopeKey).length,
    );
    expect(snap.active_bugs, 'defect-switch-state-parity').toEqual(st.activeBugs);
    expect(snap.compaction_count, 'compaction-counter-parity').toEqual(st.compactionCount);
    checkLastReplyInvariants(st, snap);
  },
});

await serveTests([concurrencyModel]);
void ALL_MODELED_EDGES;
