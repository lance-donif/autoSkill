// Dedicated Node 24 HTTP load worker. Isolates concurrent load traffic from the dashboard and queue owner.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { readJsonStrict } from './files.mts';
import { fallbackCaseOutcome } from './load-outcome.mts';
import * as loadReport from './load-report.mts';
import * as projects from './projects.mts';
import * as api from './replay/api.mts';
import * as runner from './runner.mts';
import * as runtimeIdentity from './runtime-identity.mts';
import * as secrets from './secrets.mts';

type Rec = Record<string, unknown>;
type RunRow = Parameters<typeof runner.record>[0] & Rec;
type LoadCase = Record<string, unknown> & {
  id: string;
  title?: string;
  kind?: string;
  extensions?: {
    postconditions?: string[];
    [key: string]: unknown;
  };
};
type LoadSpec = {
  mode?: string;
  concurrency?: number;
  initial_concurrency?: number;
  max_concurrency?: number;
  step_concurrency?: number;
  step_duration_seconds?: number;
  duration_seconds?: number;
  ramp_up_seconds?: number;
  target_requests?: number;
  iterations?: number;
  driver_version?: string;
};
type LoadStage = {
  index: number;
  concurrency: number;
  start_ms: number;
  end_ms: number | null;
};
type ThreadSample = {
  time_ms: number;
  count: number;
};
type TaskStateLike = {
  caseOutcome?: (definition: unknown, result: unknown, options?: { evidenceValid?: boolean }) => string;
  case_outcome?: (definition: unknown, result: unknown, options?: { evidenceValid?: boolean }) => string;
} | null;
type HttpClientLike = ReturnType<typeof api.newClient>;
type PreparedRequestLike = {
  method: string;
  url: string;
  [key: string]: unknown;
};

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DispatchClosedError extends Error {
  constructor() {
    super('Dispatch closed');
    this.name = 'DispatchClosedError';
  }
}

class AsyncEvent {
  _set: boolean;
  _waiters: Array<() => void>;

  constructor() {
    this._set = false;
    this._waiters = [];
  }

  isSet(): boolean {
    return this._set;
  }

  set(): void {
    if (this._set) return;
    this._set = true;
    const waiters = this._waiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  wait(): Promise<void> {
    if (this._set) return Promise.resolve();
    return new Promise((resolve) => this._waiters.push(resolve));
  }
}

export class Campaign {
  run: RunRow;
  spec: LoadSpec;
  owner: number;
  taskStateMod: TaskStateLike;
  level: number;
  maximum: number;
  release: AsyncEvent;
  ready: Set<number>;
  startupMisses: Set<number>;
  misses: Map<number, number>;
  initialized: number;
  pendingLevel: number | null;
  registered: number;
  live: number;
  retired: number;
  iterations: number;
  samples: number;
  counts: { done: number; passed: number; failed: number; blocked: number };
  closed: boolean;
  ownerLost: boolean;
  nextHealth: number;
  deadline: number | null;
  stages: LoadStage[];
  threads: ThreadSample[];
  timelinePromise: Promise<void> | null;
  errors: string[];
  _onSpawnMore: ((count: number) => void) | null;

  constructor(run: RunRow, spec: LoadSpec, owner: number, { taskStateMod = null }: { taskStateMod?: TaskStateLike } = {}) {
    this.run = run;
    this.spec = spec;
    this.owner = owner;
    this.taskStateMod = taskStateMod;
    this.level = spec.concurrency ?? spec.initial_concurrency ?? 1;
    if (Object.hasOwn(spec, 'target_requests') && spec.target_requests !== undefined) {
      this.level = Math.min(this.level, spec.target_requests);
    }
    if (Object.hasOwn(spec, 'iterations') && spec.iterations !== undefined) {
      this.level = Math.min(this.level, spec.iterations);
    }
    this.maximum = spec.max_concurrency ?? this.level;
    this.release = new AsyncEvent();
    this.ready = new Set();
    this.startupMisses = new Set();
    this.misses = new Map();
    this.initialized = 0;
    this.pendingLevel = null;
    this.registered = 0;
    this.live = 0;
    this.retired = 0;
    this.iterations = 0;
    this.samples = 0;
    this.counts = { done: 0, passed: 0, failed: 0, blocked: 0 };
    this.closed = false;
    this.ownerLost = false;
    this.nextHealth = 0;
    this.deadline = null;
    this.stages = [];
    this.threads = [];
    this.timelinePromise = null;
    this.errors = [];
    this._onSpawnMore = null;
  }

  userCount(delta: number): number {
    this.live += delta;
    this.threads.push({ time_ms: Date.now(), count: this.live });
    if (delta > 0) this.registered += 1;
    else {
      this.retired += 1;
    }
    return this.registered;
  }

  initializedUser(): void {
    this.initialized += 1;
    if (this.pendingLevel && this.initialized >= this.pendingLevel) {
      this.pendingLevel = null;
      this.deadline = performance.now() + (this.spec.step_duration_seconds ?? 0) * 1000;
    }
  }

  stage(): void {
    const now = Date.now();
    const last = this.stages.at(-1);
    if (last) {
      last.end_ms = now;
    }
    this.stages.push({
      index: this.stages.length + 1,
      concurrency: this.level,
      start_ms: now,
      end_ms: null,
    });
    const seconds = this.spec.duration_seconds ?? this.spec.step_duration_seconds;
    this.deadline = seconds && !this.pendingLevel ? performance.now() + seconds * 1000 : null;
  }

  publish(): void {
    const threadsCopy = this.threads.map((t) => ({ ...t }));
    const stagesCopy = this.stages.map((s) => ({ ...s }));
    const runId = String(this.run.id);
    // Schedule timeline persistence asynchronously without blocking the rendezvous admission path.
    this.timelinePromise = Promise.resolve().then(() => {
      loadReport.writeTimeline(runId, { threads: threadsCopy, stages: stagesCopy });
    });
  }

  openWhenReady(): void {
    const count = Object.hasOwn(this.spec, 'iterations') ? 1 : this.level;
    const readyOrMissed = new Set([...this.ready, ...this.startupMisses]);
    if (this.closed || this.release.isSet() || readyOrMissed.size + this.retired < count) {
      return;
    }
    if (this.ready.size) {
      this.stage();
      this.release.set();
      this.publish();
    } else if (!Object.hasOwn(this.spec, 'iterations')) {
      this.noTargets();
    }
  }

  noTargets(): void {
    this.errors.push('整组虚拟用户未能发出目标请求，请检查前置用例和输入参数');
    this.stop();
  }

  async noProgress(user: number): Promise<void> {
    if (this.closed || Object.hasOwn(this.spec, 'iterations')) return;
    if (!this.release.isSet()) {
      this.startupMisses.add(user);
      this.openWhenReady();
      await this.release.wait();
      return;
    }
    if (this.spec.duration_seconds || this.spec.mode === 'stress') {
      await sleepMs(20);
      return;
    }
    this.misses.set(user, (this.misses.get(user) ?? 0) + 1);
    while ((this.misses.get(user) ?? 0) >= 2 && this.check()) {
      const vals = [...this.misses.values()];
      if (this.misses.size >= this.live && vals.length && Math.min(...vals) >= 2) {
        this.noTargets();
        return;
      }
      await sleepMs(20);
    }
  }

  stop(): void {
    if (!this.closed) {
      this.closed = true;
      const last = this.stages.at(-1);
      if (last) {
        last.end_ms = Date.now();
      }
      this.release.set();
    }
  }

  cancelled(): boolean {
    if (!runtimeIdentity.owns(this.owner, String(this.run.owner_identity ?? ''))) {
      this.ownerLost = true;
      return true;
    }
    const row = database.one('SELECT cancel,status,pid,owner_identity FROM runs WHERE id=?', [this.run.id as never]) as Rec | null | undefined;
    if (!row || row.pid !== this.owner || row.owner_identity !== this.run.owner_identity || row.status !== 'Running') {
      this.ownerLost = true;
      return true;
    }
    return Boolean(row.cancel);
  }

  check(): boolean {
    if (performance.now() >= this.nextHealth) {
      this.nextHealth = performance.now() + 20;
      if (this.cancelled()) this.stop();
    }
    if (!this.closed && this.deadline !== null && performance.now() >= this.deadline) {
      if (this.level === this.maximum) {
        this.stop();
      } else {
        const previousLevel = this.level;
        this.level = Math.min(this.maximum, this.level + (this.spec.step_concurrency ?? 0));
        this.pendingLevel = this.level;
        this.stage();
        if (typeof this._onSpawnMore === 'function') {
          this._onSpawnMore(this.level - previousLevel);
        }
        this.publish();
      }
    }
    return !this.closed;
  }

  async admit(user: number): Promise<[number, number]> {
    this.ready.add(user);
    this.openWhenReady();
    await this.release.wait();
    if (!this.check()) throw new DispatchClosedError();
    this.samples += 1;
    this.misses.clear();
    if (this.samples === this.spec.target_requests) {
      this.stop();
    }
    const last = this.stages.at(-1);
    return [last ? last.index : 0, this.level];
  }

  record(caseObj: LoadCase, outcome: Rec, prerequisite: boolean, started: string): void {
    if (this.ownerLost) return;
    runner.record(this.run, caseObj as Parameters<typeof runner.record>[1], outcome as Parameters<typeof runner.record>[2], prerequisite, started);
    if (prerequisite) return;
    const caseOutcomeFn = this.taskStateMod?.caseOutcome ?? this.taskStateMod?.case_outcome ?? fallbackCaseOutcome;
    const verdict = caseOutcomeFn(outcome, outcome, { evidenceValid: true });
    this.counts.done += 1;
    const bucket = verdict === 'pass' ? 'passed' : verdict === 'fail' ? 'failed' : 'blocked';
    this.counts[bucket] += 1;
    const total = Object.hasOwn(this.spec, 'iterations') ? this.run.total : this.counts.done;
    database.update('runs', String(this.run.id), { ...this.counts, total, current: caseObj.title });
  }

  async execute(): Promise<string> {
    const userTasks: Array<Promise<void>> = [];
    let spawned = 0;
    const spawnUsers = (count: number): void => {
      if (count <= 0) return;
      spawned += count;
      for (let i = 0; i < count; i += 1) {
        const user = new FrozenAPIUser(this);
        userTasks.push(user.run());
      }
    };
    this._onSpawnMore = spawnUsers;

    const ramp = this.spec.ramp_up_seconds ?? 0;
    const rate = ramp > 0 ? this.level / ramp : this.level;
    const intervalMs = ramp > 0 && this.level > 1 ? 1000 / rate : 0;

    const monitorLoop = (async () => {
      const start = performance.now();
      while (true) {
        if (spawned < this.level) {
          const targetSpawn = intervalMs > 0
            ? Math.min(this.level, Math.floor((performance.now() - start) / intervalMs) + 1)
            : this.level;
          if (targetSpawn > spawned) {
            spawnUsers(targetSpawn - spawned);
          }
        }
        this.check();
        this.openWhenReady();
        if (this.ownerLost || (!this.live && (this.closed || this.registered >= this.level))) {
          break;
        }
        await sleepMs(20);
      }
    })();

    try {
      await monitorLoop;
      await Promise.allSettled(userTasks);
    } finally {
      this.stop();
      if (this.timelinePromise) {
        await this.timelinePromise.catch(() => { /* ignore */ });
      }
      if (!this.ownerLost) {
        loadReport.writeTimeline(String(this.run.id), { threads: this.threads, stages: this.stages });
      }
    }
    if (!this.cancelled() && !this.samples && !this.errors.length) {
      this.errors.push('没有目标接口发出请求，请检查用例前置条件、凭据及变量');
    }
    return [...new Set(this.errors)].join('；');
  }
}

export class MeasuredSession extends runner.Session {
  campaign: Campaign;
  user: number;
  independent: HttpClientLike;
  sent: number;
  completingRequest: boolean;

  constructor(campaign: Campaign, user: number) {
    super(campaign.run as ConstructorParameters<typeof runner.Session>[0], true);
    this.campaign = campaign;
    this.user = user;
    this.independent = api.newClient(this.config);
    this.sent = 0;
    this.completingRequest = false;
  }

  override cancelRequested(): boolean {
    return this.completingRequest ? false : super.cancelRequested();
  }

  resetIteration(): void {
    this.variables = {
      ...structuredClone(this.manifest.variables),
      RAND: randomBytes(6).toString('hex'),
    };
    this.attempts.clear();
    (this.client.jar as unknown as { removeAllCookiesSync: () => void }).removeAllCookiesSync();
    this.sent = 0;
  }

  override async close(): Promise<void> {
    await this.independent.close();
    await this.client.close();
  }

  async requestCase(caseObj: LoadCase, selected: boolean): Promise<Rec> {
    let client: HttpClientLike = this.client as unknown as HttpClientLike;
    if (!projects.dependsOn(caseObj).length && caseObj.id !== this.auth.api_case) {
      client = this.independent;
      client.jar.removeAllCookiesSync();
    }
    const timing: Rec = {};
    const sendFn = selected
      ? (prepared: PreparedRequestLike) => loadReport.timedSend(client as Parameters<typeof loadReport.timedSend>[0], timing as Parameters<typeof loadReport.timedSend>[1], prepared as Parameters<typeof loadReport.timedSend>[2])
      : (prepared: PreparedRequestLike) => client.request(prepared.method, prepared.url, prepared);
    let denied = false;
    let stage: [number, number] | null = null;

    const outcome = await this.attempt(caseObj as Parameters<typeof this.attempt>[0], 'case', (async () => {
      try {
        return await api.runCase(client, caseObj as unknown as Parameters<typeof api.runCase>[1], this.config, this.variables, {
          admit: async () => {
            try {
              if (this.cancelRequested()) throw new DispatchClosedError();
              if (selected) {
                stage = await this.campaign.admit(this.user);
              } else if (!this.campaign.check()) {
                throw new DispatchClosedError();
              }
            } catch (err) {
              if (err instanceof DispatchClosedError) denied = true;
              throw err;
            }
            this.completingRequest = true;
          },
          sendPrepared: sendFn as Parameters<typeof api.runCase>[4] extends { sendPrepared?: infer F } ? F : never,
        });
      } catch (err) {
        if (err instanceof DispatchClosedError || denied) {
          return runner.blocked('已停止派发新请求', 'load_limit');
        }
        throw err;
      }
    }) as unknown as Parameters<typeof this.attempt>[2]).finally(() => {
      this.completingRequest = false;
    }) as Rec;

    if (denied || (outcome.status === 'Cancelled' && !outcome.target_started)) {
      throw new DispatchClosedError();
    }
    if (Object.keys(timing).length && stage) {
      const st = stage as [number, number];
      outcome.load_sample = { ...timing, stage: st[0], concurrency: st[1] };
    }
    if (client === this.independent) {
      const cookies = (client.jar.store as { getAllCookiesSync?: () => Array<{ secure?: boolean; domain?: string; path?: string }> }).getAllCookiesSync?.() ?? [];
      for (const cookie of cookies) {
        this.client.jar.setCookieSync(cookie as Parameters<typeof this.client.jar.setCookieSync>[0], `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path || '/'}`);
      }
    }
    const sample = outcome.load_sample;
    if (sample) {
      this.sent += 1;
      const attemptList = this.attempts.get(caseObj.id) as Array<{ ref: Rec }> | undefined;
      const lastAttempt = attemptList?.at(-1);
      if (lastAttempt) {
        lastAttempt.ref.load_sample = sample;
        // Also persist load_sample in the attempt receipt on disk for load_report.project().
        const ref = lastAttempt.ref;
        const folder = runner.evidenceDir(String(this.run.id));
        const attemptFile = `${folder}/attempts/${String(ref.id)}.json`;
        try {
          const receipt = readJsonStrict(attemptFile) as Rec;
          const receiptOutcome = (receipt.outcome ?? {}) as Rec;
          receiptOutcome.load_sample = sample;
          receipt.outcome = receiptOutcome;
          executionInputs.writeJson(attemptFile, receipt);
          ref.sha256 = executionInputs.contentHash(receipt);
        } catch {
          // Best effort update.
        }
      }
    }
    return outcome;
  }
}

export class FrozenAPIUser {
  campaign: Campaign;
  number: number;
  session: MeasuredSession | null;
  plan: Array<[string, ...unknown[]]>;

  constructor(campaign: Campaign) {
    this.campaign = campaign;
    this.number = 0;
    this.session = null;
    this.plan = [];
  }

  async run(): Promise<void> {
    this.number = this.campaign.userCount(1);
    try {
      this.session = new MeasuredSession(this.campaign, this.number);
      this.plan = runner.buildPlan(this.session.manifest.selected, this.session.cases) as Array<[string, ...unknown[]]>;
      this.campaign.initializedUser();
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Error';
      this.campaign.errors.push(`虚拟用户初始化失败：${name || 'Error'}`);
      this.campaign.stop();
      if (this.session) await this.session.close();
      this.campaign.userCount(-1);
      this.campaign.openWhenReady();
      return;
    }

    try {
      while (true) {
        const cont = await this.iteration();
        if (!cont) break;
      }
    } finally {
      try {
        if (this.session) await this.session.close();
      } finally {
        if (this.session) this.campaign.initialized -= 1;
        this.campaign.userCount(-1);
        this.campaign.openWhenReady();
      }
    }
  }

  async iteration(): Promise<boolean> {
    const campaign = this.campaign;
    const maxIter = campaign.spec.iterations ?? Infinity;
    if (!campaign.check() || campaign.iterations >= maxIter) {
      return false;
    }
    campaign.iterations += 1;
    const iter = campaign.iterations;
    const session = this.session;
    if (!session) return false;
    session.resetIteration();
    const outcomes = new Map<string, unknown>();
    const pending: Array<[string, Rec, string]> = [];

    try {
      return await secrets.withValues(session.manifest.credentials, async () => {
        for (const [identity] of this.plan) {
          if (!campaign.check()) break;
          const selected = session.manifest.selected.includes(identity);
          const caseObj = (session.cases as Record<string, LoadCase>)[identity];
          if (!caseObj) continue;
          const started = database.now();
          const broken = projects.dependsOn(caseObj).find((dep: string) => outcomes.get(dep) !== 'Pass');
          const outcome = broken
            ? runner.blocked(`前置用例 ${broken} 未通过，本用例没有执行`, 'prerequisite_failed')
            : await session.requestCase(caseObj, selected);
          const summary = await session.summarize(caseObj as Parameters<typeof session.summarize>[0], outcome as Parameters<typeof session.summarize>[1]) as Rec;
          outcomes.set(identity, summary.status);
          if (caseObj.extensions?.postconditions?.length) {
            pending.push([identity, summary, started]);
          } else {
            campaign.record(caseObj, { ...summary, load_user: this.number, load_iteration: iter }, !selected, started);
          }
        }
        if (!session.sent) {
          await campaign.noProgress(this.number);
        }
        return true;
      }) as unknown as boolean;
    } catch (error) {
      if (error instanceof DispatchClosedError) return false;
      const name = error instanceof Error ? error.name : 'Error';
      campaign.errors.push(`接口任务执行异常：${name || 'Error'}`);
      campaign.stop();
      return false;
    } finally {
      for (const [identity, src, started] of [...pending].reverse()) {
        let source = src;
        const caseObj = (session.cases as Record<string, LoadCase>)[identity];
        if (!caseObj) continue;
        const postconditions = caseObj.extensions?.postconditions ?? [];
        const rows = postconditions.map((target) => (
          database.one(
            "SELECT * FROM results WHERE run_id=? AND case_id=? AND json_extract(detail,'$.load_iteration')=?",
            [campaign.run.id as never, target as never, iter as never],
          ) as Rec | null
        ));
        if (rows.every((r): r is Rec => r !== null)) {
          const derived = await session.attempt(caseObj as Parameters<typeof session.attempt>[0], 'postcondition', () => (
            runner.postconditionOutcome(caseObj as Parameters<typeof runner.postconditionOutcome>[0], source as Parameters<typeof runner.postconditionOutcome>[1], rows as Parameters<typeof runner.postconditionOutcome>[2], { taskStateMod: campaign.taskStateMod })
          ));
          source = await session.summarize(caseObj as Parameters<typeof session.summarize>[0], derived as Parameters<typeof session.summarize>[1]) as Rec;
        } else {
          source = { ...source, reason: source.reason || '已停止派发，部分后置验证没有发出' };
        }
        campaign.record(
          caseObj,
          { ...source, load_user: this.number, load_iteration: iter },
          !session.manifest.selected.includes(identity),
          started,
        );
      }
    }
  }
}

export async function main(runId: string, owner: number): Promise<void> {
  const taskStateMod = await import('./task-state.mts').catch(() => null) as TaskStateLike;
  const run = database.one('SELECT * FROM runs WHERE id=?', [runId as never]) as RunRow | null | undefined;
  if (!run) throw new Error(`Run not found: ${runId}`);
  const manifest = executionInputs.load(run as Parameters<typeof executionInputs.load>[0], { checkEngine: true }) as {
    load: LoadSpec;
    api_only?: boolean;
    cases: Record<string, LoadCase>;
  };
  if (manifest.load.driver_version !== process.versions.node) {
    throw new Error('Node.js 版本与冻结运行不匹配');
  }
  if (!manifest.api_only || Object.values(manifest.cases).some((c) => c.kind !== 'api')) {
    throw new Error('压测仅支持 HTTP 接口用例');
  }
  const reason = await new Campaign(run, manifest.load, owner, { taskStateMod }).execute();
  process.stdout.write(JSON.stringify({ reason }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(String(process.argv[2] ?? ''), Number.parseInt(String(process.argv[3] ?? ''), 10));
}
