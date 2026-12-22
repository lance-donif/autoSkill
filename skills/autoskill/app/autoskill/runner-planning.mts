// Runner planning, screenshot registration, verification, postconditions, and auth/URL monitors.

import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isValidPostconditionList, visitDependencyClosure } from './case-graph.mts';
import * as coreStore from './core/store.mts';
import { sha256File } from './files.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import { caseOutcome } from './case-outcome.mts';
import {
  asErrorLike,
  asRecord,
  type JsonRecord,
  type RunnerActionStep,
  type RunnerAssertionRow,
  type RunnerAttemptEntry,
  type RunnerAutomation,
  type RunnerCase,
  type RunnerNetworkResponseLike,
  type RunnerOutcome,
  type RunnerPageLike,
  type RunnerPlanEntry,
  type RunnerPostconditionRow,
  type RunnerSessionLike,
  type RunnerTaskStateMod,
  type RunnerVerificationResult,
} from './runner-types.mts';

export const DETAIL_KEYS: readonly string[] = [
  'target_started', 'execution_only_pass', 'steps', 'assertions', 'action_evidence', 'request', 'response', 'screenshots',
  'screenshot_warnings', 'fallbacks', 'reused', 'relogin', 'write_deduplicated', 'extracted', 'attempts', 'verification',
  'business_status', 'business_verified', 'performance_status', 'performance_assertions',
  'execution_status', 'execution_blocker', 'last_attempt_status', 'load_user', 'load_iteration',
  'postcondition_source', 'postcondition_results', 'setup_cases', 'healing_actions', 'environment', 'account',
  'quarantined', 'quarantine_reason',
];

const COMMON_LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|account\/login|auth\/login)(?:\.html?|\.php|\.aspx?)?$/i;

export function apiAssertion(c: RunnerCase): boolean {
  const assertions = asRecord(c.assertions);
  const status = typeof assertions.status === 'number' ? assertions.status : 0;
  return coreStore.hasRealAssertion({ ...assertions, status }) || status >= 400;
}

export function needs(caseId: string, target: string | null | undefined, casesMap: Record<string, RunnerCase>): boolean {
  if (!target) return false;
  const stack = [...projects.dependsOn(casesMap[caseId])];
  const seen = new Set<string>();
  while (stack.length) {
    const dep = stack.pop();
    if (!dep) continue;
    if (dep === target) return true;
    if (!seen.has(dep) && Object.hasOwn(casesMap, dep)) {
      seen.add(dep);
      stack.push(...projects.dependsOn(casesMap[dep]));
    }
  }
  return false;
}

function validateSinglePostcondition(identity: string, target: string, casesMap: Record<string, RunnerCase>): void {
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

export function validatePostconditions(casesMap: Record<string, RunnerCase>, selected: string[] | null = null): void {
  const keys = selected === null ? Object.keys(casesMap) : selected;
  for (const identity of keys) {
    const c = casesMap[identity];
    if (!c) continue;
    const ext = c.extensions ?? {};
    if (!Object.hasOwn(ext, 'postconditions')) continue;
    const targets = ext.postconditions;
    if (!Array.isArray(targets) || !isValidPostconditionList(c, targets)) {
      throw new Error(`${identity}.extensions.postconditions 必须是非空且不重复的 API 用例编号列表`);
    }
    for (const target of targets) {
      validateSinglePostcondition(identity, target, casesMap);
    }
  }
}

export function buildPlan(chosen: string[], casesMap: Record<string, RunnerCase>): RunnerPlanEntry[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const targetSet = new Set<string>(chosen);

  for (const id of targetSet) {
    const first = order.length;
    visitDependencyClosure(id, casesMap, { order: order as unknown as never[], visited, visiting });
    const added = order.slice(first);
    validatePostconditions(casesMap, added);
    for (const key of added) {
      for (const target of casesMap[key]?.extensions?.postconditions ?? []) {
        targetSet.add(target);
      }
    }
  }
  return order.map((caseId) => [caseId, !targetSet.has(caseId)]);
}

export function buildExecutionPlanForSession(chosen: string[], session: RunnerSessionLike): RunnerPlanEntry[] {
  const basePlan = buildPlan(chosen, session.cases);
  const regSchedule = session.manifest?.regression_schedule;
  if (!regSchedule || !Array.isArray(regSchedule.ordered_all_ids) || !regSchedule.ordered_all_ids.length) {
    return basePlan;
  }
  const prereqFlagById = new Map<string, boolean>(basePlan);
  const ordered: RunnerPlanEntry[] = [];
  const placed = new Set<string>();
  const placeWithDeps = (id: string): void => {
    if (placed.has(id) || !prereqFlagById.has(id)) return;
    for (const dep of projects.dependsOn(session.cases[id])) {
      placeWithDeps(dep);
    }
    placed.add(id);
    ordered.push([id, Boolean(prereqFlagById.get(id))]);
  };
  for (const id of regSchedule.ordered_all_ids) {
    placeWithDeps(id);
  }
  for (const [id] of basePlan) {
    placeWithDeps(id);
  }
  return ordered;
}

function stripMissingScreenshots(outcome: RunnerOutcome, missing: Set<string>): void {
  for (const result of [outcome, ...(outcome.setup_cases ?? [])]) {
    result.screenshots = (result.screenshots ?? []).filter((n) => !missing.has(n));
    for (const assertion of result.assertions ?? []) {
      if (typeof assertion.screenshot === 'string' && missing.has(assertion.screenshot)) {
        Reflect.deleteProperty(assertion, 'screenshot');
      }
    }
  }
}

export function registerScreenshots(folder: string, outcome: RunnerOutcome): Array<{ path: string; sha256: string }> {
  const artifacts: Array<{ path: string; sha256: string }> = [];
  const missing = new Set<string>();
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
      outcome.screenshot_warnings.push({ path: name, operation: 'read', error: asErrorLike(error).name || 'Error' });
    }
  }
  if (missing.size) stripMissingScreenshots(outcome, missing);
  return artifacts;
}

function countApiRuleObjectChecks(rules: unknown): number {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return 0;
  const r = rules as JsonRecord;
  const statusCount = Number(Object.hasOwn(r, 'status') && r.status !== null && r.status !== undefined);
  const headerCount = r.header_contains && typeof r.header_contains === 'object'
    ? Object.keys(r.header_contains as JsonRecord).length
    : 0;
  const bodyCount = Array.isArray(r.body_contains)
    ? r.body_contains.length
    : Number(typeof r.body_contains === 'string' && r.body_contains.length > 0);
  const bodyNotCount = Array.isArray(r.body_not_contains)
    ? r.body_not_contains.length
    : Number(typeof r.body_not_contains === 'string' && r.body_not_contains.length > 0);
  const jsonCount = r.json_equals && typeof r.json_equals === 'object'
    ? Object.keys(r.json_equals as JsonRecord).length
    : 0;
  const schemaCount = Number(Object.hasOwn(r, 'schema') && r.schema !== null && r.schema !== undefined);
  const maxMsCount = Number(Object.hasOwn(r, 'max_ms') && r.max_ms !== null && r.max_ms !== undefined);
  return statusCount + headerCount + bodyCount + bodyNotCount + jsonCount + schemaCount + maxMsCount;
}

function countApiDeclaredChecks(caseObj: RunnerCase): number {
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

export function countUiInlineExpects(caseObj: RunnerCase): number {
  if (caseObj.kind === 'api') return 0;
  const actions = caseObj.extensions?.automation?.actions ?? [];
  return actions.filter(
    (s) => s && typeof s === 'object' && !Object.hasOwn(s, 'assertion') && s.expect && typeof s.expect === 'object',
  ).length;
}

export function expectedAssertionCount(caseObj: RunnerCase): number {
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

function postconditionsMatch(caseObj: RunnerCase, outcome: RunnerOutcome): boolean {
  const postconditions = caseObj.extensions?.postconditions ?? [];
  if (!postconditions.length) return true;
  const observedIds = (outcome.postcondition_results ?? []).map((r) => r.case_id);
  return JSON.stringify(observedIds) === JSON.stringify(postconditions);
}

function completedUiReplay(
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  assertions: RunnerAssertionRow[],
  expectedChecks: number,
): boolean {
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

function completedReplay(caseObj: RunnerCase, outcome: RunnerOutcome): boolean {
  if (!outcome.target_started || outcome.reused || outcome.status !== 'Pass') return false;
  const assertions = outcome.assertions ?? [];
  if (assertions.some((row) => row.passed !== true) || !postconditionsMatch(caseObj, outcome)) return false;
  const expectedChecks = expectedAssertionCount(caseObj);
  if (caseObj.kind === 'api') {
    const expectedStatus = asRecord(caseObj.assertions).status;
    return Boolean(outcome.request)
      && outcome.response?.status === expectedStatus
      && assertions.length === expectedChecks;
  }
  return completedUiReplay(caseObj, outcome, assertions, expectedChecks);
}

function postconditionDetail(result: RunnerPostconditionRow | null | undefined): JsonRecord {
  if (typeof result?.detail === 'string') {
    return asRecord(JSON.parse(result.detail));
  }
  return asRecord(result?.detail);
}

function postconditionBusiness(
  caseObj: RunnerCase,
  source: RunnerOutcome,
  results: RunnerPostconditionRow[],
): string {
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

function evaluateInitialBusinessStatus(
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  rows: RunnerAssertionRow[],
  perfStatus: string,
  checked: boolean,
): string {
  if (!checked) return 'Unverified';
  const hasFailedRow = rows.some((r) => r.passed === false);
  const neutralCategory = outcome.category === undefined || outcome.category === null || outcome.category === '' || outcome.category === 'assertion_failed';
  if (outcome.business_status === 'Fail' || (neutralCategory && hasFailedRow)) {
    return 'Fail';
  }
  const apiPerfOnlyFail = caseObj.kind === 'api' && perfStatus === 'Fail' && outcome.category === 'assertion_failed';
  if ((outcome.status === 'Pass' || apiPerfOnlyFail) && rows.every((r) => r.passed === true)) {
    return 'Pass';
  }
  return 'Unverified';
}

function resolveExecutionState(outcome: RunnerOutcome): string {
  const interrupted = outcome.category === 'cancelled' || outcome.execution_blocker?.category === 'cancelled';
  if (interrupted || outcome.status === 'Cancelled') return 'cancelled';
  return outcome.execution_blocker || outcome.status === 'Blocked' ? 'blocked' : 'completed';
}

function hasDeclaredAssertions(caseObj: RunnerCase): boolean {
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

function refineBusinessWithPostconditionsAndCompleteness(
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  initialBusiness: string,
  complete: boolean,
  declared: boolean,
  independent: boolean,
  probe: boolean,
): string {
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

function collectVerificationRows(outcome: RunnerOutcome): RunnerAssertionRow[] {
  const explicitRows = (outcome.assertions ?? []).filter((row) => row.scope !== 'performance');
  const inlineRows: RunnerAssertionRow[] = Array.isArray(outcome.action_evidence)
    ? outcome.action_evidence.filter((e) => Boolean(e?.expect_kind)).map((e) => ({ passed: e.verified === true }))
    : [];
  return [...explicitRows, ...inlineRows];
}

export function verification(
  caseObj: RunnerCase,
  outcome: RunnerOutcome,
  { probe = false }: { probe?: boolean } = {},
): RunnerVerificationResult {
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

export function summarizeOutcomes(
  caseObj: RunnerCase,
  attempts: RunnerAttemptEntry[],
  outcome: RunnerOutcome,
): RunnerOutcome {
  const result: RunnerOutcome = {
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

export function postconditionOutcomeSync(
  caseObj: RunnerCase,
  source: RunnerOutcome,
  results: RunnerPostconditionRow[],
  { taskStateMod = null }: { taskStateMod?: RunnerTaskStateMod | null } = {},
): RunnerOutcome {
  const caseOutcomeFn = taskStateMod?.caseOutcome ?? taskStateMod?.case_outcome ?? caseOutcome;
  const outcome: RunnerOutcome = structuredClone(source);
  Reflect.deleteProperty(outcome, 'attempts');
  outcome.duration_ms = 0;
  outcome.screenshots = [];
  outcome.postcondition_source = structuredClone(source);
  outcome.postcondition_results = structuredClone(results);

  const checks: RunnerAssertionRow[] = results.map((row) => {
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

export function postconditionOutcome(
  caseObj: RunnerCase,
  source: RunnerOutcome,
  results: RunnerPostconditionRow[],
  { taskStateMod = null }: { taskStateMod?: RunnerTaskStateMod | null } = {},
): RunnerOutcome {
  return postconditionOutcomeSync(caseObj, source, results, { taskStateMod });
}

export function sameUrl(
  left: string | null | undefined,
  right: string | null | undefined,
  { ignoreQueryHash = false }: { ignoreQueryHash?: boolean } = {},
): boolean {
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

export function normalizePathname(url: string | null | undefined): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
  } catch {
    return (raw.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/';
  }
}

export function isRedirectedToLoginUrl(
  currentUrl: string | null | undefined,
  loginCase: RunnerCase | null | undefined,
  targetCase: RunnerCase | null | undefined,
): boolean {
  const loginStart = loginCase?.extensions?.automation?.start_url;
  const loginPath = normalizePathname(loginStart);
  const currentPath = normalizePathname(currentUrl);
  const targetPath = normalizePathname(targetCase?.extensions?.automation?.start_url);
  if (!currentPath) return false;
  if (loginPath && currentPath === loginPath && targetPath !== loginPath) return true;
  if (COMMON_LOGIN_PATH_RE.test(currentPath) && !COMMON_LOGIN_PATH_RE.test(targetPath)) return true;
  return false;
}

export interface UiWriteAndAuthMonitor {
  detach: () => void;
  sawAuthFailure: () => boolean;
  writeCommitted: () => boolean;
}

export function attachUiWriteAndAuthMonitor(
  page: RunnerPageLike | null | undefined,
  loginCase: RunnerCase | null | undefined,
): UiWriteAndAuthMonitor {
  if (!page || typeof page.on !== 'function') {
    return { detach() { /* noop */ }, sawAuthFailure: () => false, writeCommitted: () => false };
  }
  const loginPath = normalizePathname(loginCase?.extensions?.automation?.start_url);
  let authFailed = false;
  let committed = false;
  const onResponse = (resp: RunnerNetworkResponseLike): void => {
    try {
      const status = resp.status();
      if (status === 401) authFailed = true;
      const method = resp.request().method().toUpperCase();
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && status >= 200 && status < 300) {
        const respPath = normalizePathname(resp.url());
        const isLoginEndpoint = (Boolean(loginPath) && respPath === loginPath)
          || /(?:^|\/)(?:login|signin|auth)(?:\/|$)/i.test(respPath);
        if (!isLoginEndpoint) committed = true;
      }
    } catch {
      // Ignore detached response inspection errors.
    }
  };
  page.on('response', onResponse);
  return {
    detach() {
      try { page.off?.('response', onResponse); } catch { /* ignore */ }
    },
    sawAuthFailure: () => authFailed,
    writeCommitted: () => committed,
  };
}

export function postLoginTailActions(loginCase: RunnerCase | null | undefined): RunnerActionStep[] {
  const actions = loginCase?.extensions?.automation?.actions ?? [];
  let submitIdx = -1;
  for (let i = 0; i < actions.length; i += 1) {
    const act = actions[i]?.action;
    if (act === 'fill' || act === 'type' || act === 'captcha') submitIdx = i;
  }
  if (submitIdx < 0) return [];
  let afterSubmit = submitIdx + 1;
  const nextAct = actions[afterSubmit]?.action;
  if (afterSubmit < actions.length && (nextAct === 'click' || nextAct === 'press')) {
    afterSubmit += 1;
  }
  return actions.slice(afterSubmit).filter((s) => s?.action === 'click' && ir.locators(s).length > 0);
}

export function flowStartsWithAction(
  flow: RunnerAutomation | null | undefined,
  targetSteps: RunnerActionStep[],
): boolean {
  const first = flow?.actions?.[0];
  if (!first || !Array.isArray(targetSteps) || !targetSteps.length) return false;
  const firstVals = new Set(ir.locators(first).map((loc) => `${loc.by}:${String(loc.value)}`));
  return targetSteps.some((step) => ir.locators(step).some((loc) => firstVals.has(`${loc.by}:${String(loc.value)}`)));
}

export function shouldRetryCaptchaAttempt(outcome: RunnerOutcome, firstCaptcha: number): boolean {
  if (outcome.status !== 'Fail') return false;
  if (firstCaptcha < 0) return false;
  return (outcome.steps ?? []).some((r) => typeof r.action_index === 'number' && Number.isInteger(r.action_index) && r.action_index >= firstCaptcha);
}
