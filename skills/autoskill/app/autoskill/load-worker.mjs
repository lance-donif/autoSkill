// Dedicated Node 24 HTTP load worker. Isolates concurrent load traffic from the dashboard and queue owner.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as database from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as loadReport from './load-report.mjs';
import * as projects from './projects.mjs';
import * as api from './replay/api.mjs';
import * as runner from './runner.mjs';
import * as runtimeIdentity from './runtime-identity.mjs';
import * as secrets from './secrets.mjs';

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DispatchClosedError extends Error {
  constructor() {
    super('Dispatch closed');
    this.name = 'DispatchClosedError';
  }
}

class AsyncEvent {
  constructor() {
    this._set = false;
    this._waiters = [];
  }

  isSet() {
    return this._set;
  }

  set() {
    if (this._set) return;
    this._set = true;
    const waiters = this._waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  wait() {
    if (this._set) return Promise.resolve();
    return new Promise((resolve) => this._waiters.push(resolve));
  }
}

function fallbackCaseOutcome(row, detail, { evidenceValid = true } = {}) {
  const status = String(row.status || '').toLowerCase();
  const assertions = [
    ...(Array.isArray(detail.assertions) ? detail.assertions : []),
    ...(Array.isArray(detail.performance_assertions) ? detail.performance_assertions : []),
  ];
  const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
  if (
    assertions.some((item) => item?.passed === false)
    || attempts.some((item) => item?.business_status === 'Fail' || item?.performance_status === 'Fail')
    || ['business_status', 'performance_status', 'quality_status'].some((k) => detail[k] === 'Fail')
  ) {
    return 'fail';
  }
  if (['notrun', 'not_run', 'queued', 'pending'].includes(status)) return 'not_run';
  if (['blocked', 'cancelled', 'canceled', 'skipped'].includes(status)) {
    return detail.target_started ? 'fail' : 'not_run';
  }
  if (status !== 'pass' || !evidenceValid || (detail.business_status !== 'Pass' && detail.execution_only_pass !== true)) {
    return 'fail';
  }
  return 'pass';
}

export class Campaign {
  constructor(run, spec, owner, { taskStateMod = null } = {}) {
    this.run = run;
    this.spec = spec;
    this.owner = owner;
    this.taskStateMod = taskStateMod;
    this.level = spec.concurrency ?? spec.initial_concurrency;
    if (Object.hasOwn(spec, 'target_requests')) {
      this.level = Math.min(this.level, spec.target_requests);
    }
    if (Object.hasOwn(spec, 'iterations')) {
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

  userCount(delta) {
    this.live += delta;
    this.threads.push({ time_ms: Date.now(), count: this.live });
    if (delta > 0) this.registered += 1;
    else this.retired += 1;
    return this.registered;
  }

  initializedUser() {
    this.initialized += 1;
    if (this.pendingLevel && this.initialized >= this.pendingLevel) {
      this.pendingLevel = null;
      this.deadline = performance.now() + this.spec.step_duration_seconds * 1000;
    }
  }

  stage() {
    const now = Date.now();
    if (this.stages.length) {
      this.stages.at(-1).end_ms = now;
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

  publish() {
    const threadsCopy = this.threads.map((t) => ({ ...t }));
    const stagesCopy = this.stages.map((s) => ({ ...s }));
    const runId = this.run.id;
    // Schedule timeline persistence asynchronously without blocking the rendezvous admission path.
    this.timelinePromise = Promise.resolve().then(() => {
      loadReport.writeTimeline(runId, { threads: threadsCopy, stages: stagesCopy });
    });
  }

  openWhenReady() {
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

  noTargets() {
    this.errors.push('整组虚拟用户未能发出目标请求，请检查前置用例和输入参数');
    this.stop();
  }

  async noProgress(user) {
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

  stop() {
    if (!this.closed) {
      this.closed = true;
      if (this.stages.length) {
        this.stages.at(-1).end_ms = Date.now();
      }
      this.release.set();
    }
  }

  cancelled() {
    if (!runtimeIdentity.owns(this.owner, this.run.owner_identity)) {
      this.ownerLost = true;
      return true;
    }
    const row = database.one('SELECT cancel,status,pid,owner_identity FROM runs WHERE id=?', [this.run.id]);
    if (!row || row.pid !== this.owner || row.owner_identity !== this.run.owner_identity || row.status !== 'Running') {
      this.ownerLost = true;
      return true;
    }
    return Boolean(row.cancel);
  }

  check() {
    if (performance.now() >= this.nextHealth) {
      this.nextHealth = performance.now() + 20;
      if (this.cancelled()) this.stop();
    }
    if (!this.closed && this.deadline !== null && performance.now() >= this.deadline) {
      if (this.level === this.maximum) {
        this.stop();
      } else {
        const previousLevel = this.level;
        this.level = Math.min(this.maximum, this.level + this.spec.step_concurrency);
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

  async admit(user) {
    this.ready.add(user);
    this.openWhenReady();
    await this.release.wait();
    if (!this.check()) throw new DispatchClosedError();
    this.samples += 1;
    this.misses.clear();
    if (this.samples === this.spec.target_requests) {
      this.stop();
    }
    return [this.stages.at(-1).index, this.level];
  }

  record(caseObj, outcome, prerequisite, started) {
    if (this.ownerLost) return;
    runner.record(this.run, caseObj, outcome, prerequisite, started);
    if (prerequisite) return;
    const caseOutcomeFn = this.taskStateMod?.caseOutcome ?? this.taskStateMod?.case_outcome ?? fallbackCaseOutcome;
    const verdict = caseOutcomeFn(outcome, outcome, { evidenceValid: true });
    this.counts.done += 1;
    const bucket = verdict === 'pass' ? 'passed' : verdict === 'fail' ? 'failed' : 'blocked';
    this.counts[bucket] += 1;
    const total = Object.hasOwn(this.spec, 'iterations') ? this.run.total : this.counts.done;
    database.update('runs', this.run.id, { ...this.counts, total, current: caseObj.title });
  }

  async execute() {
    const userTasks = [];
    let spawned = 0;
    const spawnUsers = (count) => {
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
        loadReport.writeTimeline(this.run.id, { threads: this.threads, stages: this.stages });
      }
    }
    if (!this.cancelled() && !this.samples && !this.errors.length) {
      this.errors.push('没有目标接口发出请求，请检查用例前置条件、凭据及变量');
    }
    return [...new Set(this.errors)].join('；');
  }
}

export class MeasuredSession extends runner.Session {
  constructor(campaign, user) {
    super(campaign.run, true);
    this.campaign = campaign;
    this.user = user;
    this.independent = api.newClient(this.config);
    this.sent = 0;
    this.completingRequest = false;
  }

  cancelRequested() {
    return this.completingRequest ? false : super.cancelRequested();
  }

  resetIteration() {
    this.variables = {
      ...structuredClone(this.manifest.variables),
      RAND: randomBytes(6).toString('hex'),
    };
    this.attempts.clear();
    this.client.jar.removeAllCookiesSync();
    this.sent = 0;
  }

  async close() {
    await this.independent.close();
    await this.client.close();
  }

  async requestCase(caseObj, selected) {
    let client = this.client;
    if (!projects.dependsOn(caseObj).length && caseObj.id !== this.auth.api_case) {
      client = this.independent;
      client.jar.removeAllCookiesSync();
    }
    const timing = {};
    const sendFn = selected
      ? (prepared) => loadReport.timedSend(client, timing, prepared)
      : (prepared) => client.request(prepared.method, prepared.url, prepared);
    let denied = false;
    let stage = null;

    const outcome = await this.attempt(caseObj, 'case', async () => {
      try {
        return await api.runCase(client, caseObj, this.config, this.variables, {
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
          sendPrepared: sendFn,
        });
      } catch (err) {
        if (err instanceof DispatchClosedError || denied) {
          return runner.blocked('已停止派发新请求', 'load_limit');
        }
        throw err;
      }
    }).finally(() => {
      this.completingRequest = false;
    });

    if (denied || (outcome.status === 'Cancelled' && !outcome.target_started)) {
      throw new DispatchClosedError();
    }
    if (Object.keys(timing).length && stage) {
      outcome.load_sample = { ...timing, stage: stage[0], concurrency: stage[1] };
    }
    if (client === this.independent) {
      const cookies = client.jar.store.getAllCookiesSync?.() ?? [];
      for (const cookie of cookies) {
        this.client.jar.setCookieSync(cookie, `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path || '/'}`);
      }
    }
    const sample = outcome.load_sample;
    if (sample) {
      this.sent += 1;
      const attemptList = this.attempts.get(caseObj.id);
      if (attemptList?.length) {
        attemptList.at(-1).ref.load_sample = sample;
        // Also persist load_sample in the attempt receipt on disk for load_report.project().
        const ref = attemptList.at(-1).ref;
        const folder = runner.evidenceDir(this.run.id);
        const attemptFile = `${folder}/attempts/${ref.id}.json`;
        try {
          const { readFileSync } = await import('node:fs');
          const receipt = JSON.parse(readFileSync(attemptFile, 'utf-8'));
          receipt.outcome.load_sample = sample;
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
  constructor(campaign) {
    this.campaign = campaign;
    this.number = 0;
    this.session = null;
    this.plan = [];
  }

  async run() {
    this.number = this.campaign.userCount(1);
    try {
      this.session = new MeasuredSession(this.campaign, this.number);
      this.plan = runner.buildPlan(this.session.manifest.selected, this.session.cases);
      this.campaign.initializedUser();
    } catch (error) {
      this.campaign.errors.push(`虚拟用户初始化失败：${error?.name || 'Error'}`);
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

  async iteration() {
    const campaign = this.campaign;
    const maxIter = campaign.spec.iterations ?? Infinity;
    if (!campaign.check() || campaign.iterations >= maxIter) {
      return false;
    }
    campaign.iterations += 1;
    const iter = campaign.iterations;
    const session = this.session;
    session.resetIteration();
    const outcomes = new Map();
    const pending = [];

    try {
      return await secrets.withValues(session.manifest.credentials, async () => {
        for (const [identity] of this.plan) {
          if (!campaign.check()) break;
          const selected = session.manifest.selected.includes(identity);
          const caseObj = session.cases[identity];
          const started = database.now();
          const broken = projects.dependsOn(caseObj).find((dep) => outcomes.get(dep) !== 'Pass');
          const outcome = broken
            ? runner.blocked(`前置用例 ${broken} 未通过，本用例没有执行`, 'prerequisite_failed')
            : await session.requestCase(caseObj, selected);
          const summary = await session.summarize(caseObj, outcome);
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
      });
    } catch (error) {
      if (error instanceof DispatchClosedError) return false;
      campaign.errors.push(`接口任务执行异常：${error?.name || 'Error'}`);
      campaign.stop();
      return false;
    } finally {
      for (const [identity, src, started] of [...pending].reverse()) {
        let source = src;
        const caseObj = session.cases[identity];
        const rows = caseObj.extensions.postconditions.map((target) => (
          database.one(
            "SELECT * FROM results WHERE run_id=? AND case_id=? AND json_extract(detail,'$.load_iteration')=?",
            [campaign.run.id, target, iter],
          )
        ));
        if (rows.every((r) => r !== null)) {
          const derived = await session.attempt(caseObj, 'postcondition', () => (
            runner.postconditionOutcome(caseObj, source, rows, { taskStateMod: campaign.taskStateMod })
          ));
          source = await session.summarize(caseObj, derived);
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

export async function main(runId, owner) {
  const taskStateMod = await import('./task-state.mjs').catch(() => null);
  const run = database.one('SELECT * FROM runs WHERE id=?', [runId]);
  const manifest = executionInputs.load(run, { checkEngine: true });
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
  await main(process.argv[2], Number.parseInt(process.argv[3], 10));
}
