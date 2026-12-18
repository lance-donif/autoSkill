import { hexId, readJsonStrict, sha256, sha256File, shortSha256, stableJson } from './files.mjs';
// Run cases: resolve prerequisites, reuse or renew the login, record every result.
import { spawn as spawnChild } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, parse as parsePath, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { headed } from './browser-config.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import { isValidPostconditionList, visitDependencyClosure } from './case-graph.mjs';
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
import * as taskState from './task-state.mjs';
import { isProcessAlive } from './win32.mjs';

const { caseOutcome } = taskState;
const THIS_FILE = fileURLToPath(import.meta.url);
export const ENGINES = ['playwright'];
export const MAX_PARALLEL = 2;
const children = new Map();
const activeSessions = new Map();
let browserLaunchChain = Promise.resolve();
let lastWorkerStartedAt = 0;

function sleepMs(ms) {
  return new Promise((resolveFn) => setTimeout(resolveFn, ms));
}

export function nextWorkerStartedAt() {
  const raw = Number((performance.timeOrigin + performance.now()).toFixed(6));
  const monotonic = raw > lastWorkerStartedAt ? raw : Number((lastWorkerStartedAt + 0.001).toFixed(6));
  lastWorkerStartedAt = monotonic;
  return monotonic;
}

export function browserProfileTempDir(runId) {
  const safeId = String(runId ?? 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
  const rootTmp = process.platform === 'linux' ? '/tmp' : tmpdir();
  return join(rootTmp, `as-pw-${safeId}`);
}

export function releaseBrowserProfileTempDir(runId) {
  if (!runId) return;
  const dir = browserProfileTempDir(runId);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (!existsSync(dir)) return;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
      if (!existsSync(dir)) return;
    } catch {
      // Retry when dying Chromium utility subprocesses briefly recreate files (ENOTEMPTY).
    }
  }
}

export function notifyCancel(runId) {
  const active = activeSessions.get(runId);
  if (active) active.abortActiveIo();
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

function resolveAccountLockAndBatch(projectId, envId, platformId, resolvedAccountId, batchId) {
  const lockKey = sessions.accountLockKey({
    platformId,
    environmentId: envId,
    accountId: resolvedAccountId,
  }) || (resolvedAccountId ? `account:${projectId}:${envId || 'default'}:${resolvedAccountId}` : '');
  const effectiveBatchId = batchId ?? (
    resolvedAccountId
      ? `flow-${shortSha256(`${projectId}:${envId}`, 12)}`
      : null
  );
  return { lockKey, effectiveBatchId };
}

async function capturePlanLinkIfNeeded(candidateCases, planMod, prepared, manifest) {
  if (candidateCases !== null) return;
  const plan = planMod ?? await import('./plan.mjs').catch(() => null);
  const capFn = plan?.captureLinkedExecution ?? plan?.capture_linked_execution;
  if (typeof capFn === 'function') capFn(prepared, manifest);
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
  regression = null,
  repetitionIndex = 1,
  repetitionTotal = 1,
  designVersion = null,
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
    trigger,
    regression,
    repetitionIndex,
    repetitionTotal,
    designVersion,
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
  const { lockKey, effectiveBatchId } = resolveAccountLockAndBatch(
    projectId, envId, platformId, resolvedAccountId, batchId,
  );
  const prepared = {
    id: database.newId('run'),
    batch_id: effectiveBatchId,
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
  await capturePlanLinkIfNeeded(candidateCases, planMod, prepared, manifest);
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
    const mod = taskStateMod ?? taskState;
    if (state !== null) result.state = state;
    else if (mod && typeof mod.run === 'function') result.state = mod.run(run);
  }
  return result;
}

export function publicRun(run, { state = null, taskStateMod = null } = {}) {
  return Promise.resolve(publicRunSync(run, { state, taskStateMod: taskStateMod ?? taskState }));
}

function insertRunRecord(conn, prepared) {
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
}

export function enqueue(prepared, { connection = null, taskStateMod = null } = {}) {
  const stored = connection
    ? insertRunRecord(connection, prepared)
    : database.withConnection((conn) => insertRunRecord(conn, prepared));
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

export function makeDriver(engine, config, { headless = null } = {}) {
  if (!ENGINES.includes(engine)) {
    throw new Error('旧执行器已下线，请用 Playwright 重新运行');
  }
  const resolvedHeadless = headless === null ? !headed() : Boolean(headless);
  return PlaywrightDriver.create(config, resolvedHeadless);
}

async function waitBrowserProcessExit(proc, budgetMs = 250) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill('SIGKILL');
  } catch {
    return;
  }
  await Promise.race([
    new Promise((resolveFn) => proc.once('exit', resolveFn)),
    sleepMs(budgetMs),
  ]);
}

function safeSerializeBody(value) {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // Fall back to String conversion for circular/BigInt/throwing objects.
  }
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

async function closeDriverBounded(driver, timeoutMs = 2500) {
  if (!driver) return;
  const wasPooled = Boolean(driver.isPooledBrowser);
  const pooledSlot = wasPooled ? (driver._pooledSlot ?? null) : null;
  const proc = !wasPooled && typeof driver.browser?.process === 'function' ? driver.browser.process() : null;
  let timer = null;
  let closeSettled = false;
  let closeFailed = false;
  try {
    const closePromise = Promise.resolve()
      .then(() => driver.close())
      .then(
        () => { closeSettled = true; },
        () => { closeSettled = true; closeFailed = true; },
      );
    await Promise.race([
      closePromise,
      new Promise((resolveFn) => {
        timer = setTimeout(resolveFn, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (pooledSlot && (!closeSettled || closeFailed)) {
      pooledSlot.busy = false;
      pooledSlot.lastUsed = Date.now();
      if (Array.isArray(pooledSlot.handles)) {
        for (const h of pooledSlot.handles) {
          try { h.unref?.(); } catch { /* ignore handle errors */ }
        }
      }
      if (driver._pooledSlot === pooledSlot) driver._pooledSlot = null;
    }
  }
  if (!wasPooled) await waitBrowserProcessExit(proc);
}

function launchDriverInIsolatedTemp(engine, config, { headless, profileDir }) {
  const next = browserLaunchChain.then(async () => {
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const hadTmp = Object.hasOwn(process.env, 'TMPDIR');
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = profileDir;
    try {
      return await makeDriver(engine, config, { headless });
    } finally {
      if (hadTmp) process.env.TMPDIR = prevTmp;
      else Reflect.deleteProperty(process.env, 'TMPDIR');
    }
  });
  browserLaunchChain = next.catch(() => null);
  return next;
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

function validateSinglePostcondition(identity, target, casesMap) {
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

export function validatePostconditions(casesMap, selected = null) {
  const keys = selected === null ? Object.keys(casesMap) : selected;
  for (const identity of keys) {
    const c = casesMap[identity];
    const ext = c.extensions ?? {};
    if (!Object.hasOwn(ext, 'postconditions')) continue;
    const targets = ext.postconditions;
    if (!isValidPostconditionList(c, targets)) {
      throw new Error(`${identity}.extensions.postconditions 必须是非空且不重复的 API 用例编号列表`);
    }
    for (const target of targets) {
      validateSinglePostcondition(identity, target, casesMap);
    }
  }
}

export function buildPlan(chosen, casesMap) {
  const order = [];
  const visited = new Set();
  const visiting = new Set();
  const targetSet = new Set(chosen);

  for (const id of targetSet) {
    const first = order.length;
    visitDependencyClosure(id, casesMap, { order, visited, visiting });
    const added = order.slice(first);
    validatePostconditions(casesMap, added);
    for (const key of added) {
      for (const target of casesMap[key].extensions?.postconditions ?? []) targetSet.add(target);
    }
  }
  return order.map((caseId) => [caseId, !targetSet.has(caseId)]);
}

function buildExecutionPlanForSession(chosen, session) {
  const basePlan = buildPlan(chosen, session.cases);
  const regSchedule = session.manifest?.regression_schedule;
  if (!regSchedule || !Array.isArray(regSchedule.ordered_all_ids) || !regSchedule.ordered_all_ids.length) {
    return basePlan;
  }
  const prereqFlagById = new Map(basePlan);
  const ordered = [];
  const placed = new Set();
  const placeWithDeps = (id) => {
    if (placed.has(id) || !prereqFlagById.has(id)) return;
    for (const dep of projects.dependsOn(session.cases[id])) {
      placeWithDeps(dep);
    }
    placed.add(id);
    ordered.push([id, prereqFlagById.get(id)]);
  };
  for (const id of regSchedule.ordered_all_ids) placeWithDeps(id);
  for (const [id] of basePlan) placeWithDeps(id);
  return ordered;
}

function stripMissingScreenshots(outcome, missing) {
  for (const result of [outcome, ...(outcome.setup_cases ?? [])]) {
    result.screenshots = (result.screenshots ?? []).filter((n) => !missing.has(n));
    for (const assertion of result.assertions ?? []) {
      if (missing.has(assertion.screenshot)) {
        Reflect.deleteProperty(assertion, 'screenshot');
      }
    }
  }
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
      const digest = sha256File(file);
      artifacts.push({ path: name, sha256: digest });
    } catch (error) {
      missing.add(name);
      if (!outcome.screenshot_warnings) outcome.screenshot_warnings = [];
      outcome.screenshot_warnings.push({ path: name, operation: 'read', error: error?.name || 'Error' });
    }
  }
  if (missing.size) stripMissingScreenshots(outcome, missing);
  return artifacts;
}

export const DETAIL_KEYS = [
  'target_started', 'execution_only_pass', 'steps', 'assertions', 'action_evidence', 'request', 'response', 'screenshots',
  'screenshot_warnings', 'fallbacks', 'reused', 'relogin', 'write_deduplicated', 'extracted', 'attempts', 'verification',
  'business_status', 'business_verified', 'performance_status', 'performance_assertions',
  'execution_status', 'execution_blocker', 'last_attempt_status', 'load_user', 'load_iteration',
  'postcondition_source', 'postcondition_results', 'setup_cases', 'healing_actions', 'environment', 'account',
];

function countApiRuleObjectChecks(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return 0;
  const statusCount = Number(Object.hasOwn(rules, 'status') && rules.status !== null && rules.status !== undefined);
  const headerCount = rules.header_contains && typeof rules.header_contains === 'object'
    ? Object.keys(rules.header_contains).length
    : 0;
  const bodyCount = Array.isArray(rules.body_contains)
    ? rules.body_contains.length
    : Number(typeof rules.body_contains === 'string' && rules.body_contains.length > 0);
  const bodyNotCount = Array.isArray(rules.body_not_contains)
    ? rules.body_not_contains.length
    : Number(typeof rules.body_not_contains === 'string' && rules.body_not_contains.length > 0);
  const jsonCount = rules.json_equals && typeof rules.json_equals === 'object'
    ? Object.keys(rules.json_equals).length
    : 0;
  const schemaCount = Number(Object.hasOwn(rules, 'schema') && rules.schema !== null && rules.schema !== undefined);
  const maxMsCount = Number(Object.hasOwn(rules, 'max_ms') && rules.max_ms !== null && rules.max_ms !== undefined);
  return statusCount + headerCount + bodyCount + bodyNotCount + jsonCount + schemaCount + maxMsCount;
}

function countApiDeclaredChecks(caseObj) {
  const rawAssertions = caseObj.assertions;
  const rawExpect = caseObj.expect;
  if (Array.isArray(rawAssertions)) return rawAssertions.length;
  if (rawAssertions && typeof rawAssertions === 'object') {
    const base = countApiRuleObjectChecks(rawAssertions);
    if (base > 0) return base;
  }
  if (Array.isArray(rawExpect)) return rawExpect.length;
  return countApiRuleObjectChecks(rawExpect);
}

function countUiInlineExpects(caseObj) {
  if (caseObj.kind === 'api') return 0;
  const actions = caseObj.extensions?.automation?.actions ?? [];
  return actions.filter(
    (s) => s && typeof s === 'object' && !Object.hasOwn(s, 'assertion') && s.expect && typeof s.expect === 'object',
  ).length;
}

function expectedAssertionCount(caseObj) {
  const postconditions = caseObj.extensions?.postconditions ?? [];
  if (caseObj.kind === 'api') {
    return countApiDeclaredChecks(caseObj) + postconditions.length;
  }
  const automation = caseObj.extensions?.automation ?? {};
  const actions = automation.actions ?? [];
  return (automation.assertions ?? []).length
    + actions.filter((s) => Object.hasOwn(s, 'assertion')).length
    + postconditions.length;
}

function postconditionsMatch(caseObj, outcome) {
  const postconditions = caseObj.extensions?.postconditions ?? [];
  if (!postconditions.length) return true;
  const observedIds = (outcome.postcondition_results ?? []).map((r) => r.case_id);
  return JSON.stringify(observedIds) === JSON.stringify(postconditions);
}

function completedUiReplay(caseObj, outcome, assertions, expectedChecks) {
  const automation = caseObj.extensions?.automation ?? {};
  const steps = outcome.steps ?? [];
  const allStepsDone = steps.every((step) => step.status === 'done');
  if (outcome.write_deduplicated) {
    return allStepsDone && assertions.length === (automation.assertions ?? []).length;
  }
  const businessSteps = steps.filter((step) => !step.entry && !step.healing);
  const expectedStepCount = 1 + (automation.actions ?? []).length + (automation.setup_cases ?? []).length;
  return allStepsDone && assertions.length === expectedChecks && businessSteps.length === expectedStepCount;
}

function completedReplay(caseObj, outcome) {
  if (!outcome.target_started || outcome.reused || outcome.status !== 'Pass') return false;
  const assertions = outcome.assertions ?? [];
  if (assertions.some((row) => row.passed !== true) || !postconditionsMatch(caseObj, outcome)) return false;
  const expectedChecks = expectedAssertionCount(caseObj);
  if (caseObj.kind === 'api') {
    return Boolean(outcome.request)
      && outcome.response?.status === caseObj.assertions?.status
      && assertions.length === expectedChecks;
  }
  return completedUiReplay(caseObj, outcome, assertions, expectedChecks);
}

function postconditionDetail(result) {
  return typeof result?.detail === 'string' ? JSON.parse(result.detail) : (result?.detail ?? {});
}

function postconditionBusiness(caseObj, source, results) {
  const ownExt = Object.fromEntries(Object.entries(caseObj.extensions ?? {}).filter(([k]) => k !== 'postconditions'));
  const own = verification({ ...caseObj, extensions: ownExt }, source);
  if (own.business_status === 'Fail' || results.some((row) => postconditionDetail(row).business_status === 'Fail')) {
    return 'Fail';
  }
  const expected = caseObj.extensions?.postconditions ?? [];
  const invalidSource = JSON.stringify(results.map((r) => r.case_id)) !== JSON.stringify(expected)
    || source.status !== 'Pass'
    || source.reused
    || source.category === 'session_expired'
    || caseObj.extensions?.oracle?.source === 'observation';
  if (invalidSource) return 'Unverified';
  return results.every((row) => postconditionDetail(row).business_status === 'Pass') ? 'Pass' : 'Unverified';
}

function evaluateInitialBusinessStatus(caseObj, outcome, rows, perfStatus, checked) {
  if (!checked) return 'Unverified';
  const hasFailedRow = rows.some((r) => r.passed === false);
  if (outcome.business_status === 'Fail' || ([undefined, null, '', 'assertion_failed'].includes(outcome.category) && hasFailedRow)) {
    return 'Fail';
  }
  const apiPerfOnlyFail = caseObj.kind === 'api' && perfStatus === 'Fail' && outcome.category === 'assertion_failed';
  if ((outcome.status === 'Pass' || apiPerfOnlyFail) && rows.every((r) => r.passed === true)) {
    return 'Pass';
  }
  return 'Unverified';
}

function resolveExecutionState(outcome) {
  const interrupted = outcome.category === 'cancelled' || outcome.execution_blocker?.category === 'cancelled';
  if (interrupted || outcome.status === 'Cancelled') return 'cancelled';
  return outcome.execution_blocker || outcome.status === 'Blocked' ? 'blocked' : 'completed';
}

function hasDeclaredAssertions(caseObj) {
  if (caseObj.kind === 'api') {
    return apiAssertion(caseObj) || countApiRuleObjectChecks(caseObj.expect) > 0 || Array.isArray(caseObj.expect);
  }
  const automation = caseObj.extensions?.automation ?? {};
  return Boolean(
    (automation.assertions ?? []).length
    || (automation.actions ?? []).some((s) => Object.hasOwn(s, 'assertion'))
    || countUiInlineExpects(caseObj) > 0,
  );
}

function refineBusinessWithPostconditionsAndCompleteness(caseObj, outcome, initialBusiness, complete, declared, independent, probe) {
  const extensions = caseObj.extensions ?? {};
  let business = complete && !declared && independent ? 'Pass' : initialBusiness;
  if (extensions.postconditions?.length) {
    if (outcome.postcondition_source != null && Array.isArray(outcome.postcondition_results)) {
      business = postconditionBusiness(caseObj, outcome.postcondition_source, outcome.postcondition_results);
    } else if (business === 'Pass') {
      business = 'Unverified';
    }
  }
  const incompleteTargetPass = outcome.target_started
    && outcome.status === 'Pass'
    && !complete
    && !probe
    && !outcome.reused
    && (!extensions.postconditions?.length || outcome.postcondition_results !== undefined);
  if (incompleteTargetPass) business = 'Fail';
  if (business === 'Pass' && extensions.functional_design?.state === 'unmapped') business = 'Unverified';
  return business;
}

function collectVerificationRows(outcome) {
  const explicitRows = (outcome.assertions ?? []).filter((row) => row.scope !== 'performance');
  const inlineRows = Array.isArray(outcome.action_evidence)
    ? outcome.action_evidence.filter((e) => Boolean(e?.expect_kind)).map((e) => ({ passed: e.verified === true }))
    : [];
  return [...explicitRows, ...inlineRows];
}

export function verification(caseObj, outcome, { probe = false } = {}) {
  const declared = hasDeclaredAssertions(caseObj);
  const independent = caseObj.extensions?.oracle?.source !== 'observation';
  const perf = (outcome.assertions ?? []).filter((row) => row.scope === 'performance');
  const perfStatus = perf.length ? (perf.some((row) => row.passed === false) ? 'Fail' : 'Pass') : 'Unverified';
  const rows = collectVerificationRows(outcome);
  const checked = declared && independent && rows.length > 0 && !(probe || outcome.reused || outcome.category === 'session_expired');
  const initialBusiness = evaluateInitialBusinessStatus(caseObj, outcome, rows, perfStatus, checked);
  const complete = !probe && completedReplay(caseObj, outcome);
  const business = refineBusinessWithPostconditionsAndCompleteness(
    caseObj, outcome, initialBusiness, complete, declared, independent, probe,
  );
  return {
    ...(complete && business === 'Unverified' ? { execution_only_pass: true } : {}),
    verification: business !== 'Unverified' ? 'verified' : 'unverified',
    business_status: business,
    business_verified: business === 'Pass',
    execution_status: resolveExecutionState(outcome),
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

export function sameUrl(left, right, { ignoreQueryHash = false } = {}) {
  const a = String(left || '').trim().replace(/\/+$/, '');
  const b = String(right || '').trim().replace(/\/+$/, '');
  if (!a || !b) return false;
  if (!ignoreQueryHash && a === b) return true;
  try {
    const uA = new URL(a);
    const uB = new URL(b);
    const httpPair = (uA.protocol === 'http:' || uA.protocol === 'https:')
      && (uB.protocol === 'http:' || uB.protocol === 'https:');
    if (ignoreQueryHash) {
      if (uA.port || uB.port || !httpPair) return false;
      return uA.hostname.toLowerCase() === uB.hostname.toLowerCase()
        && uA.pathname.replace(/\/+$/, '') === uB.pathname.replace(/\/+$/, '');
    }
    const schemeUpgrade = !uA.port && !uB.port && httpPair && uA.protocol !== uB.protocol;
    return schemeUpgrade
      && uA.hostname === uB.hostname
      && uA.pathname.replace(/\/+$/, '') === uB.pathname.replace(/\/+$/, '')
      && uA.search === uB.search
      && uA.hash === uB.hash;
  } catch {
    return false;
  }
}

function normalizePathname(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
  } catch {
    return raw.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  }
}

const COMMON_LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|account\/login|auth\/login)(?:\.html?|\.php|\.aspx?)?$/i;

export function isRedirectedToLoginUrl(currentUrl, loginCase, targetCase) {
  const loginStart = loginCase?.extensions?.automation?.start_url;
  const loginPath = normalizePathname(loginStart);
  const currentPath = normalizePathname(currentUrl);
  const targetPath = normalizePathname(targetCase?.extensions?.automation?.start_url);
  if (!currentPath) return false;
  if (loginPath && currentPath === loginPath && targetPath !== loginPath) return true;
  if (COMMON_LOGIN_PATH_RE.test(currentPath) && !COMMON_LOGIN_PATH_RE.test(targetPath)) return true;
  return false;
}

function attachUiWriteAndAuthMonitor(page, loginCase) {
  if (!page || typeof page.on !== 'function') {
    return { detach() { /* noop */ }, sawAuthFailure: () => false, writeCommitted: () => false };
  }
  const loginPath = normalizePathname(loginCase?.extensions?.automation?.start_url);
  let authFailed = false;
  let committed = false;
  const onResponse = (resp) => {
    try {
      const status = resp.status();
      if (status === 401) authFailed = true;
      const method = resp.request().method().toUpperCase();
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && status >= 200 && status < 300) {
        const respPath = normalizePathname(resp.url());
        const isLoginEndpoint = (loginPath && respPath === loginPath) || /(?:^|\/)(?:login|signin|auth)(?:\/|$)/i.test(respPath);
        if (!isLoginEndpoint) committed = true;
      }
    } catch {
      // Ignore detached response inspection errors.
    }
  };
  page.on('response', onResponse);
  return {
    detach() {
      try { page.off('response', onResponse); } catch { /* ignore */ }
    },
    sawAuthFailure: () => authFailed,
    writeCommitted: () => committed,
  };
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

function formatDriverLaunchError(error) {
  const msg = String(error?.message ?? error);
  if (error?.name === 'Error' && !msg.includes('launch')) return msg;
  const reason = paths.restricted();
  const detail = msg.trim().split(/\r?\n/)[0].slice(0, 200);
  return `浏览器无法启动：${error?.name || 'Error'}`
    + (detail ? `（${detail}）` : '')
    + (reason ? `。当前进程受限：${reason}` : '。运行 autoskill doctor --launch 可以单独检查浏览器');
}

function shouldRetryCaptchaAttempt(outcome, firstCaptcha) {
  if (outcome.status !== 'Fail') return false;
  if (firstCaptcha < 0) return false;
  return (outcome.steps ?? []).some((r) => Number.isInteger(r.action_index) && r.action_index >= firstCaptcha);
}

export class Session {
  constructor(run, forceLogin = false) {
    this.run = run;
    this.pid = run.project_id;
    const loadedManifest = executionInputs.load(run, { checkEngine: true });
    this.frozenManifest = loadedManifest;
    this.manifest = structuredClone(loadedManifest);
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
    this.saved = this.apiOnly ? {} : structuredClone(this.manifest.saved_session || {});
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
    this.tempProfileDir = browserProfileTempDir(run.id);
    this.client = api.newClient(this.config, this.saved?.ui);
    this._reloggedCases = new Set();
    this.attempts = new Map();
    this.caseContexts = new Map();
    this._postLoginLive = null;
    this._cancelled = Boolean(run.cancel);
    this._abortedClients = false;
    this._abortedDriver = false;
    this._cancelWatchTimer = null;
  }

  startCancelWatch() {
    if (this._cancelWatchTimer) return;
    this._cancelWatchTimer = setInterval(() => {
      if (this.cancelRequested()) this.abortActiveIo();
    }, 80);
    this._cancelWatchTimer.unref?.();
  }

  abortActiveIo() {
    this._cancelled = true;
    if (!this._abortedClients) {
      this._abortedClients = true;
      this.client.close().catch(() => { /* ignore */ });
      for (const c of this._overrideClients.values()) {
        c.close().catch(() => { /* ignore */ });
      }
    }
    if (!this._abortedDriver && this.driver?.browser) {
      this._abortedDriver = true;
      this._driverAbortPromise = this.driver.browser.close().catch(() => { /* ignore */ });
    }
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
    const u = extra.username ?? extra.ACCOUNT_USERNAME ?? '';
    const p = extra.password ?? extra.ACCOUNT_PASSWORD ?? '';
    if (u !== '') {
      if (!Object.hasOwn(extra, 'username')) extra.username = u;
      if (!Object.hasOwn(extra, 'ACCOUNT_USERNAME')) extra.ACCOUNT_USERNAME = u;
    }
    if (p !== '') {
      if (!Object.hasOwn(extra, 'password')) extra.password = p;
      if (!Object.hasOwn(extra, 'ACCOUNT_PASSWORD')) extra.ACCOUNT_PASSWORD = p;
    }
    return extra;
  }

  _resolveLoginCredentialOverride(scope = null) {
    const scopedAccId = Array.isArray(scope) && scope[2] ? String(scope[2]) : String(this.account?.account_id || '');
    const accCreds = scopedAccId ? (this.accountCredentials[scopedAccId] || {}) : {};
    const accVars = accCreds.variables || {};
    const envVars = this.config._environment?.variables || this.environment?.variables || {};
    const exp = this.explicitInputs || {};
    const pickFirst = (...vals) => {
      for (const v of vals) {
        if (v !== undefined && v !== null && String(v) !== '') return String(v);
      }
      return '';
    };
    const username = pickFirst(
      exp.username, exp.ACCOUNT_USERNAME,
      accCreds.username, accVars.username, accVars.ACCOUNT_USERNAME,
      envVars.username, envVars.ACCOUNT_USERNAME,
    );
    const password = pickFirst(
      exp.password, exp.ACCOUNT_PASSWORD,
      accCreds.password, accVars.password, accVars.ACCOUNT_PASSWORD,
      envVars.password, envVars.ACCOUNT_PASSWORD,
    );
    return { username, password };
  }

  _withLoginCredentialOverrides(caseObj, scope = null) {
    const { username, password } = this._resolveLoginCredentialOverride(scope);
    if (!username && !password) return caseObj;
    const actions = caseObj?.extensions?.automation?.actions;
    if (!Array.isArray(actions) || !actions.length) return caseObj;

    const fillIndices = [];
    for (let i = 0; i < actions.length; i += 1) {
      const step = actions[i];
      if (!step || !['fill', 'type'].includes(step.action)) continue;
      const locText = JSON.stringify(ir.locators(step));
      if (/captcha|验证码|图形码|verify[_-]?code|check[_-]?code/i.test(locText)) continue;
      fillIndices.push({ index: i, step, locText });
    }
    if (!fillIndices.length) return caseObj;

    const isPassHint = (entry) => (
      /type\s*=\s*['\\"]?password|password|passwd|pwd|密码|口令/i.test(entry.locText)
      || /^\$\{ENV:.*(?:PASS|PWD|SECRET)/i.test(String(entry.step.value ?? ''))
    );
    const isUserHint = (entry) => (
      /user|account|login|email|phone|mobile|账号|用户名|手机|邮箱|工号/i.test(entry.locText)
    );

    let passEntry = fillIndices.find(isPassHint) || null;
    if (!passEntry && fillIndices.length >= 2) passEntry = fillIndices[1];

    let userEntry = fillIndices.find((e) => e !== passEntry && isUserHint(e)) || null;
    if (!userEntry) {
      const remaining = fillIndices.filter((e) => e !== passEntry);
      if (remaining.length > 0 && (!passEntry || remaining[0].index < passEntry.index || fillIndices.length >= 2)) {
        [userEntry] = remaining;
      }
    }

    const canOverrideStep = (step) => {
      const raw = String(step?.value ?? '');
      // Preserve explicit custom {{TEMPLATE}} variables unless they already reference username/password
      if (/^\{\{[A-Za-z_][A-Za-z0-9_:]*\}\}$/.test(raw)) return false;
      return true;
    };

    const cloned = structuredClone(caseObj);
    const clonedActions = cloned.extensions.automation.actions;
    if (username && userEntry && canOverrideStep(userEntry.step)) {
      const targetSig = JSON.stringify(ir.locators(userEntry.step));
      for (const entry of fillIndices) {
        if (entry !== passEntry && JSON.stringify(ir.locators(entry.step)) === targetSig && canOverrideStep(entry.step)) {
          clonedActions[entry.index].value = username;
        }
      }
    }
    if (password && passEntry && canOverrideStep(passEntry.step)) {
      const targetSig = JSON.stringify(ir.locators(passEntry.step));
      for (const entry of fillIndices) {
        if (JSON.stringify(ir.locators(entry.step)) === targetSig && canOverrideStep(entry.step)) {
          clonedActions[entry.index].value = password;
        }
      }
    }
    return cloned;
  }

  _effectiveAuth(caseObj) {
    const override = caseObj.extensions?.auth_override;
    const effective = override && typeof override === 'object' ? override : { mode: 'inherit' };
    const mode = String(effective.mode || 'inherit');
    if (mode === 'none') return ['none', emptyAccountSummary('none'), null, ''];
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
    if (this.account) return ['account', structuredClone(this.account), this.sessionScope, ''];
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
    if (this._cancelWatchTimer) {
      clearInterval(this._cancelWatchTimer);
      this._cancelWatchTimer = null;
    }
    await this.client.close().catch(() => { /* ignore */ });
    for (const c of this._overrideClients.values()) {
      await c.close().catch(() => { /* ignore */ });
    }
    this._overrideClients.clear();
    if (this._driverAbortPromise) {
      await this._driverAbortPromise;
      this._driverAbortPromise = null;
    }
    let drvWasPooled = false;
    if (this.driver) {
      const drv = this.driver;
      drvWasPooled = Boolean(drv.isPooledBrowser);
      this.driver = null;
      if (this.run.headed && !this._cancelled) await sleepMs(1500);
      await closeDriverBounded(drv);
    }
    if (this._browserProc && !drvWasPooled) {
      await waitBrowserProcessExit(this._browserProc);
    }
    this._browserProc = null;
    if (this._abortedDriver) await sleepMs(60);
    releaseBrowserProfileTempDir(this.run.id);
    for (let i = 0; i < 8 && existsSync(this.tempProfileDir); i += 1) {
      await sleepMs(80);
      releaseBrowserProfileTempDir(this.run.id);
    }
  }

  async browser() {
    if (this.apiOnly) throw new Error('独立接口运行不能启动浏览器');
    if (this.cancelRequested()) return null;
    if (this.driver === null && !this.driverError) {
      try {
        const launched = await launchDriverInIsolatedTemp(this.run.engine, this.config, {
          headless: !this.run.headed,
          profileDir: this.tempProfileDir,
        });
        if (this.cancelRequested()) {
          await closeDriverBounded(launched);
          return null;
        }
        launched.cancel_requested = () => this.cancelRequested();
        const isPooled = Boolean(launched.isPooledBrowser);
        this._browserProc = !isPooled && typeof launched.browser?.process === 'function' ? launched.browser.process() : null;
        this.driver = launched;
      } catch (error) {
        this.driverError = formatDriverLaunchError(error);
      }
    }
    return this.driver;
  }

  shot(caseId) {
    return `${caseId.replace(/[^A-Za-z0-9_.-]/g, '_')}.png`;
  }

  absolute(url) {
    return ir.absolute_url(ir.expand(url), this.config.base_url, ir.rebase_origins(this.config));
  }

  async attempt(caseObj, kind, invoke) {
    const attemptId = hexId('attempt-');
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
      outcome = (this.cancelRequested() || (error instanceof ui.StepError && error.category === 'cancelled'))
        ? cancelled()
        : blocked(`执行器出错：${error?.name || 'Error'}`, 'environment');
    }
    if (this.cancelRequested() && outcome.status !== 'Pass') {
      outcome = cancelled();
    } else if (receipt.target_started) {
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
    let storedOutcome;
    const rawBody = outcome?.response?.body;
    if (outcome?.response && rawBody != null) {
      const serialized = safeSerializeBody(rawBody);
      if (typeof serialized === 'string' && serialized.length > 4096) {
        const { body: _body, ...respMeta } = outcome.response;
        const { response: _response, ...outcomeRest } = outcome;
        storedOutcome = {
          ...structuredClone(outcomeRest),
          response: {
            ...structuredClone(respMeta),
            body: `${serialized.slice(0, 4096)}…[truncated:${serialized.length}]`,
            body_truncated: true,
          },
        };
      } else {
        storedOutcome = structuredClone(outcome);
      }
    } else {
      storedOutcome = structuredClone(outcome);
    }
    if (!this.attempts.has(caseObj.id)) this.attempts.set(caseObj.id, []);
    this.attempts.get(caseObj.id).push({ ref: reference, outcome: storedOutcome });
    return outcome;
  }

  apiReplay(client, caseObj, variables, { kind = 'case', managedSession = false } = {}) {
    return this.attempt(caseObj, kind, async () => {
      const outcome = await api.runCase(client, caseObj, this.config, variables);
      this._applyExplicitInputs(variables);
      const status = outcome.response?.status;
      const respUrl = String(outcome.response?.url || '');
      const respLoc = String(outcome.response?.headers?.location || outcome.response?.headers?.Location || '');
      const respBody = outcome.response?.body != null
        ? safeSerializeBody(outcome.response.body).slice(0, 8192)
        : '';
      const softExpired = ((status === 301 || status === 302 || status === 303 || status === 307) && /login|signin|auth/i.test(respLoc))
        || (status === 200 && (/[/#](login|signin)(\?|$|#)/i.test(respUrl) || /"(session_expired|token_expired|not_logged_in|unauthorized)"/i.test(respBody)));
      if (managedSession && outcome.category === 'assertion_failed' && ((status === 401 || status === 403) || softExpired)
        && ![401, 403].includes(caseObj.assertions.status)) {
        outcome.status = 'Blocked';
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

  async _extractUiVariables(caseObj) {
    const values = Object.create(null);
    for (const [name, selector] of Object.entries(caseObj.extensions.extract)) {
      const loc = { by: 'css', value: ui._require_resolved(ir.expand(selector)) };
      if (await this.driver.count(loc) !== 1) return blocked('提取目标不唯一或不存在：' + name, 'missing_variable');
      const value = String(await this.driver.read(loc, 'text') ?? '').trim();
      if (!value) return blocked('页面没有返回：' + name, 'missing_variable');
      values[name] = value;
    }
    this.variables = { ...this.variables, ...values, ...this.explicitInputs };
    return Object.keys(values);
  }

  async _hasVisibleLoginInput(loginCase) {
    if (!this.driver) return false;
    try {
      const pwdLoc = { by: 'css', value: 'input[type="password"]' };
      if ((await this.driver.count(pwdLoc)) > 0 && await this.driver.read(pwdLoc, 'visible')) {
        return true;
      }
    } catch {
      // Fall through to login case fill locators.
    }
    const actions = loginCase?.extensions?.automation?.actions ?? [];
    const fillStep = actions.find((s) => ['fill', 'type'].includes(s?.action) && ir.locators(s).length > 0);
    if (!fillStep) return false;
    try {
      for (const rawLoc of ir.locators(fillStep)) {
        const resolved = ui._require_resolved(ir.expand(rawLoc));
        if ((await this.driver.count(resolved)) > 0 && await this.driver.read(resolved, 'visible')) {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  }

  async _checkUiSessionExpired(caseObj, loginCase, monitor) {
    if (monitor.sawAuthFailure()) return true;
    const curUrl = await Promise.resolve().then(() => this.driver.url()).catch(() => '');
    if (isRedirectedToLoginUrl(curUrl, loginCase, caseObj)) return true;
    return this._hasVisibleLoginInput(loginCase);
  }

  async _executeSingleUiAttempt(attemptId, caseObj, {
    entry, keepPage, postEnterActions, signedIn, login, isReloginRetry,
  }) {
    const monitor = signedIn && login && !isReloginRetry
      ? attachUiWriteAndAuthMonitor(this.driver?.page, login)
      : null;
    let result;
    try {
      result = await ui.runCase(
        this.driver,
        caseObj,
        this.config,
        evidenceDir(this.run.id),
        this.shot(attemptId),
        {
          ...(entry ? { entry } : {}),
          ...(keepPage ? { keepPage: true } : {}),
          ...(postEnterActions?.length ? { postEnterActions } : {}),
          projectId: this.run?.project_id || null,
          ...(signedIn ? { autoDismissLoginModal: true } : {}),
        },
      );
    } finally {
      monitor?.detach();
    }
    if (result.status === 'Pass' && caseObj.extensions?.extract) {
      const extracted = await this._extractUiVariables(caseObj);
      if (!Array.isArray(extracted)) return extracted;
      result.extracted = extracted;
    }
    if (result.status === 'Fail' && monitor && !this.cancelRequested()) {
      if (await this._checkUiSessionExpired(caseObj, login, monitor)) {
        result.status = 'Blocked';
        result.category = 'session_expired';
        result.reason = '会话已过期，等待前置登录自动恢复';
        result.write_committed = monitor.writeCommitted();
      }
    }
    return result;
  }

  async _prepareDriverForAttempt(state, automation, useLivePage) {
    if (useLivePage) return null;
    try {
      await this._resetDriver(this.driver, state, automation);
      return null;
    } catch (error) {
      const [, detail] = ui.classify(error, this.driver);
      return blocked(`浏览器重启失败：${detail}`, 'environment');
    }
  }

  _resolveUiAttemptKind(index, isReloginRetry) {
    if (isReloginRetry) return 'relogin_retry';
    return index > 0 ? 'captcha_retry' : 'case';
  }

  async replay(caseObj, state = null, options = {}) {
    const {
      entry = null, keepPage = false, postEnterActions = null,
      signedIn = false, login = null, isReloginRetry = false,
    } = options;
    const automation = caseObj.extensions.automation;
    const firstCaptcha = (automation.actions ?? []).findIndex((s) => s.action === 'captcha');
    const maxAttempts = firstCaptcha >= 0 ? 5 : 1;
    let outcome = null;
    for (let index = 0; index < maxAttempts; index += 1) {
      if (this.cancelRequested()) return cancelled();
      const useLivePage = keepPage && index === 0;
      const resetErr = await this._prepareDriverForAttempt(state, automation, useLivePage);
      if (resetErr) return resetErr;
      const kind = this._resolveUiAttemptKind(index, isReloginRetry);
      outcome = await this.attempt(caseObj, kind, (attemptId) => this._executeSingleUiAttempt(
        attemptId,
        caseObj,
        { entry, keepPage: useLivePage, postEnterActions, signedIn, login, isReloginRetry },
      ));
      if (!shouldRetryCaptchaAttempt(outcome, firstCaptcha)) break;
    }
    return outcome;
  }

  async _verifyCommittedUiWrite(caseObj, state) {
    const automation = caseObj.extensions.automation ?? {};
    await this._resetDriver(this.driver, state, automation);
    return this.attempt(caseObj, 'relogin_retry', async () => {
      const targetUrl = this._targetUrl(automation);
      executionInputs.markTargetStarted();
      await this.driver.goto(targetUrl);
      const rows = [];
      for (const step of automation.assertions ?? []) {
        rows.push(await ui.check(this.driver, step, Number(this.config.timeout_seconds ?? 10)));
      }
      const passed = rows.every((r) => r.passed);
      return {
        status: passed ? 'Pass' : 'Fail',
        category: passed ? '' : 'assertion_failed',
        reason: passed ? '' : '重登恢复后断言未通过（未重复提交已成功写操作）',
        actual: '重登后仅校验已提交写操作结果',
        steps: [{ index: 0, text: `打开 ${targetUrl}`, status: 'done', ms: 0 }],
        assertions: rows,
        duration_ms: 0,
        relogin: true,
        write_deduplicated: true,
      };
    });
  }

  async _dismissLoginTailModals(driver, tail, { skipFlow = null } = {}) {
    if (Array.isArray(tail) && tail.length && !flowStartsWithAction(skipFlow, tail)) {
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
            // Best-effort dismissal of optional post-login modal on cached probe.
          }
        }
      }
    }
    await ui.dismissPostLoginModals(driver, { skipFlow });
  }

  async _probeSavedUiLogin(driver, caseObj, state, probes, tail, scope) {
    const probeUrl = this.absolute(this._loginProbeUrl(caseObj));
    await this._resetDriver(driver, state, caseObj.extensions.automation);
    const probeTimeout = Math.min(Number(this.config?.timeout_seconds ?? 10) || 10, 10);
    const trial = await this.attempt(caseObj, 'login_probe', async () => {
      await driver.goto(probeUrl);
      const rows = [];
      for (const step of probes) rows.push(await ui.check(driver, step, probeTimeout));
      const passed = rows.every((r) => r.passed);
      if (passed && tail.length) await this._dismissLoginTailModals(driver, tail);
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
    if (trial.status !== 'Pass') return null;
    this._postLoginLive = {
      url: await Promise.resolve().then(() => driver.url()).catch(() => ''),
      scopeKey: JSON.stringify(scope ?? this.sessionScope),
    };
    return trial;
  }

  async uiLogin(caseObj, force, { saved = null, scope = null, updateDefaultClient = true } = {}) {
    const driver = await this.browser();
    if (!driver) return blocked(this.driverError, 'environment');
    const bucket = saved ?? this.saved;
    const state = bucket?.ui;
    const effectiveLoginCase = this._withLoginCredentialOverrides(caseObj, scope);
    const probes = effectiveLoginCase.extensions.automation.assertions ?? [];
    const tail = postLoginTailActions(effectiveLoginCase);
    const hasExplicitCredInput = Boolean(
      this.explicitInputs?.username
      || this.explicitInputs?.password
      || this.explicitInputs?.ACCOUNT_USERNAME
      || this.explicitInputs?.ACCOUNT_PASSWORD,
    );
    if (state && probes.length && !force && !hasExplicitCredInput) {
      const reused = await this._probeSavedUiLogin(driver, effectiveLoginCase, state, probes, tail, scope);
      if (reused) return reused;
    }
    const outcome = await this.replay(effectiveLoginCase);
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

  async _tryReuseApiLogin(caseObj, wanted, kept, targetClient, targetVars) {
    if (!wanted.length || !wanted.every((name) => Object.hasOwn(kept, name))) return null;
    const probe = this.cases[this.auth.api_check_case ?? ''];
    const probeRes = probe
      ? await this.apiReplay(targetClient, probe, { ...kept }, { kind: 'login_probe', managedSession: true })
      : { status: 'Pass' };
    if (probeRes.status !== 'Pass') return null;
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

  _persistExtractedApiVariables(wanted, targetVars, bucket, scope) {
    if (!wanted.length) return;
    const extracted = {};
    for (const name of wanted) {
      if (Object.hasOwn(targetVars, name)) extracted[name] = targetVars[name];
    }
    bucket.variables = extracted;
    if (!this.apiOnly) this._saveScopedSession({ variables: bucket.variables, scope });
  }

  async apiLogin(caseObj, force, options = {}) {
    const wanted = Object.keys(caseObj.extensions?.extract ?? {});
    const bucket = options.saved ?? this.saved;
    const targetVars = options.variables ?? this.variables;
    const targetClient = options.client ?? this.client;
    if (!force) {
      const reused = await this._tryReuseApiLogin(caseObj, wanted, bucket?.variables ?? {}, targetClient, targetVars);
      if (reused) return reused;
    }
    const outcome = await this.apiReplay(targetClient, caseObj, targetVars, { managedSession: true });
    if (outcome.status === 'Pass') {
      this._persistExtractedApiVariables(wanted, targetVars, bucket, options.scope ?? null);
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
        client, variables: caseVars, saved: savedBucket, scope,
      });
      if (loginRes.status !== 'Pass') {
        return blocked(`账号「${accountMeta.label}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
      }
      this._overrideLoggedApi.add(oid);
    }
    let outcome = await this.apiReplay(client, caseObj, caseVars, { managedSession: needsApiLogin });
    if (outcome.category === 'session_expired' && needsApiLogin && !this.cancelRequested()) {
      const relogin = await this.apiLogin(login, true, { client, variables: caseVars, saved: savedBucket, scope });
      if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
      outcome = await this.apiReplay(client, caseObj, caseVars, { kind: 'relogin_retry', managedSession: false });
      outcome.relogin = true;
    }
    return outcome;
  }

  async _runStandaloneApiCase(caseObj, anonymous = false) {
    const fresh = api.newClient(this.config);
    try {
      const vars = anonymous ? { ...this.variables } : this.variables;
      const outcome = await this.apiReplay(fresh, caseObj, vars);
      if (!anonymous) {
        const cookies = fresh.jar.store.getAllCookiesSync?.() ?? [];
        for (const cookie of cookies) {
          this.client.jar.setCookieSync(cookie, `${cookie.secure ? 'https' : 'http'}://${cookie.domain}${cookie.path || '/'}`);
        }
      }
      return outcome;
    } finally {
      await fresh.close();
    }
  }

  _runDirectApiLoginCase(caseObj, accountMeta) {
    const accId = accountMeta?.account_id || '';
    if (accId) {
      for (const [k, v] of Object.entries(this._accountRuntimeVars(accId))) {
        if (!Object.hasOwn(this.variables, k)) this.variables[k] = v;
      }
      this._applyExplicitInputs(this.variables);
    }
    return this.apiLogin(caseObj, this.forceLogin);
  }

  async _recoverApiSession(caseObj, needsApiLogin, needsUiLogin) {
    if (needsApiLogin) {
      const login = this.cases[this.auth.api_case ?? ''];
      const relogin = await this.apiLogin(login, true);
      if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
    } else if (needsUiLogin) {
      const uiLoginCase = this.cases[this.auth.ui_case ?? ''];
      const relogin = await this.uiLogin(uiLoginCase, true);
      if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
    } else {
      return null;
    }
    const retried = await this.apiReplay(this.client, caseObj, this.variables, { kind: 'relogin_retry', managedSession: false });
    retried.relogin = true;
    return retried;
  }

  _apiAuthDependencyFlags(caseId) {
    const needsApiLogin = Boolean(this.cases[this.auth.api_case ?? '']) && needs(caseId, this.auth.api_case, this.cases);
    const needsUiLogin = Boolean(this.cases[this.auth.ui_case ?? '']) && needs(caseId, this.auth.ui_case, this.cases);
    return { needsApiLogin, needsUiLogin, managedSession: needsApiLogin || needsUiLogin };
  }

  async _runManagedApiCase(caseObj) {
    const caseId = caseObj.id;
    const { needsApiLogin, needsUiLogin, managedSession } = this._apiAuthDependencyFlags(caseId);
    const outcome = await this.apiReplay(this.client, caseObj, this.variables, { managedSession });
    if (outcome.category === 'session_expired' && managedSession && !this._reloggedCases.has(caseId) && !this.cancelRequested()) {
      this._reloggedCases.add(caseId);
      const recovered = await this._recoverApiSession(caseObj, needsApiLogin, needsUiLogin);
      if (recovered) return recovered;
    }
    return outcome;
  }

  _runApiCase(caseObj, authMode, accountMeta, scope) {
    if (authMode === 'none') return this._runStandaloneApiCase(caseObj, true);
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      return this._runOverrideApiCase(caseObj, accountMeta, scope);
    }
    if (!this.apiOnly) this.stateVariables();
    if (caseObj.id === this.auth.api_case) return this._runDirectApiLoginCase(caseObj, accountMeta);
    if (!this.mixed && !projects.dependsOn(caseObj).length) return this._runStandaloneApiCase(caseObj, false);
    return this._runManagedApiCase(caseObj);
  }

  async _isCandidateLocatorReady(driver, item, ctx, actionName) {
    const loc = ctx?.length && !item.context ? { ...item, context: ctx } : item;
    try {
      if ((await driver.count(loc)) <= (loc.nth ?? 0)) return false;
      return actionName === 'wait_hidden' || Boolean(await driver.read(loc, 'visible'));
    } catch {
      return false;
    }
  }

  async _firstStepReadyOnLivePage(driver, flow) {
    const first = flow?.actions?.[0] || flow?.assertions?.[0] || null;
    if (!first) return true;
    if (first.action === 'navigate' || first.action === 'dialog') return false;
    const rawLocs = ir.locators(first);
    if (!rawLocs.length) return true;
    let expanded;
    let ctx = null;
    try {
      expanded = ui._require_resolved(ir.expand(rawLocs));
      if (Object.hasOwn(first, 'context')) ctx = ui._require_resolved(ir.expand(first.context));
    } catch {
      return false;
    }
    for (const item of expanded) {
      if (await this._isCandidateLocatorReady(driver, item, ctx, first.action)) return true;
    }
    return false;
  }

  async _replayWithLoginReuse(driver, caseObj, state, {
    entry = null, scope = null, signedIn = false, login = null, isReloginRetry = false,
  } = {}) {
    const livePost = this._postLoginLive;
    this._postLoginLive = null;
    const firstFlow = Array.isArray(caseObj.extensions?.automation?.setup_cases) && caseObj.extensions.automation.setup_cases.length
      ? caseObj.extensions.automation.setup_cases[0]?.automation
      : caseObj.extensions?.automation;
    const firstStartUrl = firstFlow?.start_url ? this.absolute(ir.expand(firstFlow.start_url)) : (this.config.base_url || '');
    const scopeKey = JSON.stringify(scope ?? this.sessionScope);
    let keepPage = false;
    const tail = signedIn && login ? postLoginTailActions(login) : [];
    const liveMatchesTarget = Boolean(
      livePost
      && livePost.scopeKey === scopeKey
      && !ui.entryActive(entry)
      && (sameUrl(livePost.url, firstStartUrl) || sameUrl(livePost.url, firstStartUrl, { ignoreQueryHash: true })),
    );
    if (liveMatchesTarget && signedIn) {
      await this._dismissLoginTailModals(driver, tail, { skipFlow: firstFlow });
    }
    if (liveMatchesTarget && (await this._firstStepReadyOnLivePage(driver, firstFlow))) {
      keepPage = true;
    }
    let postEnterActions = null;
    if (!keepPage && signedIn && login && !ui.entryActive(entry)) {
      const loginLanding = this.absolute(this._loginProbeUrl(login, firstStartUrl));
      if (tail.length && (sameUrl(firstStartUrl, loginLanding) || sameUrl(loginLanding, firstStartUrl, { ignoreQueryHash: true })) && !flowStartsWithAction(firstFlow, tail)) {
        postEnterActions = tail;
      }
    }
    return this.replay(caseObj, state, { entry, keepPage, postEnterActions, signedIn, login, isReloginRetry });
  }

  async _runOverrideUiCase(driver, caseObj, accountMeta, scope, entry, signedIn, login) {
    const oid = accountMeta.account_id;
    if (!Object.hasOwn(this._overrideSessions, oid)) this._overrideSessions[oid] = {};
    const savedBucket = this._overrideSessions[oid];
    if (signedIn && !this._overrideLoggedUi.has(oid)) {
      const extra = this._accountRuntimeVars(oid);
      ir.set_variables({ ...this.variables, ...extra, ...this.explicitInputs });
      const loginRes = await this.uiLogin(login, this.forceLogin, {
        saved: savedBucket, scope, updateDefaultClient: false,
      });
      if (loginRes.status !== 'Pass') {
        return blocked(`账号「${accountMeta.label}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
      }
      this._overrideLoggedUi.add(oid);
    }
    const state = signedIn || this.environment?.login_required ? savedBucket.ui : null;
    return this._replayWithLoginReuse(driver, caseObj, state, { entry, scope, signedIn, login });
  }

  _buildMixedUiState(useState) {
    const state = this.flowState ?? useState ?? {};
    const cookies = this.client.jar.serializeSync().cookies.map((c) => ({
      name: c.key,
      value: c.value,
      path: c.path || '/',
      domain: c.hostOnly ? c.domain : '.' + c.domain,
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      expires: c.expires && c.expires !== 'Infinity' ? Date.parse(c.expires) / 1000 : -1,
      sameSite: ({ strict: 'Strict', lax: 'Lax', none: 'None' })[c.sameSite] ?? 'Lax',
    }));
    this._postLoginLive = null;
    return { ...state, origins: state.origins ?? [], cookies };
  }

  async _recoverExpiredUiCase(driver, caseObj, login, { entry, scope, signedIn, writeCommitted }) {
    const relogin = await this.uiLogin(login, true);
    if (relogin.status !== 'Pass') {
      return blocked('登录已过期，重新登录没有成功', 'session_expired');
    }
    if (writeCommitted) {
      return this._verifyCommittedUiWrite(caseObj, this.saved?.ui);
    }
    const retried = await this._replayWithLoginReuse(driver, caseObj, this.saved?.ui, {
      entry, scope, signedIn, login, isReloginRetry: true,
    });
    retried.relogin = true;
    return retried;
  }

  async _syncMixedFlowClient(driver, outcome) {
    if (!this.mixed || outcome.status !== 'Pass') return;
    this.flowState = await driver.storageState();
    await this.client.close();
    this.client = api.newClient(this.config, this.flowState);
  }

  _resolveUiInitialState(caseObj, signedIn) {
    const baseState = signedIn || this.environment?.login_required ? this.saved?.ui : null;
    if (this.mixed && projects.dependsOn(caseObj).length) {
      return this._buildMixedUiState(baseState);
    }
    return baseState;
  }

  async _runUiCase(caseObj, authMode, accountMeta, scope) {
    if (this.cancelRequested()) return cancelled();
    const caseId = caseObj.id;
    const entry = this._effectiveEntry(caseObj, authMode);
    if (caseId === this.auth.ui_case || caseObj.as_login || caseObj.extensions?.as_login) return this.uiLogin(caseObj, this.forceLogin);
    const driver = await this.browser();
    if (this.cancelRequested()) return cancelled();
    if (!driver) return blocked(this.driverError, 'environment');
    if (authMode === 'none') return this.replay(caseObj, null, { entry });
    const login = this.cases[this.auth.ui_case ?? ''];
    const signedIn = Boolean(login) && needs(caseId, login.id, this.cases);
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      return this._runOverrideUiCase(driver, caseObj, accountMeta, scope, entry, signedIn, login);
    }
    const useState = this._resolveUiInitialState(caseObj, signedIn);
    let outcome = await this._replayWithLoginReuse(driver, caseObj, useState, { entry, scope, signedIn, login });
    await this._syncMixedFlowClient(driver, outcome);
    if (outcome.category === 'session_expired' && signedIn && !this._reloggedCases.has(caseId) && !this.cancelRequested()) {
      this._reloggedCases.add(caseId);
      outcome = await this._recoverExpiredUiCase(driver, caseObj, login, {
        entry, scope, signedIn, writeCommitted: Boolean(outcome.write_committed),
      });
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

  _loginProbeUrl(caseOrAutomation, targetStartUrl = '') {
    const isCase = Boolean(caseOrAutomation?.extensions?.automation);
    const automation = isCase ? caseOrAutomation.extensions.automation : (caseOrAutomation ?? {});
    const landingPath = isCase ? caseOrAutomation.extensions?.login_landing_path : null;
    const urlAssertion = (automation.assertions ?? []).find(
      (step) => ['url_contains', 'url_equals', 'url'].includes(step?.assertion) && typeof step.expected === 'string' && step.expected.trim(),
    );
    let assertedUrl = '';
    const exp = String(urlAssertion?.expected || '').trim();
    if (exp) {
      if (exp.startsWith('/')) {
        assertedUrl = exp;
      } else if (/^https?:\/\//i.test(exp) && projects.siteOf(exp) === projects.siteOf(this.config.base_url)) {
        assertedUrl = exp;
      } else if (this.config.base_url) {
        const baseSite = projects.siteOf(this.config.base_url);
        if (baseSite && exp.toLowerCase().startsWith(baseSite)) {
          const recActual = String(urlAssertion?.recording_result?.actual || '');
          const scheme = recActual.startsWith('https://') ? 'https://' : `${new URL(this.config.base_url).protocol}//`;
          assertedUrl = `${scheme}${exp}`;
        }
      }
    }
    return (
      (typeof landingPath === 'string' && landingPath && landingPath !== automation.start_url ? landingPath : '')
      || (typeof automation.landed_url === 'string' && automation.landed_url && automation.landed_url !== automation.start_url ? automation.landed_url : '')
      || (assertedUrl && assertedUrl !== automation.start_url ? assertedUrl : '')
      || (typeof targetStartUrl === 'string' && targetStartUrl && targetStartUrl !== automation.start_url ? targetStartUrl : '')
      || automation.start_url
    );
  }

  async stillSignedIn(login, targetStartUrl = '') {
    const automation = login.extensions.automation;
    const probeUrl = this._loginProbeUrl(login, targetStartUrl);
    const res = await this.attempt(login, 'login_probe', async () => {
      await this._resetDriver(this.driver, this.saved?.ui, automation);
      await this.driver.goto(this.absolute(probeUrl));
      const rows = [];
      const probeTimeout = Math.min(Number(this.config?.timeout_seconds ?? 10) || 10, 10);
      for (const step of automation.assertions ?? []) {
        rows.push(await ui.check(this.driver, step, probeTimeout));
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

function computeUiFallbackActionCounts(caseObj, outcome) {
  const rawActions = caseObj.extensions?.automation?.actions ?? [];
  const idxSet = new Set();
  for (let i = 0; i < rawActions.length; i += 1) {
    if (!Object.hasOwn(rawActions[i] ?? {}, 'assertion')) idxSet.add(i);
  }
  const steps = Array.isArray(outcome.steps) ? outcome.steps : [];
  if (idxSet.size > 0) {
    const doneCount = steps.filter((r) => idxSet.has(r?.action_index) && r.status === 'done').length;
    return { actionsTotal: idxSet.size, actionsVerified: doneCount };
  }
  const navDone = steps.some((r) => !r?.entry && !r?.healing && r?.status === 'done') ? 1 : 0;
  return { actionsTotal: 1, actionsVerified: navDone };
}

function computeActionCounts(caseObj, outcome) {
  if (caseObj.kind === 'api') {
    const verified = outcome.request && typeof outcome.response?.status === 'number' ? 1 : 0;
    return { actionsTotal: 1, actionsVerified: verified };
  }
  if (Number.isInteger(outcome.actions_total) && outcome.actions_total > 0) {
    const rawVerified = Number.isInteger(outcome.actions_verified) ? outcome.actions_verified : 0;
    return {
      actionsTotal: outcome.actions_total,
      actionsVerified: Math.min(outcome.actions_total, Math.max(0, rawVerified)),
    };
  }
  return computeUiFallbackActionCounts(caseObj, outcome);
}

function computeAssertionCounts(caseObj, outcome) {
  const inlineDeclared = countUiInlineExpects(caseObj);
  const expectedTotal = expectedAssertionCount(caseObj) + inlineDeclared;
  const assertionRows = Array.isArray(outcome.assertions) ? outcome.assertions : [];
  const explicitRows = assertionRows.filter((r) => !r?._from_action_expect);
  const explicitPassed = explicitRows.filter((r) => r?.passed === true).length;
  const inlinePassed = Array.isArray(outcome.action_evidence)
    ? outcome.action_evidence.filter((e) => e?.expect_kind && e?.verified === true).length
    : 0;
  const reportedTotal = Number.isInteger(outcome.assertions_total) ? outcome.assertions_total : 0;
  const assertionsTotal = Math.max(expectedTotal, explicitRows.length + inlineDeclared, reportedTotal);
  const assertionsPassed = Math.min(assertionsTotal, explicitPassed + inlinePassed);
  return { assertionsTotal, assertionsPassed };
}

function resolveColdReplayStatus(outcome) {
  if (outcome.reused || outcome.cold_replay === false) return 'reused';
  if (outcome.status === 'Pass' && outcome.target_started) return 'passed';
  if (outcome.status === 'Fail') return 'failed';
  if (outcome.status === 'Cancelled') return 'cancelled';
  return 'blocked';
}

function resolveCanonicalExecution(outcome, ver, assertionsTotal, assertionsPassed) {
  if (outcome.status === 'Blocked' || outcome.status === 'Cancelled' || ver.execution_status !== 'completed') {
    return 'blocked';
  }
  if (outcome.status === 'Fail' || ver.business_status === 'Fail') return 'failed';
  const assertionsComplete = assertionsTotal > 0 && assertionsPassed === assertionsTotal;
  if (outcome.status === 'Pass' && ver.business_status === 'Pass' && assertionsComplete) return 'passed';
  return 'unverified';
}

function resolveDetailStabilityGrade(projectId, caseObj, outcome, ver, run = null) {
  const stored = candidatePublication.getCaseStability(projectId, caseObj.id);
  if (outcome.status === 'Blocked' || outcome.status === 'Cancelled') return 'Blocked';
  if (run?.batch_id) {
    const batchRows = database.rows(
      `SELECT r.status FROM results r JOIN runs u ON u.id = r.run_id
       WHERE r.project_id = ? AND r.case_id = ? AND r.prerequisite = 0 AND u.batch_id = ?
       ORDER BY r.id DESC LIMIT 19`,
      [projectId, caseObj.id, run.batch_id],
    );
    const batchStatuses = [...batchRows.map((r) => r.status), outcome.status];
    if (batchStatuses.includes('Pass') && batchStatuses.includes('Fail')) return 'Flaky';
  }
  if (outcome.status === 'Fail') return 'Broken';
  if (stored?.grade === 'Flaky') return 'Flaky';
  if (stored?.grade === 'Stable') return 'Stable';
  return ver.business_verified ? 'Verified' : 'Recorded';
}

function resolveDesignVersion(caseObj, manifest) {
  return caseObj.design_version
    ?? caseObj.extensions?.design_version
    ?? caseObj.extensions?.design_binding?.design_version
    ?? caseObj.extensions?.test_case_document?.source?.design_version
    ?? manifest.design_version
    ?? caseObj.revision
    ?? 1;
}

function isCompleteColdReplayEvidence({ outcome, ver, coldReplay, attemptsPresent, actionsTotal, actionsVerified, assertionsTotal, assertionsPassed }) {
  const actionsOk = actionsTotal > 0 && actionsVerified === actionsTotal;
  const assertionsOk = assertionsTotal > 0 && assertionsPassed === assertionsTotal;
  return Boolean(
    outcome.status === 'Pass'
    && ver.verification === 'verified'
    && coldReplay
    && attemptsPresent
    && actionsOk
    && assertionsOk,
  );
}

function attachStructuredEvidence(detail, { run, manifest, caseObj, outcome, ver, workerStartedAt }) {
  const { actionsTotal, actionsVerified } = computeActionCounts(caseObj, outcome);
  const { assertionsTotal, assertionsPassed } = computeAssertionCounts(caseObj, outcome);
  const coldReplayStatus = resolveColdReplayStatus(outcome);
  const coldReplay = Boolean(
    outcome.target_started && !outcome.reused && outcome.cold_replay !== false && outcome.status === 'Pass',
  );
  const attemptsPresent = Array.isArray(detail.attempts) && detail.attempts.length > 0;

  detail.case_id = caseObj.id;
  detail.design_version = resolveDesignVersion(caseObj, manifest);
  detail.execution = resolveCanonicalExecution(outcome, ver, assertionsTotal, assertionsPassed);
  detail.actions_total = actionsTotal;
  detail.actions_verified = actionsVerified;
  detail.assertions_total = assertionsTotal;
  detail.assertions_passed = assertionsPassed;
  detail.cold_replay = coldReplay;
  detail.cold_replay_status = coldReplayStatus;
  detail.evidence_complete = isCompleteColdReplayEvidence({
    outcome, ver, coldReplay, attemptsPresent, actionsTotal, actionsVerified, assertionsTotal, assertionsPassed,
  });
  detail.stability_grade = resolveDetailStabilityGrade(run.project_id, caseObj, outcome, ver, run);
  detail.repetition_index = Number.isInteger(manifest.repetition_index) ? manifest.repetition_index : 1;
  detail.worker_started_at = typeof workerStartedAt === 'number' ? workerStartedAt : nextWorkerStartedAt();

  const regItem = manifest.regression_schedule?.by_case_id?.[caseObj.id];
  if (regItem) {
    detail.regression_layer = regItem.layer;
    detail.execution_strategy = regItem.execution_strategy;
  }
}

function attachEnvironmentAndAccount(detail, manifest, caseContext) {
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
}

export function record(run, caseObj, outcome, prerequisite, startedAt, {
  caseContext = null, workerStartedAt = null, manifest: cachedManifest = null,
} = {}) {
  const manifest = cachedManifest ?? executionInputs.load(run);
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
  attachEnvironmentAndAccount(detail, manifest, caseContext);
  const ver = verification(caseObj, outcome);
  if (!Object.hasOwn(detail, 'verification')) detail.verification = ver.verification;
  for (const [key, value] of Object.entries(ver)) {
    if (!Object.hasOwn(detail, key)) detail[key] = value;
  }
  detail.case_scope_hash = manifest.scope_hashes[caseObj.id];
  attachStructuredEvidence(detail, { run, manifest, caseObj, outcome, ver, workerStartedAt });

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
    if (child.exitCode !== null || child.signalCode !== null || !processAlive(pid)) {
      children.delete(pid);
    }
  }
  return children.size > 0;
}

export function processAlive(pid) {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen >= 0) {
        const state = stat.slice(closeParen + 2, closeParen + 3);
        if (state === 'Z' || state === 'X') return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function isValidInterruptedReceipt(receipt, name, run, manifest, identity) {
  return Boolean(receipt)
    && receipt.target_started === true
    && receipt.run_id === run.id
    && parsePath(name).name === receipt.id
    && receipt.input_hash === run.input_hash
    && receipt.case_content_hash === manifest.case_hashes[identity]
    && receipt.case_scope_hash === manifest.scope_hashes[identity]
    && typeof receipt.started_at === 'string';
}

function insertInterruptedCaseResult(conn, run, caseObj, identity, receipt) {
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
}

function readReceiptJsonSafe(file) {
  try {
    return readJsonStrict(file);
  } catch {
    return null;
  }
}

function recoverInterruptedTargets(conn, run, cachedManifest = null) {
  if (run.family !== 'replay' || !run.input_manifest) return;
  let manifest = cachedManifest;
  if (!manifest) {
    try {
      manifest = executionInputs.load(run);
    } catch {
      return;
    }
  }
  const existingIds = new Set(conn.prepare('SELECT case_id FROM results WHERE run_id=?').all(run.id).map((r) => r.case_id));
  const missing = new Set(manifest.selected.filter((id) => !existingIds.has(id)));
  const attemptsDir = join(evidenceDir(run.id), 'attempts');
  if (!existsSync(attemptsDir) || !missing.size) return;
  for (const name of readdirSync(attemptsDir).sort()) {
    if (!missing.size) break;
    if (!name.endsWith('.json')) continue;
    const receipt = readReceiptJsonSafe(join(attemptsDir, name));
    const identity = receipt?.case_id;
    if (typeof identity === 'string' && missing.has(identity) && isValidInterruptedReceipt(receipt, name, run, manifest, identity)) {
      insertInterruptedCaseResult(conn, run, manifest.cases[identity], identity, receipt);
      missing.delete(identity);
    }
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

function collectPlanSyncFolders(run) {
  const folders = new Set([resolve(run.plan_path ? planFolder(run.plan_path) : paths.caseSkill())]);
  if (run.family === 'replay') {
    try {
      const bindFn = candidatePublication.designBindings ?? candidatePublication.design_bindings;
      for (const [, , folder] of bindFn(run)) folders.add(resolve(String(folder)));
    } catch {
      // Ignore unmapped bindings.
    }
  }
  return folders;
}

async function completeCandidateForSync(run) {
  try {
    const fn = candidatePublication.completeRun ?? candidatePublication.complete_run;
    const publication = await fn(run);
    if (publication !== null && publication !== undefined) run.publication = publication;
  } catch (error) {
    const noteFn = candidatePublication.noteCompletionFailure ?? candidatePublication.note_completion_failure;
    noteFn(run.id);
    run.publication_error = error.message;
    runtimeLog.warn('report', 'sync_plan.failed', { exc: error, run_id: run.id, project_id: run.project_id });
  }
}

function promoteListLocator(rawList, selectedIndex, promotedLocator) {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  if (JSON.stringify(rawList).includes('{{')) return null;
  if (promotedLocator && typeof promotedLocator === 'object' && ir.LOCATOR_KINDS.includes(promotedLocator.by)) {
    const sig = JSON.stringify(promotedLocator);
    if (JSON.stringify(rawList[0]) === sig) return null;
    const dedupRest = rawList.filter((item) => JSON.stringify(item) !== sig);
    return [structuredClone(promotedLocator), ...dedupRest];
  }
  if (Number.isInteger(selectedIndex) && selectedIndex > 0 && selectedIndex < rawList.length) {
    const winner = rawList[selectedIndex];
    const rest = rawList.filter((_, idx) => idx !== selectedIndex);
    return [winner, ...rest];
  }
  return null;
}

function applyLocatorHealsToCase(caseObj, heals) {
  const automation = caseObj?.extensions?.automation;
  if (!automation || typeof automation !== 'object') return null;
  const nextAuto = structuredClone(automation);
  let mutated = false;
  for (const heal of heals) {
    if (heal?.kind !== 'locator_healed' || heal.setup_case_id) continue;
    const idx = heal.step_index;
    if (!Number.isInteger(idx) || idx < 0) continue;
    if (heal.scope === 'action' && Array.isArray(nextAuto.actions) && nextAuto.actions[idx]) {
      const step = nextAuto.actions[idx];
      const updated = promoteListLocator(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    } else if (heal.scope === 'destination' && Array.isArray(nextAuto.actions) && nextAuto.actions[idx]) {
      const step = nextAuto.actions[idx];
      const updated = promoteListLocator(step.destination, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.destination = updated;
        mutated = true;
      }
    } else if (heal.scope === 'assertion' && Array.isArray(nextAuto.assertions) && nextAuto.assertions[idx]) {
      const step = nextAuto.assertions[idx];
      const updated = promoteListLocator(step.locators, heal.selected_index, heal.promoted_locator);
      if (updated) {
        step.locators = updated;
        mutated = true;
      }
    }
  }
  if (!mutated) return null;
  ir.validate(nextAuto);
  return {
    ...caseObj,
    extensions: {
      ...caseObj.extensions,
      automation: nextAuto,
    },
  };
}

export function shouldPromoteHealedLocator(run, row = null) {
  if (!run?.id || !run?.project_id) return false;
  // Never mutate active prerequisite cases in-place on disk during candidate verification
  // or login-only runs; doing so breaks prerequisite content_hash checks in candidate publication.
  if (run.trigger === 'candidate' || run.trigger === 'login') return false;
  if (run.publication && run.publication.complete === false) return false;
  if (row && (row.prerequisite === 1 || row.prerequisite === true)) return false;
  return true;
}

function promoteHealedLocatorsForRun(run) {
  if (!shouldPromoteHealedLocator(run)) return;
  try {
    const passedRows = database.rows(
      "SELECT case_id, prerequisite, detail FROM results WHERE run_id = ? AND status = 'Pass'",
      [run.id],
    );
    for (const row of passedRows) {
      if (!shouldPromoteHealedLocator(run, row)) continue;
      let detail = null;
      try {
        detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
      } catch {
        detail = null;
      }
      const heals = Array.isArray(detail?.healing_actions)
        ? detail.healing_actions.filter((h) => h?.kind === 'locator_healed' && !h.setup_case_id)
        : [];
      if (!heals.length) continue;
      const saved = projects.cases(run.project_id, { activeOnly: true }).find((c) => c.id === row.case_id);
      if (saved?.kind !== 'ui') continue;
      const rawItem = projects.cases(run.project_id, { activeOnly: false }).find((c) => c.id === row.case_id) ?? saved;
      const oldHash = sha256(Buffer.from(stableJson(rawItem), 'utf8'));
      const updated = applyLocatorHealsToCase(rawItem, heals);
      if (!updated) continue;
      projects.saveCases(run.project_id, [updated], { expectedHashes: { [saved.id]: oldHash } });
    }
  } catch (error) {
    runtimeLog.warn('runner', 'locator_heal_promote.failed', { exc: error, run_id: run.id, project_id: run.project_id });
  }
}

export async function syncPlan(run, { planMod = null, deferPlanSync = false } = {}) {
  if (run.family === 'load') return;
  await completeCandidateForSync(run);
  promoteHealedLocatorsForRun(run);
  if (deferPlanSync || (run.trigger === 'candidate' && run.publication?.complete === false)) return;
  const plan = planMod ?? await import('./plan.mjs').catch(() => null);
  if (!plan || typeof plan.sync !== 'function') return;
  for (const folder of collectPlanSyncFolders(run)) {
    if (!existsSync(folder)) continue;
    try {
      if (readdirSync(folder).some((f) => f.endsWith('.xlsx'))) {
        plan.sync({ quiet: true, folder, runId: run.id, run_id: run.id });
      }
    } catch (error) {
      runtimeLog.warn('report', 'sync_plan.failed', { exc: error, run_id: run.id, project_id: run.project_id });
    }
  }
}

function markOrphanRunRecovered(run) {
  return database.withConnection((conn) => {
    const res = conn.prepare(
      "UPDATE runs SET status = CASE WHEN cancel = 1 THEN 'Cancelled' ELSE 'Blocked' END, "
      + "current = '', finished_at = ?, claim_token = '', pid = NULL, "
      + "reason = CASE WHEN cancel = 1 THEN '' ELSE ? END "
      + "WHERE id = ? AND status = 'Running' AND pid IS ? AND claim_token = ? AND owner_identity = ?",
    ).run(
      database.now(),
      '运行进程已结束或不属于当前数据位置，未自动重放未确认的操作（若在独立命令中使用 --async 且未运行 autoskill dashboard，子进程会在命令结束时被系统清理；请改用同步 run 或保持 dashboard 运行）',
      run.id,
      run.pid,
      run.claim_token,
      run.owner_identity,
    );
    if (res.changes) recoverInterruptedTargets(conn, run);
    return res.changes;
  });
}

async function finalizeRecoveredRun(runId, forRunFn, planMod) {
  const current = database.one('SELECT * FROM runs WHERE id = ?', [runId]);
  if (!current || current.delete_requested) return;
  await syncPlan(current, { planMod });
  if (typeof forRunFn === 'function') forRunFn(runId);
  archiveFailures(runId);
}

export async function recoverRuns({ taskReportsMod = null, planMod = null } = {}) {
  reapChildren();
  const taskReports = taskReportsMod ?? await import('./task-reports.mjs').catch(() => null);
  const forRunFn = taskReports?.forRun ?? taskReports?.for_run;

  for (const run of database.rows("SELECT * FROM runs WHERE status = 'Running'")) {
    if (processAlive(run.pid) && runtimeIdentity.owns(run.pid, run.owner_identity)) continue;
    if (!markOrphanRunRecovered(run)) continue;
    releaseBrowserProfileTempDir(run.id);
    runtimeLog.warn('runner', 'run.recovered', {
      run_id: run.id,
      project_id: run.project_id,
      meta: { dead_pid: run.pid },
    });
    await finalizeRecoveredRun(run.id, forRunFn, planMod);
  }
  const pendingFn = candidatePublication.pendingCompletions ?? candidatePublication.pending_completions;
  for (const completed of pendingFn()) {
    await syncPlan(completed, { planMod });
    if (typeof forRunFn === 'function') forRunFn(completed.id);
    archiveFailures(completed.id);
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

function logCaseOutcome(run, caseObj, outcome, prerequisite, workerStartedAt) {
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
    meta: {
      kind: caseObj.kind,
      prereq: Boolean(prerequisite),
      steps: (outcome.steps ?? []).length,
      worker_started_at: workerStartedAt,
    },
  });
}

async function finalizePendingPostconditions(run, plan, pending, outcomes, session, taskStateMod) {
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
    const [prerequisite, startedAt, workerStartedAt] = pending.get(caseId);
    record(run, caseObj, outcomes.get(caseId), prerequisite, startedAt, {
      caseContext: session.caseContexts.get(caseId) ?? null,
      workerStartedAt,
      manifest: session.frozenManifest ?? session.manifest,
    });
    logCaseOutcome(run, caseObj, outcomes.get(caseId), prerequisite, workerStartedAt);
  }
}

function recomputeRunCounts(chosen, outcomes, counts) {
  const statusMap = { Pass: 'passed', Fail: 'failed' };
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
}

function caseRunLabel(caseObj, prerequisite, isChosen) {
  if (prerequisite) return `前置：${caseObj.title}`;
  if (!isChosen) return `后置验证：${caseObj.title}`;
  return caseObj.title;
}

async function executeSinglePlannedCase({ run, caseId, prerequisite, isChosen, session, outcomes, pending, counts }) {
  const caseObj = session.cases[caseId];
  database.update('runs', run.id, { current: caseRunLabel(caseObj, prerequisite, isChosen) });
  const startedAt = database.now();
  const workerStartedAt = nextWorkerStartedAt();
  const broken = projects.dependsOn(caseObj).find((dep) => outcomes.get(dep)?.status !== 'Pass');
  const rawOutcome = broken
    ? blocked(`前置用例 ${broken}「${session.cases[broken].title}」未通过，本用例没有执行`, 'prerequisite_failed')
    : await session.runOne(caseObj);
  const outcome = await session.summarize(caseObj, rawOutcome);
  outcomes.set(caseId, outcome);
  if (caseObj.extensions?.postconditions?.length) {
    pending.set(caseId, [prerequisite, startedAt, workerStartedAt]);
  } else {
    record(run, caseObj, outcome, prerequisite, startedAt, {
      caseContext: session.caseContexts.get(caseId) ?? null,
      workerStartedAt,
      manifest: session.frozenManifest ?? session.manifest,
    });
    logCaseOutcome(run, caseObj, outcome, prerequisite, workerStartedAt);
  }
  if (isChosen) {
    const statusMap = { Pass: 'passed', Fail: 'failed' };
    counts.done += 1;
    counts[statusMap[outcome.status] ?? 'blocked'] += 1;
    database.update('runs', run.id, counts);
  }
}

function resolveFinalRunStatus(interrupted, counts) {
  if (interrupted) return 'Cancelled';
  if (counts.failed) return 'Fail';
  return counts.blocked ? 'Blocked' : 'Pass';
}

async function loadConcurrencyLimiter(limit) {
  for (const base of String(process.env.NODE_PATH || '').split(':').filter(Boolean)) {
    try {
      const mod = await import(new URL(`file://${base}/p-limit/index.js`).href);
      if (typeof mod?.default === 'function') return mod.default(limit);
    } catch {
      // Try next NODE_PATH entry.
    }
  }
  try {
    const mod = await import('p-limit');
    if (typeof mod?.default === 'function') return mod.default(limit);
  } catch {
    // Fallback to lightweight local semaphore when p-limit is not installed.
  }
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < limit && queue.length > 0) {
      const item = queue.shift();
      active += 1;
      Promise.resolve()
        .then(item.fn)
        .then(item.resolve, item.reject)
        .finally(() => {
          active -= 1;
          next();
        });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

function caseReplayConcurrency() {
  const raw = Number.parseInt(process.env.AUTOSKILL_CASE_CONCURRENCY ?? '3', 10);
  return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 12) : 3;
}

const PREFIX_SAFE_NAV_ACTIONS = new Set(['click', 'frame_enter', 'frame_exit', 'hover', 'wait_visible', 'wait_hidden']);

export function isParallelizableUiCase(caseObj, prerequisite, session, dependedOnIds = null) {
  if (prerequisite || !caseObj || caseObj.kind !== 'ui') return false;
  if (dependedOnIds?.has(caseObj.id)) return false;
  if (caseObj.as_login || caseObj.extensions?.as_login || caseObj.extensions?.postconditions?.length || caseObj.extensions?.extract) return false;
  if (session.mixed || session.run.engine !== 'playwright') return false;
  if (session.run.headed) return false;
  const loginId = session.auth?.ui_case || session.auth?.ui_login_case || null;
  if (loginId && caseObj.id === loginId) return false;
  const deps = projects.dependsOn(caseObj);
  const authOnlyDeps = deps.length === 0 || (Boolean(loginId) && deps.every((d) => d === loginId));
  if (!authOnlyDeps) return false;
  const needsAuth = !caseObj.extensions?.no_login && (
    (Boolean(loginId) && deps.includes(loginId))
    || Boolean(loginId)
    || Boolean(session.environment?.login_required)
  );
  if (needsAuth) {
    if (caseObj.risk !== 'read') return false;
    if (caseObj.extensions?.auth?.mode === 'override' || caseObj.extensions?.account_id) return false;
  }
  const auto = caseObj.extensions?.automation;
  if (!auto || (auto.actions ?? []).some((s) => s?.action === 'captcha')) return false;
  return true;
}

export function extractNavPrefix(caseObj, { authKey = 'anon', baseUrl = '' } = {}) {
  const auto = caseObj?.extensions?.automation;
  if (!auto || caseObj?.kind !== 'ui' || caseObj?.risk !== 'read' || auto.setup_cases?.length) {
    return { groupKey: '', prefixHash: '', prefixLength: 0, startUrl: '', authKey };
  }
  const actions = Array.isArray(auto.actions) ? auto.actions : [];
  const startUrl = String(auto.start_url || baseUrl || '').trim().replace(/\/+$/, '');
  const declaredLen = Number(caseObj?.extensions?.nav_prefix?.prefix_length || 0);
  let prefixLength = 0;
  if (Number.isInteger(declaredLen) && declaredLen > 0 && declaredLen <= actions.length) {
    const slice = actions.slice(0, declaredLen);
    if (slice.every((s) => s && !Object.hasOwn(s, 'assertion') && PREFIX_SAFE_NAV_ACTIONS.has(s.action))) {
      prefixLength = declaredLen;
    }
  }
  if (prefixLength === 0) {
    let idx = 0;
    while (idx < actions.length) {
      const step = actions[idx];
      if (!step || Object.hasOwn(step, 'assertion') || !PREFIX_SAFE_NAV_ACTIONS.has(step.action)) break;
      idx += 1;
    }
    const hasAssertions = Array.isArray(auto.assertions) && auto.assertions.length > 0;
    if (idx > 0 && (idx < actions.length || hasAssertions)) {
      prefixLength = idx;
    }
  }
  if (prefixLength <= 0) {
    return { groupKey: '', prefixHash: '', prefixLength: 0, startUrl, authKey };
  }
  const prefixSteps = actions.slice(0, prefixLength).map((s) => ({
    action: s.action,
    locators: s.locators ?? null,
    context: s.context ?? null,
    frame_url: s.frame_url ?? null,
    to: s.to ?? null,
  }));
  const prefixHash = sha256(Buffer.from(stableJson({ authKey, startUrl, prefixSteps }), 'utf8')).slice(0, 16);
  const groupKey = `${authKey}|${startUrl}|${prefixHash}`;
  return { groupKey, prefixHash, prefixLength, startUrl, authKey };
}

export function groupParallelCasesByPrefix(parallelEntries, session) {
  const loginId = session?.auth?.ui_case || session?.auth?.ui_login_case || null;
  const baseUrl = session?.config?.base_url || '';
  const groups = [];
  const byKey = new Map();
  for (const entry of parallelEntries) {
    const [caseId] = entry;
    const caseObj = session?.cases?.[caseId];
    const needsAuth = Boolean(caseObj && !caseObj.extensions?.no_login && (loginId || session?.environment?.login_required));
    const authKey = needsAuth ? `auth:${loginId || 'env'}` : 'anon';
    const info = extractNavPrefix(caseObj, { authKey, baseUrl });
    if (info.groupKey && info.prefixLength > 0) {
      if (!byKey.has(info.groupKey)) {
        const grp = { groupKey: info.groupKey, prefixLength: info.prefixLength, entries: [] };
        byKey.set(info.groupKey, grp);
        groups.push(grp);
      }
      byKey.get(info.groupKey).entries.push(entry);
    } else {
      groups.push({ groupKey: '', prefixLength: 0, entries: [entry] });
    }
  }
  return groups;
}

function parallelAuthStateForCase(session, caseObj) {
  const loginId = session.auth?.ui_case || session.auth?.ui_login_case || null;
  const login = loginId ? session.cases?.[loginId] : null;
  const signedIn = Boolean(login) && needs(caseObj.id, login.id, session.cases);
  const needsAuth = !caseObj.extensions?.no_login && (signedIn || Boolean(session.environment?.login_required));
  const state = needsAuth ? (session.saved?.ui ?? null) : null;
  let postEnterActions = null;
  if (signedIn && login) {
    const firstFlow = caseObj.extensions?.automation;
    const firstStartUrl = firstFlow?.start_url ? session.absolute(ir.expand(firstFlow.start_url)) : (session.config.base_url || '');
    const tail = postLoginTailActions(login);
    const loginLanding = session.absolute(session._loginProbeUrl(login.extensions.automation, firstStartUrl));
    if (tail.length && sameUrl(firstStartUrl, loginLanding) && !flowStartsWithAction(firstFlow, tail)) {
      postEnterActions = tail;
    }
  }
  return { state, signedIn, login, postEnterActions };
}

async function runIsolatedParallelUiCase(session, caseObj, {
  worker: existingWorker = null,
  keepPage = false,
  skipPrefixCount = 0,
} = {}) {
  const ownsWorker = !existingWorker;
  let worker = existingWorker;
  if (!worker) {
    const driver = await session.browser();
    if (!driver || typeof driver.createContextWorker !== 'function') return session.runOne(caseObj);
    worker = driver.createContextWorker();
    if (!worker) return session.runOne(caseObj);
  }
  const automation = caseObj.extensions?.automation ?? {};
  const { state, postEnterActions } = parallelAuthStateForCase(session, caseObj);
  try {
    if (!keepPage) {
      await session._resetDriver(worker, state, automation);
    }
    const outcome = await session.attempt(caseObj, 'case', (attemptId) => ui.runCase(
      worker,
      caseObj,
      session.config,
      evidenceDir(session.run.id),
      session.shot(attemptId),
      {
        keepPage,
        skipPrefixCount: keepPage ? skipPrefixCount : 0,
        ...(!keepPage && postEnterActions?.length ? { postEnterActions } : {}),
        projectId: session.run?.project_id || null,
      },
    ));
    if (keepPage && outcome.status !== 'Pass') {
      // Safety net: if a prefix-reused sibling fails, reset cleanly and retry once from cold start.
      await session._resetDriver(worker, state, automation);
      return await session.attempt(caseObj, 'case', (attemptId) => ui.runCase(
        worker,
        caseObj,
        session.config,
        evidenceDir(session.run.id),
        session.shot(attemptId),
        {
          keepPage: false,
          skipPrefixCount: 0,
          ...(postEnterActions?.length ? { postEnterActions } : {}),
          projectId: session.run?.project_id || null,
        },
      ));
    }
    return outcome;
  } catch (error) {
    const [, detail] = ui.classify(error, worker);
    return blocked(`并发上下文执行失败：${detail}`, 'environment');
  } finally {
    if (ownsWorker) await worker.close().catch(() => { /* ignore */ });
  }
}

async function executeParallelGroup({ run, group, chosenSet, session, outcomes, counts, shouldStop }) {
  const entries = group.entries;
  if (!entries.length) return;
  const driver = await session.browser();
  const canUseWorker = Boolean(driver && typeof driver.createContextWorker === 'function');
  const worker = canUseWorker ? driver.createContextWorker() : null;
  let liveUrlAfterPrev = '';
  let prevPassed = false;
  try {
    for (let idx = 0; idx < entries.length; idx += 1) {
      if (shouldStop()) break;
      const [caseId] = entries[idx];
      const caseObj = session.cases[caseId];
      const isChosen = chosenSet.has(caseId);
      const startedAt = database.now();
      const workerStartedAt = nextWorkerStartedAt();
      const broken = projects.dependsOn(caseObj).find((dep) => outcomes.get(dep)?.status !== 'Pass');
      let rawOutcome;
      if (broken) {
        rawOutcome = blocked(`前置用例 ${broken}「${session.cases[broken]?.title || broken}」未通过，本用例没有执行`, 'prerequisite_failed');
        prevPassed = false;
        liveUrlAfterPrev = '';
      } else {
        let canReusePrefix = false;
        if (worker && idx > 0 && prevPassed && group.prefixLength > 0 && caseObj.risk === 'read') {
          const curUrl = await Promise.resolve().then(() => worker.url?.()).catch(() => '');
          if (curUrl && liveUrlAfterPrev && sameUrl(curUrl, liveUrlAfterPrev)) {
            canReusePrefix = true;
          }
        }
        rawOutcome = worker
          ? await runIsolatedParallelUiCase(session, caseObj, {
              worker,
              keepPage: canReusePrefix,
              skipPrefixCount: canReusePrefix ? group.prefixLength : 0,
            })
          : await session.runOne(caseObj);
        prevPassed = rawOutcome.status === 'Pass';
        liveUrlAfterPrev = prevPassed && worker
          ? await Promise.resolve().then(() => worker.url?.()).catch(() => '')
          : '';
      }
      const outcome = await session.summarize(caseObj, rawOutcome);
      outcomes.set(caseId, outcome);
      record(run, caseObj, outcome, false, startedAt, {
        caseContext: session.caseContexts.get(caseId) ?? null,
        workerStartedAt,
        manifest: session.frozenManifest ?? session.manifest,
      });
      logCaseOutcome(run, caseObj, outcome, false, workerStartedAt);
      if (isChosen) {
        const statusMap = { Pass: 'passed', Fail: 'failed' };
        counts.done += 1;
        counts[statusMap[outcome.status] ?? 'blocked'] += 1;
        database.update('runs', run.id, counts);
      }
    }
  } finally {
    if (worker) await worker.close().catch(() => { /* ignore */ });
  }
}

async function runCases(run, chosen, session, counts, { taskStateMod = null } = {}) {
  const outcomes = new Map();
  const pending = new Map();
  const chosenSet = new Set(chosen);
  let interrupted = false;
  const plan = buildExecutionPlanForSession(chosen, session);

  const dependedOnIds = new Set(
    plan.flatMap(([cid]) => projects.dependsOn(session.cases[cid] ?? {})),
  );
  const sequentialPlan = [];
  const parallelPlan = [];
  for (const entry of plan) {
    const [caseId, prerequisite] = entry;
    if (isParallelizableUiCase(session.cases[caseId], prerequisite, session, dependedOnIds)) {
      parallelPlan.push(entry);
    } else {
      sequentialPlan.push(entry);
    }
  }

  for (const [caseId, prerequisite] of sequentialPlan) {
    const live = database.one('SELECT cancel FROM runs WHERE id = ?', [run.id]);
    if (!live || live.cancel) {
      interrupted = true;
      break;
    }
    await executeSinglePlannedCase({
      run, caseId, prerequisite, isChosen: chosenSet.has(caseId), session, outcomes, pending, counts,
    });
  }

  if (!interrupted && parallelPlan.length > 0) {
    const concurrency = caseReplayConcurrency();
    // Standalone single-case runs ALWAYS execute full cold start via executeSinglePlannedCase.
    if (parallelPlan.length === 1) {
      const [caseId, prerequisite] = parallelPlan[0];
      await executeSinglePlannedCase({
        run, caseId, prerequisite, isChosen: chosenSet.has(caseId), session, outcomes, pending, counts,
      });
    } else {
      await session.browser();
      const groups = groupParallelCasesByPrefix(parallelPlan, session);
      const limit = await loadConcurrencyLimiter(Math.max(1, concurrency));
      const checkStop = () => {
        const live = database.one('SELECT cancel FROM runs WHERE id = ?', [run.id]);
        if (!live || live.cancel) {
          interrupted = true;
          return true;
        }
        return false;
      };
      await Promise.all(groups.map((group) => limit(async () => {
        if (checkStop()) return;
        await executeParallelGroup({
          run, group, chosenSet, session, outcomes, counts, shouldStop: checkStop,
        });
      })));
    }
  }

  await finalizePendingPostconditions(run, plan, pending, outcomes, session, taskStateMod);
  recomputeRunCounts(chosen, outcomes, counts);
  database.update('runs', run.id, counts);
  return resolveFinalRunStatus(interrupted, counts);
}

function classifyRunnerException(error, runId, projectId, started) {
  if (error?.name === 'Error' && !error.stack?.includes('TypeError')) {
    return error.message;
  }
  runtimeLog.error('runner', 'run.exception', {
    exc: error,
    run_id: runId,
    project_id: projectId,
    ms: runtimeLog.elapsedMs(started),
  });
  return `运行器出错：${error?.name || 'Error'}`;
}

async function executeClaimed(run, { taskStateMod = null } = {}) {
  const started = performance.now();
  const runId = run.id;
  const chosen = typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : run.case_ids;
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
        run_id: runId, project_id: run.project_id, status: 'Cancelled',
        ms: runtimeLog.elapsedMs(started), meta: counts,
      });
      return database.one('SELECT * FROM runs WHERE id = ?', [runId]);
    }
    if (!run.input_hash) {
      const [frozen] = executionInputs.freeze(run.project_id, chosen, run.engine);
      database.update('runs', runId, { ...frozen, input_manifest: dataRefs.store(frozen.input_manifest) });
      Object.assign(run, frozen);
    }
    session = new Session(run, Boolean(run.force_login));
    activeSessions.set(runId, session);
    session.startCancelWatch();
    final = await secrets.withValues(session.manifest.credentials, () => runCases(run, chosen, session, counts, { taskStateMod }));
  } catch (error) {
    final = 'Blocked';
    reason = classifyRunnerException(error, runId, run.project_id, started);
  } finally {
    activeSessions.delete(runId);
    if (session) await session.close().catch(() => { /* ignore */ });
    else releaseBrowserProfileTempDir(runId);
  }

  if (!database.one('SELECT id FROM runs WHERE id = ?', [runId])) {
    runtimeLog.warn('runner', 'run.finish', {
      run_id: runId, project_id: run.project_id, task_id: run.task_id, status: 'Deleted',
      ms: runtimeLog.elapsedMs(started), err: '运行已删除',
      meta: { total_ms: runtimeLog.sinceIsoMs(run.created_at), ...counts },
    });
    return { id: runId, project_id: run.project_id, status: 'Deleted', deleted: true, trigger: run.trigger };
  }
  if (reason) {
    database.withConnection((conn) => {
      recoverInterruptedTargets(conn, run, session?.frozenManifest ?? null);
      const row = conn.prepare('SELECT done, failed FROM runs WHERE id=?').get(runId);
      if (row) {
        counts.done = row.done;
        counts.failed = row.failed;
      }
    });
  }
  database.finishRun(runId, process.pid, counts, final, reason);
  try {
    candidatePublication.promoteRetestedCandidates(run);
  } catch {
    // Non-fatal candidate promotion; run results remain intact.
  }
  runtimeLog.emit(final === 'Pass' ? 'info' : 'warn', 'runner', 'run.finish', {
    run_id: runId, project_id: run.project_id, task_id: run.task_id, status: final,
    ms: runtimeLog.elapsedMs(started), err: reason,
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

function buildExecutionReport(result, runId, forRunFn) {
  if (result.deleted) {
    return { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false };
  }
  if (result.trigger === 'login' || result.trigger === 'candidate' || result.trigger === 'stability_observation') {
    return { status: 'skipped', reason: '内部验证运行不单独生成运行报告', retryable: false };
  }
  return typeof forRunFn === 'function'
    ? forRunFn(runId)
    : { status: 'skipped', reason: '报告模块未加载', retryable: false };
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
  const envMaxAttempts = Number(process.env.AUTOSKILL_MAX_EXECUTE_ATTEMPTS);
  const maxAttempts = Number.isFinite(envMaxAttempts) && envMaxAttempts > 0
    ? Math.floor(envMaxAttempts)
    : 3000;
  let result = null;
  for (let attemptCount = 0; attemptCount < maxAttempts; attemptCount += 1) {
    result = await withRunExecutionGuard(runId, () => executeGuarded(runId, forceLogin, claimToken, {
      loadTestingMod, planMod, taskStateMod,
    }));
    if (result !== null) break;
    await recoverRuns({ taskReportsMod, planMod });
    await sleepMs(60);
  }
  if (result === null) {
    throw new Error(`运行 ${runId} 等待执行超时：超过最大重试次数 (${maxAttempts})`);
  }
  result = { ...result, test_report: buildExecutionReport(result, runId, forRunFn) };
  if (!result.deleted) {
    archiveFailures(runId);
    if (!database.one('SELECT id FROM runs WHERE id = ?', [runId])) {
      result.test_report = { status: 'skipped', reason: '运行已删除，报告已随记录清理', retryable: false };
    }
  }
  return publicRun(result, { taskStateMod });
}

export async function spawn(runId, forceLogin = false, { taskReportsMod = null, planMod = null } = {}) {
  const token = hexId();
  if (forceLogin) {
    database.execute("UPDATE runs SET force_login = 1 WHERE id = ? AND status = 'Queued'", [runId]);
  }
  if (!database.claimRun(runId, process.pid, parallelLimit(), token)) {
    return null;
  }
  let child;
  try {
    const baseOpts = {
      cwd: paths.APP,
      env: paths.childEnv(),
      stdio: 'ignore',
      windowsHide: true,
    };
    try {
      child = spawnChild(process.execPath, [THIS_FILE, runId, '--claim-token', token], { ...baseOpts, detached: true });
    } catch (err) {
      if (process.platform === 'win32' && (err?.code === 'EACCES' || err?.code === 'EPERM')) {
        child = spawnChild(process.execPath, [THIS_FILE, runId, '--claim-token', token], { ...baseOpts, detached: false });
      } else {
        throw err;
      }
    }
    child.unref();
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

export const reap_children = reapChildren;
