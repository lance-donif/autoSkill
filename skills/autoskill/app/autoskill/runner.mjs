// Run cases: resolve prerequisites, reuse or renew the login, record every result.
import { spawn as spawnChild } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, join, parse as parsePath, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { headed } from './browser-config.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import * as coreStore from './core/store.mjs';
import * as dataRefs from './data-refs.mjs';
import * as database from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import * as failureArchive from './failure-archive.mjs';
import { tryLock } from './native-locks.mjs';
import * as paths from './paths.mjs';
import * as platformAccounts from './platform-accounts.mjs';
import * as projects from './projects.mjs';
import * as api from './replay/api.mjs';
import * as ir from './replay/ir.mjs';
import { PlaywrightDriver } from './replay/playwright-driver.mjs';
import * as ui from './replay/ui.mjs';
import * as runtimeIdentity from './runtime-identity.mjs';
import * as runtimeLog from './runtime-log.mjs';
import * as secrets from './secrets.mjs';
import * as sessions from './sessions.mjs';
import * as taskContext from './task-context.mjs';
import { caseOutcome } from './task-state.mjs';
import { isProcessAlive } from './win32.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
export const ENGINES = ['playwright'];
export const MAX_PARALLEL = 2;
const children = new Map();

function sleepMs(ms) {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

export function replayEngine(engine) {
  if (engine !== 'playwright' && engine !== 'selenium') {
    throw new Error('页面回放引擎为 Playwright');
  }
  return 'playwright';
}

export function planFolder(value) {
  try {
    return dataRefs.resolve(value);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) throw error;
    const external = paths.expandHome(String(value));
    if (!isAbsolute(external)) throw error;
    return resolve(external);
  }
}

export function planReference(value) {
  try {
    return dataRefs.store(value);
  } catch (error) {
    if (!(error instanceof dataRefs.UnmappedPathError)) throw error;
    return planFolder(value);
  }
}

export async function prepare(projectId, caseIds = null, engine = 'playwright', {
  trigger = 'manual',
  taskId = null,
  batchId = null,
  headed: headedArg = null,
  forceLogin = false,
  sessionId = null,
  candidateCases = null,
  planPath = null,
  candidateAuth = null,
  apiOnly = false, uiOnly = false, mixed = false,
  inputs = null,
  environmentId = null,
  accountId = null,
  strictVariables = false,
  useActiveContext = true,
  planMod = null,
} = {}) {
  const chosenEngine = replayEngine(engine);
  const [frozen, manifest] = executionInputs.freeze(projectId, caseIds, chosenEngine, {
    candidateCases,
    candidateAuth,
    apiOnly, uiOnly, mixed,
    inputs,
    environmentId,
    accountId,
    strictVariables,
    useActiveContext,
  });
  const chosen = manifest.selected;
  const identity = (sessionId === null || sessionId === undefined ? taskContext.sessionId() : sessionId) || '';
  const selectedPlan = taskContext.withSession(identity || null, () => (
    planPath ? planFolder(planPath) : paths.caseSkill()
  ));
  const env = manifest.environment ?? {};
  const acc = manifest.account ?? {};
  const envId = String(env.id || '');
  const resolvedAccountId = String(acc.account_id || '');
  const platformId = String(acc.platform_id || env.platform_id || '');
  const lockKey = sessions.accountLockKey({
    platformId,
    environmentId: envId,
    accountId: resolvedAccountId,
  });
  const prepared = {
    id: database.newId('run'),
    batch_id: batchId,
    project_id: projectId,
    engine: chosenEngine,
    trigger,
    task_id: taskId,
    status: 'Queued',
    case_ids: chosen,
    total: chosen.length,
    created_at: database.now(),
    headed: Number(headedArg === null ? headed() : Boolean(headedArg)),
    force_login: Number(Boolean(forceLogin)),
    session_id: identity,
    family: 'replay',
    plan_path: selectedPlan,
    environment_id: envId,
    environment_name: String(env.name || ''),
    account_id: resolvedAccountId,
    account_label: String(acc.label || ''),
    account_lock_key: lockKey,
    ...frozen,
  };
  if (candidateCases === null) {
    const plan = planMod ?? await import('./plan.mjs').catch(() => null);
    if (plan) {
      const capFn = plan.captureLinkedExecution ?? plan.capture_linked_execution;
      if (typeof capFn === 'function') capFn(prepared, manifest);
    }
  }
  return prepared;
}

export function publicRunSync(run, { state = null, taskStateMod = null } = {}) {
  const result = { ...run };
  const publication = candidatePublication.receipt(run.id);
  if (publication !== null) result.publication = publication;
  if (result.input_manifest) {
    try {
      result.input_manifest = String(dataRefs.resolve(result.input_manifest));
    } catch {
      // Unmapped historical locations remain visible instead of being guessed.
    }
  }
  if (result.plan_path) {
    try {
      result.plan_path = String(planFolder(result.plan_path));
    } catch {
      // Foreign external sheets remain provenance strings.
    }
  }
  if (Object.hasOwn(run, 'status') && Object.hasOwn(run, 'input_hash') && Object.hasOwn(run, 'total')) {
    if (state !== null) {
      result.state = state;
    } else if (taskStateMod && typeof taskStateMod.run === 'function') {
      result.state = taskStateMod.run(run);
    }
  }
  return result;
}

export async function publicRun(run, { state = null, taskStateMod = null } = {}) {
  const taskState = taskStateMod ?? (state === null ? await import('./task-state.mjs').catch(() => null) : null);
  return publicRunSync(run, { state, taskStateMod: taskState });
}

export function enqueue(prepared, { connection = null, taskStateMod = null } = {}) {
  const runInsert = (conn) => {
    const deleted = conn.prepare('SELECT 1 FROM deleted_runs WHERE id = ?').get(prepared.id);
    if (deleted) throw new Error('此执行记录已删除，请新建运行');
    const cols = new Set(conn.prepare('PRAGMA table_info(runs)').all().map((row) => row.name));
    const stored = {};
    for (const [k, v] of Object.entries(prepared)) {
      if (cols.has(k)) stored[k] = v;
    }
    if (stored.input_manifest) stored.input_manifest = dataRefs.store(stored.input_manifest);
    if (stored.plan_path) stored.plan_path = planReference(stored.plan_path);
    const keys = Object.keys(stored);
    const marks = keys.map(() => '?').join(', ');
    const values = keys.map((k) => {
      const val = stored[k];
      return val !== null && typeof val === 'object' ? JSON.stringify(val) : val;
    });
    conn.prepare(`INSERT INTO runs (${keys.join(', ')}) VALUES (${marks})`).run(...values);
    return stored;
  };
  const stored = connection
    ? runInsert(connection)
    : database.withConnection((conn) => runInsert(conn));
  runtimeLog.info('runner', 'run.queued', {
    run_id: stored.id,
    project_id: stored.project_id,
    task_id: stored.task_id,
    status: stored.status,
    meta: {
      family: stored.family || 'replay',
      engine: stored.engine,
      trigger: stored.trigger,
      total: stored.total ?? 0,
    },
  });
  return publicRun(stored, { taskStateMod });
}

export async function create(projectId, caseIds = null, engine = 'playwright', options = {}) {
  const prepared = await prepare(projectId, caseIds, engine, options);
  return enqueue(prepared, { taskStateMod: options.taskStateMod ?? null });
}

export function evidenceDir(runId) {
  return join(paths.localPath(), 'runs', runId);
}

export function makeDriver(engine, config) {
  if (!ENGINES.includes(engine)) {
    throw new Error('旧执行器已下线，请用 Playwright 重新运行');
  }
  return PlaywrightDriver.create(config, !headed());
}

export function blocked(reason, category) {
  return {
    status: 'Blocked',
    target_started: false,
    reason,
    category,
    actual: '',
    assertions: [],
    duration_ms: 0,
  };
}

export function cancelled() {
  return { ...blocked('运行已取消', 'cancelled'), status: 'Cancelled' };
}

function apiAssertion(c) {
  const assertions = c.assertions ?? {};
  return coreStore.hasRealAssertion(assertions) || (assertions.status ?? 0) >= 400;
}

export function needs(caseId, target, casesMap) {
  if (!target) return false;
  const stack = [...projects.dependsOn(casesMap[caseId])];
  const seen = new Set();
  while (stack.length) {
    const dep = stack.pop();
    if (dep === target) return true;
    if (!seen.has(dep) && Object.hasOwn(casesMap, dep)) {
      seen.add(dep);
      stack.push(...projects.dependsOn(casesMap[dep]));
    }
  }
  return false;
}

export function validatePostconditions(casesMap, selected = null) {
  const keys = selected === null ? Object.keys(casesMap) : selected;
  for (const identity of keys) {
    const c = casesMap[identity];
    const ext = c.extensions ?? {};
    if (!Object.hasOwn(ext, 'postconditions')) continue;
    const targets = ext.postconditions;
    if (
      c.kind !== 'api'
      || !Array.isArray(targets)
      || !targets.length
      || targets.some((t) => typeof t !== 'string' || !t)
      || new Set(targets).size !== targets.length
    ) {
      throw new Error(`${identity}.extensions.postconditions 必须是非空且不重复的 API 用例编号列表`);
    }
    for (const target of targets) {
      const check = casesMap[target];
      if (target === identity || !check || check.lifecycle !== 'active' || check.kind !== 'api') {
        throw new Error(`${identity} 的后置验证 ${target} 必须指向另一个存在且启用的 API 用例`);
      }
      if (!apiAssertion(check) || check.extensions?.oracle?.source === 'observation') {
        throw new Error(`${identity} 的后置验证 ${target} 缺少独立业务断言`);
      }
      if (!needs(target, identity, casesMap)) {
        throw new Error(`${identity} 的后置验证 ${target} 必须通过 depends_on 依赖该动作`);
      }
    }
  }
}

export function buildPlan(chosen, casesMap) {
  const order = [];
  const visited = new Set();
  const visiting = new Set();
  const targetSet = new Set(chosen);

  const visit = (caseId, trail) => {
    if (visited.has(caseId)) return;
    if (visiting.has(caseId)) {
      throw new Error(`前置用例形成了循环：${[...trail, caseId].join(' → ')}`);
    }
    if (!Object.hasOwn(casesMap, caseId)) {
      throw new Error(`前置用例 ${caseId} 不存在或已归档`);
    }
    visiting.add(caseId);
    for (const dep of projects.dependsOn(casesMap[caseId])) {
      visit(dep, [...trail, caseId]);
    }
    visiting.delete(caseId);
    visited.add(caseId);
    order.push(caseId);
  };

  for (const id of targetSet) {
    const first = order.length;
    visit(id, []);
    const added = order.slice(first);
    validatePostconditions(casesMap, added);
    for (const key of added) {
      for (const target of casesMap[key].extensions?.postconditions ?? []) targetSet.add(target);
    }
  }
  return order.map((caseId) => [caseId, !targetSet.has(caseId)]);
}

function registerScreenshots(folder, outcome) {
  const artifacts = [];
  const missing = new Set();
  for (const name of outcome.screenshots ?? []) {
    try {
      const file = join(folder, name);
      const st = lstatSync(file);
      if (basename(name) !== name || st.isSymbolicLink() || !st.isFile()) {
        throw new Error(name);
      }
      const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
      artifacts.push({ path: name, sha256: digest });
    } catch (error) {
      missing.add(name);
      if (!outcome.screenshot_warnings) outcome.screenshot_warnings = [];
      outcome.screenshot_warnings.push({ path: name, operation: 'read', error: error?.name || 'Error' });
    }
  }
  if (missing.size) {
    for (const result of [outcome, ...(outcome.setup_cases ?? [])]) {
      result.screenshots = (result.screenshots ?? []).filter((n) => !missing.has(n));
      for (const assertion of result.assertions ?? []) {
        if (missing.has(assertion.screenshot)) {
          Reflect.deleteProperty(assertion, 'screenshot');
        }
      }
    }
  }
  return artifacts;
}

export const DETAIL_KEYS = [
  'target_started', 'execution_only_pass', 'steps', 'assertions', 'request', 'response', 'screenshots',
  'screenshot_warnings', 'fallbacks', 'reused', 'relogin', 'extracted', 'attempts', 'verification',
  'business_status', 'business_verified', 'performance_status', 'performance_assertions',
  'execution_status', 'execution_blocker', 'last_attempt_status', 'load_user', 'load_iteration',
  'postcondition_source', 'postcondition_results', 'setup_cases', 'healing_actions', 'environment', 'account',
];

function completedReplay(caseObj, outcome) {
  if (!outcome.target_started || outcome.reused || outcome.status !== 'Pass') return false;
  const assertions = outcome.assertions ?? [];
  if (assertions.some((row) => row.passed !== true)) return false;
  const postconditions = caseObj.extensions?.postconditions ?? [];
  if (postconditions.length
    && JSON.stringify((outcome.postcondition_results ?? []).map((r) => r.case_id)) !== JSON.stringify(postconditions)) {
    return false;
  }
  if (caseObj.kind === 'api') {
    const rules = caseObj.assertions ?? {};
    const expectedChecks = 1
      + ['header_contains', 'body_contains', 'json_equals'].reduce((s, k) => s + Object.keys(rules[k] ?? {}).length, 0)
      + Number(Object.hasOwn(rules, 'schema'))
      + Number(Object.hasOwn(rules, 'max_ms'))
      + postconditions.length;
    return Boolean(outcome.request)
      && outcome.response?.status === rules.status
      && assertions.length === expectedChecks;
  }
  const automation = caseObj.extensions?.automation ?? {};
  const actions = automation.actions ?? [];
  const expectedChecks = (automation.assertions ?? []).length
    + actions.filter((s) => Object.hasOwn(s, 'assertion')).length;
  const steps = outcome.steps ?? [];
  const businessSteps = steps.filter((step) => !step.entry && !step.healing);
  return assertions.length === expectedChecks
    && businessSteps.length === 1 + actions.length + (automation.setup_cases ?? []).length
    && steps.every((step) => step.status === 'done');
}

function postconditionDetail(result) {
  return typeof result?.detail === 'string' ? JSON.parse(result.detail) : (result?.detail ?? {});
}

function postconditionBusiness(caseObj, source, results) {
  const ownExt = Object.fromEntries(Object.entries(caseObj.extensions ?? {}).filter(([k]) => k !== 'postconditions'));
  const ownCase = { ...caseObj, extensions: ownExt };
  const own = verification(ownCase, source);
  if (own.business_status === 'Fail' || results.some((row) => postconditionDetail(row).business_status === 'Fail')) {
    return 'Fail';
  }
  const expected = caseObj.extensions?.postconditions ?? [];
  if (
    JSON.stringify(results.map((r) => r.case_id)) !== JSON.stringify(expected)
    || source.status !== 'Pass'
    || source.reused
    || source.category === 'session_expired'
    || caseObj.extensions?.oracle?.source === 'observation'
  ) {
    return 'Unverified';
  }
  return results.every((row) => postconditionDetail(row).business_status === 'Pass') ? 'Pass' : 'Unverified';
}

export function verification(caseObj, outcome, { probe = false } = {}) {
  const extensions = caseObj.extensions ?? {};
  const automation = extensions.automation ?? {};
  const declared = caseObj.kind === 'api'
    ? apiAssertion(caseObj)
    : Boolean((automation.assertions ?? []).length || (automation.actions ?? []).some((s) => Object.hasOwn(s, 'assertion')));
  const independent = extensions.oracle?.source !== 'observation';
  const trusted = declared && independent;
  const perf = (outcome.assertions ?? []).filter((row) => row.scope === 'performance');
  const perfStatus = perf.length
    ? (perf.some((row) => row.passed === false) ? 'Fail' : 'Pass')
    : 'Unverified';
  const rows = (outcome.assertions ?? []).filter((row) => row.scope !== 'performance');
  const checked = trusted && rows.length && !(probe || outcome.reused || outcome.category === 'session_expired');
  let business = 'Unverified';
  if (checked) {
    if (outcome.business_status === 'Fail'
      || ([undefined, null, '', 'assertion_failed'].includes(outcome.category) && rows.some((r) => r.passed === false))) {
      business = 'Fail';
    } else if (
      (outcome.status === 'Pass' || (caseObj.kind === 'api' && perfStatus === 'Fail' && outcome.category === 'assertion_failed'))
      && rows.every((r) => r.passed === true)
    ) {
      business = 'Pass';
    }
  }
  const complete = !probe && completedReplay(caseObj, outcome);
  if (complete && !declared && independent) business = 'Pass';
  if (extensions.postconditions?.length) {
    const source = outcome.postcondition_source;
    const results = outcome.postcondition_results;
    if (source !== undefined && source !== null && Array.isArray(results)) {
      business = postconditionBusiness(caseObj, source, results);
    } else if (business === 'Pass') {
      business = 'Unverified';
    }
  }
  if (
    outcome.target_started
    && outcome.status === 'Pass'
    && !complete
    && !probe
    && !outcome.reused
    && (!extensions.postconditions?.length || outcome.postcondition_results !== undefined)
  ) {
    business = 'Fail';
  }
  const interrupted = outcome.category === 'cancelled' || outcome.execution_blocker?.category === 'cancelled';
  const execution = interrupted || outcome.status === 'Cancelled'
    ? 'cancelled'
    : outcome.execution_blocker || outcome.status === 'Blocked'
      ? 'blocked'
      : 'completed';
  if (business === 'Pass' && extensions.functional_design?.state === 'unmapped') {
    business = 'Unverified';
  }
  return {
    ...(complete && business === 'Unverified' ? { execution_only_pass: true } : {}),
    verification: business !== 'Unverified' ? 'verified' : 'unverified',
    business_status: business,
    business_verified: business === 'Pass',
    execution_status: execution,
    performance_status: perfStatus,
    performance_assertions: perf,
  };
}

export function summarizeOutcomes(caseObj, attempts, outcome) {
  const result = {
    ...outcome,
    ...verification(caseObj, outcome),
    attempts: attempts.map((item) => item.ref),
  };
  const failed = attempts.find((item) => item.outcome.business_status === 'Fail')?.outcome;
  if (failed) {
    result.last_attempt_status = outcome.status;
    result.status = 'Fail';
    result.business_status = 'Fail';
    result.business_verified = false;
    result.verification = 'verified';
    result.reason = failed.reason ?? '业务断言失败';
    result.category = 'assertion_failed';
    result.assertions = failed.assertions ?? [];
    result.actual = failed.actual ?? '';
  }
  if (attempts.length) {
    result.duration_ms = attempts.reduce((sum, item) => sum + (item.outcome.duration_ms ?? 0), 0);
    result.screenshots = attempts.flatMap((item) => item.outcome.screenshots ?? []);
  }
  return result;
}

export function postconditionOutcomeSync(caseObj, source, results, { taskStateMod = null } = {}) {
  const caseOutcomeFn = taskStateMod?.caseOutcome ?? taskStateMod?.case_outcome ?? caseOutcome;

  const outcome = structuredClone(source);
  Reflect.deleteProperty(outcome, 'attempts');
  outcome.duration_ms = 0;
  outcome.screenshots = [];
  outcome.postcondition_source = structuredClone(source);
  outcome.postcondition_results = structuredClone(results);

  const checks = results.map((row) => {
    const detail = postconditionDetail(row);
    const out = caseOutcomeFn(row, detail, { evidenceValid: true });
    return {
      name: `后置验证 ${row.case_id}`,
      expected: '独立业务验证通过',
      actual: detail.business_status ?? 'Unverified',
      passed: out === 'pass' ? true : (detail.business_status === 'Fail' ? false : null),
      scope: 'business',
    };
  });
  outcome.assertions = [...(outcome.assertions ?? []), ...checks];
  if (source.status === 'Pass') {
    const failed = results.filter((row) => row.status === 'Fail');
    const incomplete = results.filter((row) => caseOutcomeFn(row, postconditionDetail(row), { evidenceValid: true }) !== 'pass');
    if (failed.length) {
      outcome.status = 'Fail';
      outcome.category = 'assertion_failed';
      outcome.reason = `后置验证失败：${failed.map((r) => r.case_id).join('、')}`;
    } else if (incomplete.length) {
      outcome.status = 'Blocked';
      outcome.category = 'postcondition_unverified';
      outcome.reason = `后置业务尚未验证：${incomplete.map((r) => r.case_id).join('、')}`;
    } else {
      outcome.actual = `${source.actual ?? ''}；后置业务验证通过：${results.map((r) => r.case_id).join('、')}`;
    }
  }
  Object.assign(outcome, verification(caseObj, outcome));
  return outcome;
}

export function postconditionOutcome(caseObj, source, results, { taskStateMod = null } = {}) {
  return postconditionOutcomeSync(caseObj, source, results, { taskStateMod });
}

function emptyAccountSummary(mode) {
  return platformAccounts.summaryForResult(null, { mode }) ?? {
    account_id: '',
    label: '',
    username: '',
    platform_id: '',
    platform_name: '',
    environment_key: '',
    environment_name: '',
    mode,
  };
}

function sameUrl(left, right) {
  const a = String(left || '').trim().replace(/\/+$/, '');
  const b = String(right || '').trim().replace(/\/+$/, '');
  return Boolean(a && b && a === b);
}

function postLoginTailActions(loginCase) {
  const actions = loginCase?.extensions?.automation?.actions ?? [];
  let submitIdx = -1;
  for (let i = 0; i < actions.length; i += 1) {
    if (['fill', 'type', 'captcha'].includes(actions[i]?.action)) submitIdx = i;
  }
  if (submitIdx < 0) return [];
  let afterSubmit = submitIdx + 1;
  if (afterSubmit < actions.length && ['click', 'press'].includes(actions[afterSubmit]?.action)) {
    afterSubmit += 1;
  }
  return actions.slice(afterSubmit).filter((s) => s?.action === 'click' && ir.locators(s).length > 0);
}

function flowStartsWithAction(flow, targetSteps) {
  const first = flow?.actions?.[0];
  if (!first || !Array.isArray(targetSteps) || !targetSteps.length) return false;
  const firstVals = new Set(ir.locators(first).map((loc) => `${loc.by}:${loc.value}`));
  return targetSteps.some((step) => ir.locators(step).some((loc) => firstVals.has(`${loc.by}:${loc.value}`)));
}

export class Session {
  constructor(run, forceLogin = false) {
    this.run = run;
    this.pid = run.project_id;
    this.manifest = executionInputs.load(run, { checkEngine: true });
    this.config = this.manifest.config;
    this.config._execution_runtime = Object.fromEntries(
      Object.entries(this.manifest.engine.runtime ?? {}).map(([k, v]) => [k, v ? v.path : null]),
    );
    this.cases = this.manifest.cases;
    this.auth = this.manifest.auth;
    this.environment = this.manifest.environment || null;
    this.account = this.manifest.account || null;
    this.platform = this.manifest.platform || null;
    this.accountCredentials = this.manifest._account_credentials || {};
    this.overrideAccounts = this.manifest.override_accounts || {};
    this.apiOnly = Boolean(this.manifest.api_only);
    this.mixed = Boolean(this.manifest.mixed);
    this.forceLogin = forceLogin || this.apiOnly;
    this.saved = this.apiOnly ? {} : this.manifest.saved_session;
    this._overrideSessions = this.apiOnly ? {} : structuredClone(this.manifest.override_sessions || {});
    this._overrideClients = new Map();
    this._overrideLoggedApi = new Set();
    this._overrideLoggedUi = new Set();
    const envId = String(this.environment?.id || '');
    const platformId = String(this.account?.platform_id || this.environment?.platform_id || '');
    const accId = String(this.account?.account_id || '');
    this.sessionScope = [platformId, envId, accId];
    this.rand = this.manifest.variables.RAND;
    this.count = 0;
    this.explicitInputs = structuredClone(this.manifest.inputs || {});
    this.variables = structuredClone(this.manifest.variables);
    this.driver = null;
    this.driverError = '';
    this.client = api.newClient(this.config, this.saved?.ui);
    this.relogged = false;
    this.attempts = new Map();
    this.caseContexts = new Map();
    this._postLoginLive = null;
    this._cancelled = Boolean(run.cancel);
  }

  _applyExplicitInputs(target = null) {
    const bucket = target ?? this.variables;
    if (this.explicitInputs && Object.keys(this.explicitInputs).length) {
      Object.assign(bucket, structuredClone(this.explicitInputs));
    }
  }

  _saveScopedSession({ ui: uiState = null, variables = null, scope = null } = {}) {
    const [platformId, envId, accId] = scope ?? this.sessionScope;
    if (platformId || envId || accId) {
      sessions.save(this.pid, uiState, variables, { platformId, environmentId: envId, accountId: accId });
    } else {
      sessions.save(this.pid, uiState, variables);
    }
  }

  _envMeta() {
    return {
      id: String(this.environment?.id || ''),
      name: String(this.environment?.name || ''),
      base_url: String(this.config.base_url || ''),
    };
  }

  _accountRuntimeVars(accountId) {
    const creds = this.accountCredentials[accountId] || {};
    const extra = {};
    for (const [k, v] of Object.entries(creds.variables || {})) {
      if (v !== null && v !== undefined && v !== '') extra[k] = structuredClone(v);
    }
    if (creds.username && !Object.hasOwn(extra, 'username')) extra.username = creds.username;
    if (creds.password && !Object.hasOwn(extra, 'password')) extra.password = creds.password;
    return extra;
  }

  _effectiveAuth(caseObj) {
    const override = caseObj.extensions?.auth_override;
    const effective = override && typeof override === 'object' ? override : { mode: 'inherit' };
    const mode = String(effective.mode || 'inherit');
    if (mode === 'none') {
      return ['none', emptyAccountSummary('none'), null, ''];
    }
    if (mode === 'account') {
      const oid = String(effective.account_id || '').trim();
      if (this.account && this.account.account_id === oid) {
        return ['account', structuredClone(this.account), this.sessionScope, ''];
      }
      const summary = this.overrideAccounts[oid];
      if (!summary) {
        return ['account', { mode: 'account', account_id: oid, label: oid, username: '', platform_id: '' }, null, `用例指定的账号 ${oid} 不存在`];
      }
      const envId = String(this.environment?.id || '');
      const pid = String(summary.platform_id || this.environment?.platform_id || '');
      return ['account', structuredClone(summary), [pid, envId, oid], ''];
    }
    if (this.account) {
      return ['account', structuredClone(this.account), this.sessionScope, ''];
    }
    return ['inherit', emptyAccountSummary('inherit'), this.sessionScope, ''];
  }

  _effectiveEntry(caseObj, authMode) {
    const caseEntry = caseObj.extensions?.entry;
    if (caseEntry && typeof caseEntry === 'object') return caseEntry;
    if (authMode === 'none') return null;
    const envEntry = this.environment?.entry;
    return envEntry && typeof envEntry === 'object' ? envEntry : null;
  }

  cancelRequested() {
    if (!this._cancelled) {
      const cur = database.one('SELECT cancel FROM runs WHERE id = ?', [this.run.id]);
      this._cancelled = Boolean(cur?.cancel);
    }
    return this._cancelled;
  }

  async close() {
    await this.client.close();
    for (const c of this._overrideClients.values()) {
      try {
        await c.close();
      } catch {
        // Ignore.
      }
    }
    this._overrideClients.clear();
    if (this.driver) {
      if (headed()) {
        await sleepMs(1500);
      }
      try {
        await this.driver.close();
      } catch {
        // Driver cleanup must not override case result.
      }
    }
  }

  async browser() {
    if (this.apiOnly) throw new Error('独立接口运行不能启动浏览器');
    if (this.driver === null && !this.driverError) {
      try {
        this.driver = await makeDriver(this.run.engine, this.config);
        this.driver.cancel_requested = () => this.cancelRequested();
      } catch (error) {
        const msg = String(error?.message ?? error);
        if (error?.name === 'Error' && !msg.includes('launch')) {
          this.driverError = msg;
        } else {
          const reason = paths.restricted();
          const detail = msg.trim().split(/\r?\n/)[0].slice(0, 200);
          this.driverError = `浏览器无法启动：${error?.name || 'Error'}`
            + (detail ? `（${detail}）` : '')
            + (reason ? `。当前进程受限：${reason}` : '。运行 autoskill doctor --launch 可以单独检查浏览器');
        }
      }
    }
    return this.driver;
  }

  shot(caseId) {
    return `${caseId.replace(/[^A-Za-z0-9_.-]/g, '_')}.png`;
  }

  absolute(url) {
    const env = this.config._environment || {};
    return ir.absolute_url(ir.expand(url), this.config.base_url, env.recorded_base_url || null);
  }

  async attempt(caseObj, kind, invoke) {
    const attemptId = `attempt-${randomUUID().replaceAll('-', '')}`;
    const folder = evidenceDir(this.run.id);
    const file = join(folder, 'attempts', `${attemptId}.json`);
    const receipt = {
      schema_version: 1,
      id: attemptId,
      run_id: this.run.id,
      case_id: caseObj.id,
      input_hash: this.run.input_hash,
      case_content_hash: this.manifest.case_hashes[caseObj.id],
      case_scope_hash: this.manifest.scope_hashes[caseObj.id],
      kind,
      started_at: database.now(),
      state: 'started',
      outcome: null,
    };
    executionInputs.writeJson(file, receipt);
    const markStarted = () => {
      receipt.target_started = true;
      executionInputs.writeJson(file, receipt);
    };
    const isTarget = ['case', 'captcha_retry', 'relogin_retry'].includes(kind);
    let outcome;
    try {
      outcome = await executionInputs.withTargetStart(isTarget ? markStarted : null, async () => (
        this.cancelRequested() ? cancelled() : invoke(attemptId)
      ));
    } catch (error) {
      outcome = error instanceof ui.StepError && error.category === 'cancelled'
        ? cancelled()
        : blocked(`执行器出错：${error?.name || 'Error'}`, 'environment');
    }
    if (receipt.target_started) {
      outcome.target_started = true;
      if (outcome.status === 'Pass' && this.cancelRequested()) {
        outcome.status = 'Cancelled';
        outcome.category = 'cancelled';
        outcome.reason = '目标执行期间已取消';
      }
    }
    outcome = {
      ...outcome,
      ...verification(caseObj, outcome, { probe: kind === 'login_probe' || kind === 'session_reuse' }),
    };
    const artifacts = registerScreenshots(folder, outcome);
    receipt.state = 'completed';
    receipt.finished_at = database.now();
    receipt.outcome = outcome;
    receipt.artifacts = artifacts;
    executionInputs.writeJson(file, receipt);
    const reference = {
      id: attemptId,
      path: dataRefs.store(file),
      sha256: executionInputs.contentHash(receipt),
      case_id: caseObj.id,
      kind,
      status: outcome.status,
      business_status: outcome.business_status,
    };
    if (!this.attempts.has(caseObj.id)) this.attempts.set(caseObj.id, []);
    this.attempts.get(caseObj.id).push({ ref: reference, outcome: structuredClone(outcome) });
    return outcome;
  }

  apiReplay(client, caseObj, variables, { kind = 'case', managedSession = false } = {}) {
    return this.attempt(caseObj, kind, async () => {
      const outcome = await api.runCase(client, caseObj, this.config, variables);
      this._applyExplicitInputs(variables);
      const status = outcome.response?.status;
      if (managedSession && outcome.category === 'assertion_failed' && (status === 401 || status === 403)
        && ![401, 403].includes(caseObj.assertions.status)) {
        outcome.category = 'session_expired';
      }
      return outcome;
    });
  }

  async summarize(caseObj, outcome) {
    if (!(this.attempts.get(caseObj.id)?.length)) {
      await this.attempt(caseObj, 'not_executed', () => outcome);
    }
    return summarizeOutcomes(caseObj, this.attempts.get(caseObj.id) ?? [], outcome);
  }

  _targetUrl(automation) {
    const startUrl = automation?.start_url || '';
    if (typeof startUrl === 'string' && startUrl) {
      try {
        return this.absolute(startUrl);
      } catch {
        // Fallback to config base_url.
      }
    }
    return this.config.base_url || null;
  }

  async _resetDriver(driver, state, automation = null) {
    this._postLoginLive = null;
    const targetUrl = this._targetUrl(automation);
    await driver.reset(state, { targetUrl });
  }

  async replay(caseObj, state = null, { entry = null, keepPage = false, postEnterActions = null } = {}) {
    const automation = caseObj.extensions.automation;
    const actions = automation.actions ?? [];
    const firstCaptcha = actions.findIndex((s) => s.action === 'captcha');
    const attempts = firstCaptcha >= 0 ? 5 : 1;
    let outcome = null;
    for (let index = 0; index < attempts; index += 1) {
      if (this.cancelRequested()) return cancelled();
      if (!(keepPage && index === 0)) {
        try {
          await this._resetDriver(this.driver, state, automation);
        } catch (error) {
          const [, detail] = ui.classify(error, this.driver);
          return blocked(`浏览器重启失败：${detail}`, 'environment');
        }
      }
      outcome = await this.attempt(
        caseObj,
        index ? 'captcha_retry' : 'case',
        async (attemptId) => {
          const result = await ui.runCase(
          this.driver,
          caseObj,
          this.config,
          evidenceDir(this.run.id),
          this.shot(attemptId),
          {
            ...(entry ? { entry } : {}),
            ...(keepPage && index === 0 ? { keepPage: true } : {}),
            ...(postEnterActions?.length ? { postEnterActions } : {}),
          },
          );
          if (result.status === 'Pass' && caseObj.extensions?.extract) {
            const values = Object.create(null);
            for (const [name, selector] of Object.entries(caseObj.extensions.extract)) {
              const loc = { by: 'css', value: ui._require_resolved(ir.expand(selector)) };
              if (await this.driver.count(loc) !== 1) return blocked('提取目标不唯一或不存在：' + name, 'missing_variable');
              const value = String(await this.driver.read(loc, 'text') ?? '').trim();
              if (!value) return blocked('页面没有返回：' + name, 'missing_variable');
              values[name] = value;
            }
            this.variables = { ...this.variables, ...values, ...this.explicitInputs };
            result.extracted = Object.keys(values);
          }
          return result;
        },
      );
      if (outcome.status !== 'Fail' || this.cancelRequested()) break;
      if (firstCaptcha >= 0) {
        const reachedCaptcha = (outcome.steps ?? []).some(
          (row) => Number.isInteger(row.action_index) && row.action_index >= firstCaptcha,
        );
        if (!reachedCaptcha) break;
      }
    }
    return outcome;
  }

  async uiLogin(caseObj, force, { saved = null, scope = null, updateDefaultClient = true } = {}) {
    const driver = await this.browser();
    if (!driver) return blocked(this.driverError, 'environment');
    const bucket = saved ?? this.saved;
    const state = bucket?.ui;
    const probes = caseObj.extensions.automation.assertions ?? [];
    const tail = postLoginTailActions(caseObj);
    if (state && probes.length && !force) {
      const probeUrl = this._loginProbeUrl(caseObj.extensions.automation);
      await this._resetDriver(driver, state, caseObj.extensions.automation);
      const trial = await this.attempt(caseObj, 'login_probe', async () => {
        await driver.goto(this.absolute(probeUrl));
        const rows = [];
        for (const step of probes) {
          rows.push(await ui.check(driver, step, 3.0));
        }
        const passed = rows.every((r) => r.passed);
        if (passed && tail.length) {
          for (const step of tail) {
            for (const loc of ir.locators(step)) {
              try {
                const resolved = ui._require_resolved(ir.expand(loc));
                const scoped = Object.hasOwn(step, 'context')
                  ? { ...resolved, context: ui._require_resolved(ir.expand(step.context)) }
                  : resolved;
                if ((await driver.count(scoped)) > (scoped.nth ?? 0) && await driver.read(scoped, 'visible')) {
                  await driver.act(scoped, 'click', null);
                  break;
                }
              } catch {
                // Best-effort dismissal of an optional post-login modal on cached probe.
              }
            }
          }
        }
        return {
          status: passed ? 'Pass' : 'Fail',
          actual: '检查已保存的登录态',
          reason: '',
          category: '',
          assertions: rows,
          duration_ms: 0,
          reused: true,
        };
      });
      if (trial.status === 'Pass') {
        this._postLoginLive = {
          url: await Promise.resolve().then(() => driver.url()).catch(() => ''),
          scopeKey: JSON.stringify(scope ?? this.sessionScope),
        };
        return trial;
      }
    }
    const outcome = await this.replay(caseObj);
    if (outcome.status === 'Pass') {
      bucket.ui = await driver.storageState();
      this._saveScopedSession({ ui: bucket.ui, scope });
      if (updateDefaultClient) {
        await this.client.close();
        this.client = api.newClient(this.config, bucket.ui);
      }
      this._postLoginLive = {
        url: await Promise.resolve().then(() => driver.url()).catch(() => ''),
        scopeKey: JSON.stringify(scope ?? this.sessionScope),
      };
    } else {
      this._postLoginLive = null;
    }
    return outcome;
  }

  async apiLogin(caseObj, force, { client = null, variables = null, saved = null, scope = null } = {}) {
    const wanted = Object.keys(caseObj.extensions?.extract ?? {});
    const bucket = saved ?? this.saved;
    const targetVars = variables ?? this.variables;
    const targetClient = client ?? this.client;
    const kept = bucket?.variables ?? {};
    if (!force && wanted.length && wanted.every((name) => Object.hasOwn(kept, name))) {
      const probe = this.cases[this.auth.api_check_case ?? ''];
      const trial = { ...kept };
      const probeRes = probe
        ? await this.apiReplay(targetClient, probe, trial, { kind: 'login_probe', managedSession: true })
        : { status: 'Pass' };
      if (probeRes.status === 'Pass') {
        for (const name of wanted) targetVars[name] = kept[name];
        this._applyExplicitInputs(targetVars);
        return this.attempt(caseObj, 'session_reuse', () => ({
          status: 'Pass',
          actual: '复用已保存的登录信息',
          reason: '',
          category: '',
          assertions: [],
          duration_ms: 0,
          reused: true,
        }));
      }
    }
    const outcome = await this.apiReplay(targetClient, caseObj, targetVars, { managedSession: true });
    if (outcome.status === 'Pass' && wanted.length) {
      const extracted = {};
      for (const name of wanted) {
        if (Object.hasOwn(targetVars, name)) extracted[name] = targetVars[name];
      }
      bucket.variables = extracted;
      if (!this.apiOnly) {
        this._saveScopedSession({ variables: bucket.variables, scope });
      }
    }
    return outcome;
  }

  stateVariables(saved = null, variables = null) {
    const bucket = saved ?? this.saved;
    const target = variables ?? this.variables;
    const stored = {};
    for (const origin of bucket?.ui?.origins ?? []) {
      for (const item of origin.localStorage ?? []) {
        stored[item.name] = item.value;
      }
    }
    for (const [name, source] of Object.entries(this.auth.state_variables ?? {})) {
      if (source?.name && Object.hasOwn(stored, source.name)) {
        target[name] = stored[source.name];
      }
    }
    this._applyExplicitInputs(target);
  }

  async _runOverrideApiCase(caseObj, accountMeta, scope) {
    const caseId = caseObj.id;
    const oid = accountMeta.account_id;
    if (!Object.hasOwn(this._overrideSessions, oid)) this._overrideSessions[oid] = {};
    const savedBucket = this._overrideSessions[oid];
    if (!this._overrideClients.has(oid)) {
      this._overrideClients.set(oid, api.newClient(this.config, savedBucket.ui));
    }
    const client = this._overrideClients.get(oid);
    const caseVars = { ...this.variables, ...this._accountRuntimeVars(oid), ...(savedBucket.variables ?? {}) };
    this._applyExplicitInputs(caseVars);
    if (!this.apiOnly) this.stateVariables(savedBucket, caseVars);
    const login = this.cases[this.auth.api_case ?? ''];
    const needsApiLogin = Boolean(login) && needs(caseId, login.id, this.cases);
    if (needsApiLogin && !this._overrideLoggedApi.has(oid)) {
      const loginRes = await this.apiLogin(login, this.forceLogin, {
        client,
        variables: caseVars,
        saved: savedBucket,
        scope,
      });
      if (loginRes.status !== 'Pass') {
        return blocked(`账号「${accountMeta.label}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
      }
      this._overrideLoggedApi.add(oid);
    }
    let outcome = await this.apiReplay(client, caseObj, caseVars, { managedSession: needsApiLogin });
    if (outcome.category === 'session_expired' && needsApiLogin && !this.cancelRequested()) {
      const relogin = await this.apiLogin(login, true, {
        client,
        variables: caseVars,
        saved: savedBucket,
        scope,
      });
      if (relogin.status !== 'Pass') {
        return blocked('登录已过期，重新登录没有成功', 'session_expired');
      }
      outcome = await this.apiReplay(client, caseObj, caseVars, { kind: 'relogin_retry', managedSession: true });
      outcome.relogin = true;
    }
    return outcome;
  }

  async _runApiCase(caseObj, authMode, accountMeta, scope) {
    const caseId = caseObj.id;
    if (authMode === 'none') {
      const anonymousVars = { ...this.variables };
      const fresh = api.newClient(this.config);
      try {
        return await this.apiReplay(fresh, caseObj, anonymousVars);
      } finally {
        await fresh.close();
      }
    }
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      return this._runOverrideApiCase(caseObj, accountMeta, scope);
    }
    if (!this.apiOnly) this.stateVariables();
    if (caseId === this.auth.api_case) {
      const accId = accountMeta?.account_id || '';
      if (accId) {
        const extra = this._accountRuntimeVars(accId);
        for (const [k, v] of Object.entries(extra)) {
          if (!Object.hasOwn(this.variables, k)) this.variables[k] = v;
        }
        this._applyExplicitInputs(this.variables);
      }
      return this.apiLogin(caseObj, this.forceLogin);
    }
    if (!this.mixed && !projects.dependsOn(caseObj).length) {
      const fresh = api.newClient(this.config);
      try {
        const outcome = await this.apiReplay(fresh, caseObj, this.variables);
        const cookies = fresh.jar.store.getAllCookiesSync?.() ?? [];
        for (const cookie of cookies) {
          this.client.jar.setCookieSync(cookie, `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path || '/'}`);
        }
        return outcome;
      } finally {
        await fresh.close();
      }
    }
    const login = this.cases[this.auth.api_case ?? ''];
    const needsApiLogin = Boolean(login) && needs(caseId, login.id, this.cases);
    const managedSession = needsApiLogin || needs(caseId, this.auth.ui_case, this.cases);
    let outcome = await this.apiReplay(this.client, caseObj, this.variables, { managedSession });
    if (outcome.category === 'session_expired' && needsApiLogin && !this.relogged && !this.cancelRequested()) {
      this.relogged = true;
      const relogin = await this.apiLogin(login, true);
      if (relogin.status !== 'Pass') {
        return blocked('登录已过期，重新登录没有成功', 'session_expired');
      }
      outcome = await this.apiReplay(this.client, caseObj, this.variables, { kind: 'relogin_retry', managedSession: true });
      outcome.relogin = true;
    }
    return outcome;
  }

  async _firstStepReadyOnLivePage(driver, flow) {
    const first = flow?.actions?.[0] || flow?.assertions?.[0] || null;
    if (!first) return true;
    if (first.action === 'navigate' || first.action === 'dialog') return false;
    const rawLocs = ir.locators(first);
    if (!rawLocs.length) return true;
    let expanded;
    try {
      expanded = ui._require_resolved(ir.expand(rawLocs));
    } catch {
      return false;
    }
    const ctx = Object.hasOwn(first, 'context') ? ui._require_resolved(ir.expand(first.context)) : null;
    for (const item of expanded) {
      const loc = ctx?.length && !item.context ? { ...item, context: ctx } : item;
      try {
        if ((await driver.count(loc)) <= (loc.nth ?? 0)) continue;
        if (first.action === 'wait_hidden' || await driver.read(loc, 'visible')) return true;
      } catch {
        // Try remaining fallback locators.
      }
    }
    return false;
  }

  async _replayWithLoginReuse(driver, caseObj, state, { entry = null, scope = null, signedIn = false, login = null } = {}) {
    const livePost = this._postLoginLive;
    this._postLoginLive = null;
    const firstFlow = Array.isArray(caseObj.extensions?.automation?.setup_cases) && caseObj.extensions.automation.setup_cases.length
      ? caseObj.extensions.automation.setup_cases[0]?.automation
      : caseObj.extensions?.automation;
    const firstStartUrl = firstFlow?.start_url ? this.absolute(ir.expand(firstFlow.start_url)) : (this.config.base_url || '');
    const scopeKey = JSON.stringify(scope ?? this.sessionScope);
    let keepPage = false;
    if (
      livePost
      && livePost.scopeKey === scopeKey
      && !ui.entryActive(entry)
      && sameUrl(livePost.url, firstStartUrl)
      && (await this._firstStepReadyOnLivePage(driver, firstFlow))
    ) {
      keepPage = true;
    }
    let postEnterActions = null;
    if (!keepPage && signedIn && login && !ui.entryActive(entry)) {
      const tail = postLoginTailActions(login);
      const loginLanding = this.absolute(this._loginProbeUrl(login.extensions.automation, firstStartUrl));
      if (tail.length && sameUrl(firstStartUrl, loginLanding) && !flowStartsWithAction(firstFlow, tail)) {
        postEnterActions = tail;
      }
    }
    return this.replay(caseObj, state, { entry, keepPage, postEnterActions });
  }

  async _runUiCase(caseObj, authMode, accountMeta, scope) {
    const caseId = caseObj.id;
    const entry = this._effectiveEntry(caseObj, authMode);
    if (caseId === this.auth.ui_case) {
      return this.uiLogin(caseObj, this.forceLogin);
    }
    const driver = await this.browser();
    if (!driver) return blocked(this.driverError, 'environment');
    if (authMode === 'none') {
      return this.replay(caseObj, null, { entry });
    }
    const login = this.cases[this.auth.ui_case ?? ''];
    const signedIn = Boolean(login) && needs(caseId, login.id, this.cases);
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      const oid = accountMeta.account_id;
      if (!Object.hasOwn(this._overrideSessions, oid)) this._overrideSessions[oid] = {};
      const savedBucket = this._overrideSessions[oid];
      if (signedIn && !this._overrideLoggedUi.has(oid)) {
        const extra = this._accountRuntimeVars(oid);
        ir.set_variables({ ...this.variables, ...extra, ...this.explicitInputs });
        const loginRes = await this.uiLogin(login, this.forceLogin, {
          saved: savedBucket,
          scope,
          updateDefaultClient: false,
        });
        if (loginRes.status !== 'Pass') {
          return blocked(`账号「${accountMeta.label}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
        }
        this._overrideLoggedUi.add(oid);
      }
      const state = signedIn || this.environment?.login_required ? savedBucket.ui : null;
      return this._replayWithLoginReuse(driver, caseObj, state, { entry, scope, signedIn, login });
    }
    let useState = signedIn || this.environment?.login_required ? this.saved?.ui : null;
    if (this.mixed && projects.dependsOn(caseObj).length) {
      const state = this.flowState ?? useState ?? {};
      const cookies = this.client.jar.serializeSync().cookies.map(c => ({
        name: c.key, value: c.value, path: c.path || '/', domain: c.hostOnly ? c.domain : '.' + c.domain,
        secure: Boolean(c.secure), httpOnly: Boolean(c.httpOnly),
        expires: c.expires && c.expires !== 'Infinity' ? Date.parse(c.expires) / 1000 : -1,
        sameSite: ({ strict: 'Strict', lax: 'Lax', none: 'None' })[c.sameSite] ?? 'Lax',
      }));
      useState = { ...state, origins: state.origins ?? [], cookies };
      this._postLoginLive = null;
    }
    let outcome = await this._replayWithLoginReuse(driver, caseObj, useState, { entry, scope, signedIn, login });
    if (this.mixed && outcome.status === 'Pass') {
      this.flowState = await driver.storageState();
      await this.client.close();
      this.client = api.newClient(this.config, this.flowState);
    }
    if (outcome.status === 'Fail' && signedIn && !this.relogged && !this.cancelRequested() && !(await this.stillSignedIn(login, caseObj?.extensions?.automation?.start_url || ''))) {
      this.relogged = true;
      const relogin = await this.uiLogin(login, true);
      if (relogin.status !== 'Pass') {
        return blocked('登录已过期，重新登录没有成功', 'session_expired');
      }
      outcome = await this._replayWithLoginReuse(driver, caseObj, this.saved?.ui, { entry, scope, signedIn, login });
      outcome.relogin = true;
    }
    return outcome;
  }

  runOne(caseObj) {
    this.count += 1;
    const [authMode, accountMeta, scope, authError] = this._effectiveAuth(caseObj);
    const meta = accountMeta ?? emptyAccountSummary(authMode);
    const envMeta = this._envMeta();
    const safeAccount = Object.fromEntries(Object.entries(meta).filter(([k]) => k !== 'password'));
    this.caseContexts.set(caseObj.id, [envMeta, safeAccount]);
    if (authError) return blocked(authError, 'missing_account');
    const isLoginCase = caseObj.id === this.auth.ui_case || caseObj.id === this.auth.api_case;
    if (this.environment?.login_required && authMode !== 'none' && !meta.account_id && !isLoginCase) {
      return blocked('当前环境需要登录，但未配置可用账号', 'missing_account');
    }
    return ir.with_expansion_scope(() => {
      ir.set_rand(`${this.rand}${this.count}`);
      const accId = meta.account_id || '';
      const irVars = accId ? { ...this.variables, ...this._accountRuntimeVars(accId), ...this.explicitInputs } : this.variables;
      ir.set_variables(irVars);
      return caseObj.kind === 'api'
        ? this._runApiCase(caseObj, authMode, meta, scope)
        : this._runUiCase(caseObj, authMode, meta, scope);
    }, { seq: this.count });
  }

  _loginProbeUrl(automation, targetStartUrl = '') {
    const urlAssertion = (automation.assertions ?? []).find(
      (step) => ['url_contains', 'url_equals'].includes(step?.assertion) && typeof step.expected === 'string' && step.expected.trim(),
    );
    return (
      (typeof automation.landed_url === 'string' && automation.landed_url && automation.landed_url !== automation.start_url ? automation.landed_url : '')
      || (urlAssertion?.expected.startsWith('/') && urlAssertion.expected !== automation.start_url ? urlAssertion.expected : '')
      || (typeof targetStartUrl === 'string' && targetStartUrl && targetStartUrl !== automation.start_url ? targetStartUrl : '')
      || automation.start_url
    );
  }

  async stillSignedIn(login, targetStartUrl = '') {
    const automation = login.extensions.automation;
    const probeUrl = this._loginProbeUrl(automation, targetStartUrl);
    const res = await this.attempt(login, 'login_probe', async () => {
      await this._resetDriver(this.driver, this.saved?.ui, automation);
      await this.driver.goto(this.absolute(probeUrl));
      const rows = [];
      for (const step of automation.assertions ?? []) {
        rows.push(await ui.check(this.driver, step, 3.0));
      }
      return {
        status: rows.length && rows.every((r) => r.passed) ? 'Pass' : 'Fail',
        assertions: rows,
        reused: true,
      };
    });
    return res.status === 'Pass';
  }
}

export function record(run, caseObj, outcome, prerequisite, startedAt, { caseContext = null } = {}) {
  const manifest = executionInputs.load(run);
  if (executionInputs.contentHash(caseObj) !== manifest.case_hashes[caseObj.id]) {
    throw new Error('结果用例内容与实际冻结输入不一致');
  }
  const detail = {};
  for (const k of DETAIL_KEYS) {
    const val = outcome[k];
    if (val !== undefined && val !== null && val !== '' && !(Array.isArray(val) && !val.length)) {
      detail[k] = val;
    }
  }
  if (caseContext !== null) {
    detail.environment = caseContext[0];
    const ctxAcc = caseContext[1] ?? emptyAccountSummary('inherit');
    detail.account = Object.fromEntries(Object.entries(ctxAcc).filter(([k]) => k !== 'password'));
  }
  const env = manifest.environment ?? {};
  if (!Object.hasOwn(detail, 'environment')) {
    detail.environment = {
      id: String(env.id || ''),
      name: String(env.name || ''),
      base_url: String(manifest.config?.base_url || ''),
    };
  }
  if (!Object.hasOwn(detail, 'account')) {
    const acc = manifest.account;
    detail.account = acc && typeof acc === 'object'
      ? Object.fromEntries(Object.entries(acc).filter(([k]) => k !== 'password'))
      : emptyAccountSummary('inherit');
  } else if (detail.account && typeof detail.account === 'object') {
    detail.account = Object.fromEntries(Object.entries(detail.account).filter(([k]) => k !== 'password'));
  }
  const ver = verification(caseObj, outcome);
  if (!Object.hasOwn(detail, 'verification')) detail.verification = ver.verification;
  for (const [key, value] of Object.entries(ver)) {
    if (!Object.hasOwn(detail, key)) detail[key] = value;
  }
  detail.case_scope_hash = manifest.scope_hashes[caseObj.id];
  database.insert('results', {
    run_id: run.id,
    project_id: run.project_id,
    case_id: caseObj.id,
    case_title: caseObj.title,
    kind: caseObj.kind,
    engine: caseObj.kind === 'api' ? 'http' : run.engine,
    status: outcome.status,
    category: outcome.category ?? '',
    reason: outcome.reason ?? '',
    actual: outcome.actual ?? '',
    duration_ms: Math.round(outcome.duration_ms ?? 0),
    started_at: startedAt,
    prerequisite: Number(Boolean(prerequisite)),
    case_revision: caseObj.revision,
    case_content_hash: manifest.case_hashes[caseObj.id],
    input_hash: run.input_hash,
    detail,
  });
}

export function parallelLimit() {
  const parsed = Number.parseInt(process.env.AUTOSKILL_MAX_PARALLEL ?? String(MAX_PARALLEL), 10);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : MAX_PARALLEL;
}

export function reapChildren() {
  for (const [pid, child] of children.entries()) {
    if (child.exitCode !== null || child.signalCode !== null) {
      children.delete(pid);
    }
  }
  return children.size > 0;
}

export function processAlive(pid) {
  return isProcessAlive(pid);
}

function recoverInterruptedTargets(conn, run) {
  if (run.family !== 'replay' || !run.input_manifest) return;
  let manifest;
  try {
    manifest = executionInputs.load(run);
  } catch {
    return;
  }
  const existingIds = new Set(conn.prepare('SELECT case_id FROM results WHERE run_id=?').all(run.id).map((r) => r.case_id));
  const missing = new Set(manifest.selected.filter((id) => !existingIds.has(id)));
  const attemptsDir = join(evidenceDir(run.id), 'attempts');
  if (!existsSync(attemptsDir)) return;
  for (const name of readdirSync(attemptsDir).sort()) {
    if (!missing.size) break;
    if (!name.endsWith('.json')) continue;
    const file = join(attemptsDir, name);
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(file, 'utf-8'));
    } catch {
      continue;
    }
    const identity = receipt?.case_id;
    if (!receipt || typeof identity !== 'string' || !missing.has(identity)) continue;
    if (
      receipt.target_started !== true
      || receipt.run_id !== run.id
      || parsePath(name).name !== receipt.id
      || receipt.input_hash !== run.input_hash
      || receipt.case_content_hash !== manifest.case_hashes[identity]
      || receipt.case_scope_hash !== manifest.scope_hashes[identity]
      || typeof receipt.started_at !== 'string'
    ) {
      continue;
    }
    const caseObj = manifest.cases[identity];
    const detail = {
      target_started: true,
      case_scope_hash: receipt.case_scope_hash,
      interrupted_attempt: receipt.id,
    };
    conn.prepare(
      'INSERT INTO results (run_id,project_id,case_id,case_title,kind,engine,status,category,reason,started_at,'
      + "case_revision,case_content_hash,input_hash,detail) VALUES (?,?,?,?,?,?,'Fail','environment',?,?,?,?,?,?)",
    ).run(
      run.id, run.project_id, identity, caseObj.title, caseObj.kind,
      caseObj.kind === 'api' ? 'http' : run.engine,
      '执行中断，缺少完整结果记录', receipt.started_at, caseObj.revision, receipt.case_content_hash,
      run.input_hash, JSON.stringify(detail),
    );
    conn.prepare(
      'UPDATE runs SET done=(SELECT count(*) FROM results WHERE run_id=? AND prerequisite=0), '
      + "failed=(SELECT count(*) FROM results WHERE run_id=? AND prerequisite=0 AND status='Fail') WHERE id=?",
    ).run(run.id, run.id, run.id);
    missing.delete(identity);
  }
}

export function archiveFailures(runId) {
  try {
    const fn = failureArchive.forRun ?? failureArchive.for_run;
    if (typeof fn === 'function') fn(runId);
  } catch (error) {
    runtimeLog.warn('report', 'archive.failed', { exc: error, run_id: runId });
  }
  try {
    failureArchive.archiveExternal(runId);
  } catch (error) {
    runtimeLog.warn('report', 'archive.external_failed', { exc: error, run_id: runId });
  }
}

export async function syncPlan(run, { planMod = null } = {}) {
  if (run.family === 'load') return;
  let publication = null;
  try {
    const fn = candidatePublication.completeRun ?? candidatePublication.complete_run;
    publication = await fn(run);
  } catch (error) {
    const noteFn = candidatePublication.noteCompletionFailure ?? candidatePublication.note_completion_failure;
    noteFn(run.id);
    run.publication_error = error.message;
    runtimeLog.warn('report', 'sync_plan.failed', { exc: error, run_id: run.id, project_id: run.project_id });
  }
  if (publication !== null && publication !== undefined) run.publication = publication;

  const folders = new Set([run.plan_path ? planFolder(run.plan_path) : paths.caseSkill()]);
  if (run.family === 'replay') {
    try {
      const bindFn = candidatePublication.designBindings ?? candidatePublication.design_bindings;
      for (const [, , folder] of bindFn(run)) {
        folders.add(String(folder));
      }
    } catch {
      // Ignore unmapped bindings.
    }
  }
  const plan = planMod ?? await import('./plan.mjs').catch(() => null);
  if (!plan || typeof plan.sync !== 'function') return;
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    try {
      const hasXlsx = readdirSync(folder).some((f) => f.endsWith('.xlsx'));
      if (hasXlsx) plan.sync({ quiet: true, folder, runId: run.id, run_id: run.id });
    } catch (error) {
      runtimeLog.warn('report', 'sync_plan.failed', { exc: error, run_id: run.id, project_id: run.project_id });
    }
  }
}

export async function recoverRuns({ taskReportsMod = null, planMod = null } = {}) {
  reapChildren();
  const taskReports = taskReportsMod ?? await import('./task-reports.mjs').catch(() => null);
  const forRunFn = taskReports?.forRun ?? taskReports?.for_run;

  for (const run of database.rows("SELECT * FROM runs WHERE status = 'Running'")) {
    if (processAlive(run.pid) && runtimeIdentity.owns(run.pid, run.owner_identity)) continue;
    const recovered = database.withConnection((conn) => {
      const res = conn.prepare(
        "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
        + "current = '', finished_at = ?, claim_token = '', "
        + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END "
        + "WHERE id = ? AND status = 'Running' AND pid IS ? AND claim_token = ? AND owner_identity = ?",
      ).run(
        database.now(),
        '运行进程已结束或不属于当前数据位置，未自动重放未确认的操作',
        run.id,
        run.pid,
        run.claim_token,
        run.owner_identity,
      );
      if (res.changes) recoverInterruptedTargets(conn, run);
      return res.changes;
    });
    if (recovered) {
      runtimeLog.warn('runner', 'run.recovered', {
        run_id: run.id,
        project_id: run.project_id,
        meta: { dead_pid: run.pid },
      });
      const current = database.one('SELECT * FROM runs WHERE id = ?', [run.id]);
      if (current && !current.delete_requested) {
        await syncPlan(current, { planMod });
        if (typeof forRunFn === 'function') forRunFn(run.id);
        await archiveFailures(run.id);
      }
    }
  }
  const pendingFn = candidatePublication.pendingCompletions ?? candidatePublication.pending_completions;
  for (const completed of pendingFn()) {
    await syncPlan(completed, { planMod });
    if (typeof forRunFn === 'function') forRunFn(completed.id);
    await archiveFailures(completed.id);
  }
}

function acquire(runId, token) {
  const claimed = token !== null
    ? database.activateRun(runId, process.pid, token)
    : database.claimRun(runId, process.pid, parallelLimit());
  const run = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
  if (!run) {
    if (token !== null) return [{ id: runId, status: 'Deleted', deleted: true }, false];
    throw new Error(`运行 ${runId} 不存在`);
  }
  return [run, claimed];
}

async function withRunExecutionGuard(runId, callback) {
  const lockDir = join(paths.localPath(), 'locks');
  mkdirSync(lockDir, { recursive: true });
  const release = tryLock(join(lockDir, `exec-${runId}.lock`), true);
  if (!release) {
    throw new Error(`项目 ${runId} 正在执行中，暂不能执行删除或清理操作`);
  }
  try {
    return await callback();
  } finally {
    try {
      release();
    } catch {
      // OS releases handle on close.
    }
  }
}

function logCaseOutcome(run, caseObj, outcome, prerequisite) {
  const status = outcome.status ?? 'Blocked';
  const level = status === 'Pass' ? 'info' : 'warn';
  const err = status === 'Pass' ? null : (outcome.reason || outcome.actual || '');
  runtimeLog.emit(level, 'runner', 'run.case', {
    run_id: run.id,
    project_id: run.project_id,
    case_id: caseObj.id,
    status,
    ms: Math.round(outcome.duration_ms ?? 0),
    err,
    meta: { kind: caseObj.kind, prereq: Boolean(prerequisite), steps: (outcome.steps ?? []).length },
  });
}

async function runCases(run, chosen, session, counts, { taskStateMod = null } = {}) {
  const outcomes = new Map();
  const pending = new Map();
  let interrupted = false;
  const plan = buildPlan(chosen, session.cases);
  const statusMap = { Pass: 'passed', Fail: 'failed' };

  for (const [caseId, prerequisite] of plan) {
    const live = database.one('SELECT cancel FROM runs WHERE id = ?', [run.id]);
    if (!live || live.cancel) {
      interrupted = true;
      break;
    }
    const caseObj = session.cases[caseId];
    const label = `${prerequisite ? '前置：' : !chosen.includes(caseId) ? '后置验证：' : ''}${caseObj.title}`;
    database.update('runs', run.id, { current: label });
    const startedAt = database.now();
    const broken = projects.dependsOn(caseObj).find((dep) => outcomes.get(dep)?.status !== 'Pass');
    let outcome = broken
      ? blocked(`前置用例 ${broken}「${session.cases[broken].title}」未通过，本用例没有执行`, 'prerequisite_failed')
      : await session.runOne(caseObj);
    outcome = await session.summarize(caseObj, outcome);
    outcomes.set(caseId, outcome);
    if (caseObj.extensions?.postconditions?.length) {
      pending.set(caseId, [prerequisite, startedAt]);
    } else {
      record(run, caseObj, outcome, prerequisite, startedAt, { caseContext: session.caseContexts.get(caseId) ?? null });
      logCaseOutcome(run, caseObj, outcome, prerequisite);
    }
    if (chosen.includes(caseId)) {
      counts.done += 1;
      const bucket = statusMap[outcome.status] ?? 'blocked';
      counts[bucket] += 1;
      database.update('runs', run.id, counts);
    }
  }

  for (const [caseId] of [...plan].reverse()) {
    if (!pending.has(caseId)) continue;
    const caseObj = session.cases[caseId];
    const source = outcomes.get(caseId);
    const rows = caseObj.extensions.postconditions.map((target) => (
      database.one('SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1', [run.id, target])
    ));
    if (rows.every((r) => r !== null)) {
      const derived = await session.attempt(caseObj, 'postcondition', () => postconditionOutcome(caseObj, source, rows, { taskStateMod }));
      outcomes.set(caseId, await session.summarize(caseObj, derived));
    }
    const [prerequisite, startedAt] = pending.get(caseId);
    record(run, caseObj, outcomes.get(caseId), prerequisite, startedAt, { caseContext: session.caseContexts.get(caseId) ?? null });
    logCaseOutcome(run, caseObj, outcomes.get(caseId), prerequisite);
  }

  counts.done = chosen.filter((id) => outcomes.has(id)).length;
  counts.passed = 0;
  counts.failed = 0;
  counts.blocked = 0;
  for (const id of chosen) {
    if (outcomes.has(id)) {
      const bucket = statusMap[outcomes.get(id).status] ?? 'blocked';
      counts[bucket] += 1;
    }
  }
  database.update('runs', run.id, counts);
  if (interrupted) return 'Cancelled';
  return counts.failed ? 'Fail' : counts.blocked ? 'Blocked' : 'Pass';
}

async function executeClaimed(run, { taskStateMod = null } = {}) {
  const started = performance.now();
  const runId = run.id;
  const chosen = typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : run.case_ids;
  process.env.AUTOSKILL_HEADED = run.headed ? '1' : '0';
  const counts = { done: 0, passed: 0, failed: 0, blocked: 0 };
  let final = 'Pass';
  let reason = '';
  let session = null;

  runtimeLog.info('runner', 'run.start', {
    run_id: runId,
    project_id: run.project_id,
    task_id: run.task_id,
    meta: {
      engine: run.engine,
      trigger: run.trigger,
      total: chosen.length,
      queue_ms: runtimeLog.sinceIsoMs(run.created_at),
    },
  });

  try {
    if (run.cancel) {
      database.finishRun(runId, process.pid, counts, 'Cancelled', '');
      runtimeLog.warn('runner', 'run.finish', {
        run_id: runId,
        project_id: run.project_id,
        status: 'Cancelled',
        ms: runtimeLog.elapsedMs(started),
        meta: counts,
      });
      return database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    }
    if (!run.input_hash) {
      const [frozen] = executionInputs.freeze(run.project_id, chosen, run.engine);
      database.update('runs', runId, { ...frozen, input_manifest: dataRefs.store(frozen.input_manifest) });
      Object.assign(run, frozen);
    }
    session = new Session(run, Boolean(run.force_login));
    final = await secrets.withValues(session.manifest.credentials, () => runCases(run, chosen, session, counts, { taskStateMod }));
  } catch (error) {
    if (error?.name === 'Error' && !error.stack?.includes('TypeError')) {
      final = 'Blocked';
      reason = error.message;
    } else {
      final = 'Blocked';
      reason = `运行器出错：${error?.name || 'Error'}`;
      runtimeLog.error('runner', 'run.exception', {
        exc: error,
        run_id: runId,
        project_id: run.project_id,
        ms: runtimeLog.elapsedMs(started),
      });
    }
  } finally {
    if (session) {
      try {
        await session.close();
      } catch {
        // Ignore cleanup failures.
      }
    }
  }

  if (!database.one('SELECT id FROM runs WHERE id = ?', [runId])) {
    runtimeLog.warn('runner', 'run.finish', {
      run_id: runId,
      project_id: run.project_id,
      task_id: run.task_id,
      status: 'Deleted',
      ms: runtimeLog.elapsedMs(started),
      err: '运行已删除',
      meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
    });
    return { id: runId, project_id: run.project_id, status: 'Deleted', deleted: true, trigger: run.trigger };
  }
  if (reason) {
    database.withConnection((conn) => {
      recoverInterruptedTargets(conn, run);
      const row = conn.prepare('SELECT done, failed FROM runs WHERE id=?').get(runId);
      if (row) {
        counts.done = row.done;
        counts.failed = row.failed;
      }
    });
  }
  database.finishRun(runId, process.pid, counts, final, reason);
  runtimeLog.emit(final === 'Pass' ? 'info' : 'warn', 'runner', 'run.finish', {
    run_id: runId,
    project_id: run.project_id,
    task_id: run.task_id,
    status: final,
    ms: runtimeLog.elapsedMs(started),
    err: reason,
    meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
  });
  return database.one('SELECT * FROM runs WHERE id = ?', [runId])
    ?? { id: runId, project_id: run.project_id, status: 'Deleted', deleted: true, trigger: run.trigger };
}

function executeGuarded(runId, forceLogin, claimToken, { loadTestingMod = null, planMod = null, taskStateMod = null } = {}) {
  if (forceLogin) {
    database.execute("UPDATE runs SET force_login = 1 WHERE id = ? AND status = 'Queued'", [runId]);
  }
  const [run, claimed] = acquire(runId, claimToken);
  if (run.deleted) return run;
  if (!claimed) {
    return claimToken !== null || database.FINISHED.includes(run.status) ? run : null;
  }
  return taskContext.withSession(run.session_id || null, async () => {
    try {
      if (run.family === 'load') {
        const loadTesting = loadTestingMod ?? await import('./load-testing.mjs');
        return await loadTesting.executeClaimed(run);
      }
      return await executeClaimed(run, { taskStateMod });
    } finally {
      if (database.one('SELECT id FROM runs WHERE id = ?', [runId])) {
        await syncPlan(run, { planMod });
      }
    }
  });
}

export async function execute(runId, forceLogin = false, {
  claimToken = null,
  taskReportsMod = null,
  taskStateMod = null,
  loadTestingMod = null,
  planMod = null,
} = {}) {
  database.init();
  const taskReports = taskReportsMod ?? await import('./task-reports.mjs').catch(() => null);
  const forRunFn = taskReports?.forRun ?? taskReports?.for_run;
  let result = null;
  while (true) {
    result = await withRunExecutionGuard(runId, () => executeGuarded(runId, forceLogin, claimToken, {
      loadTestingMod, planMod, taskStateMod,
    }));
    if (result !== null) break;
    await recoverRuns({ taskReportsMod, planMod });
    await sleepMs(100);
  }
  const report = result.deleted
    ? { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false }
    : (result.trigger === 'login' || result.trigger === 'candidate')
      ? { status: 'skipped', reason: '内部验证运行不单独生成运行报告', retryable: false }
      : (typeof forRunFn === 'function'
        ? forRunFn(runId)
        : { status: 'skipped', reason: '报告模块未加载', retryable: false });
  result = { ...result, test_report: report };
  if (!result.deleted) {
    await archiveFailures(runId);
    if (!database.one('SELECT id FROM runs WHERE id = ?', [runId])) {
      result.test_report = { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false };
    }
  }
  return publicRun(result, { taskStateMod });
}

export async function spawn(runId, forceLogin = false, { taskReportsMod = null, planMod = null } = {}) {
  const token = randomUUID().replaceAll('-', '');
  if (forceLogin) {
    database.execute("UPDATE runs SET force_login = 1 WHERE id = ? AND status = 'Queued'", [runId]);
  }
  if (!database.claimRun(runId, process.pid, parallelLimit(), token)) {
    return null;
  }
  let child;
  try {
    child = spawnChild(
      process.execPath,
      [THIS_FILE, runId, '--claim-token', token],
      {
        cwd: paths.APP,
        env: paths.childEnv(),
        stdio: 'ignore',
        windowsHide: true,
      },
    );
  } catch (error) {
    runtimeLog.error('runner', 'run.spawn_failed', { exc: error, run_id: runId });
    database.execute(
      "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
      + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END, finished_at = ?, claim_token = '', pid = NULL "
      + "WHERE id = ? AND status = 'Running' AND claim_token = ?",
      [`无法启动运行进程：${error?.name || 'Error'}`, database.now(), runId, token],
    );
    const current = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    if (current && !current.delete_requested) {
      await syncPlan(current, { planMod });
      const taskReports = taskReportsMod ?? await import('./task-reports.mjs').catch(() => null);
      const forRunFn = taskReports?.forRun ?? taskReports?.for_run;
      if (typeof forRunFn === 'function') forRunFn(runId);
    }
    return null;
  }
  children.set(child.pid, child);
  const owner = runtimeIdentity.current(child.pid);
  const ownerJson = `{${Object.entries(owner).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')}}`;
  database.execute(
    "UPDATE runs SET pid = ?, owner_identity = ? WHERE id = ? AND status = 'Running' AND claim_token = ?",
    [child.pid, ownerJson, runId, token],
  );
  return child.pid;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const runId = process.argv[2];
  const rest = process.argv.slice(3);
  const tokenIdx = rest.indexOf('--claim-token');
  const claimToken = tokenIdx !== -1 ? rest[tokenIdx + 1] ?? null : null;
  const forceLogin = rest.includes('--force-login');
  setImmediate(async () => {
    try {
      await execute(runId, forceLogin, { claimToken });
    } catch (error) {
      runtimeLog.error('runner', 'run.crash', { exc: error, run_id: runId ?? null });
      process.exitCode = 1;
    }
  });
}

export const replay_engine = replayEngine;
export const plan_folder = planFolder;
export const plan_reference = planReference;
export const public_run = publicRun;
export const evidence_dir = evidenceDir;
export const make_driver = makeDriver;
export const build_plan = buildPlan;
export const validate_postconditions = validatePostconditions;
export const summarize_outcomes = summarizeOutcomes;
export const postcondition_outcome_sync = postconditionOutcomeSync;
export const postcondition_outcome = postconditionOutcome;
export const parallel_limit = parallelLimit;
export const reap_children = reapChildren;
export const process_alive = processAlive;
export const archive_failures = archiveFailures;
export const sync_plan = syncPlan;
export const recover_runs = recoverRuns;
