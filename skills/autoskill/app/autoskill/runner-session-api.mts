// API replay, API login reuse, override-account API execution, and state-variable helpers for Session.

import * as api from './replay/api.mts';
import { blocked } from './runner-lifecycle.mts';
import { needs } from './runner-planning.mts';
import { hasSoftApiSessionExpired } from './runner-session-auth.mts';
import {
  asRecord,
  type JsonRecord,
  type RunnerAccountSummary,
  type RunnerApiClient,
  type RunnerAuthConfig,
  type RunnerAuthScope,
  type RunnerCase,
  type RunnerConfig,
  type RunnerOutcome,
  type RunnerSavedSession,
  type RunnerStorageState,
} from './runner-types.mts';

export const newApiClient = api.newClient as unknown as (
  config: RunnerConfig,
  state?: RunnerStorageState | null,
) => RunnerApiClient;

export const runApiCase = api.runCase as unknown as (
  client: RunnerApiClient,
  caseObj: RunnerCase,
  config: RunnerConfig,
  variables: JsonRecord,
) => Promise<RunnerOutcome>;

export interface ApiLoginOptions {
  saved?: RunnerSavedSession | null;
  variables?: JsonRecord | null;
  client?: RunnerApiClient | null;
  scope?: RunnerAuthScope | null;
}

export interface ApiSessionHost {
  config: RunnerConfig;
  cases: Record<string, RunnerCase>;
  auth: RunnerAuthConfig;
  apiOnly: boolean;
  mixed: boolean;
  forceLogin: boolean;
  saved: RunnerSavedSession;
  variables: JsonRecord;
  client: RunnerApiClient;
  sessionScope: RunnerAuthScope;
  _overrideSessions: Record<string, RunnerSavedSession>;
  _overrideClients: Map<string, RunnerApiClient>;
  _overrideLoggedApi: Set<string>;
  _reloggedCases: Set<string>;
  cancelRequested: () => boolean;
  attempt: (
    caseObj: RunnerCase,
    kind: string,
    invoke: (attemptId: string) => Promise<RunnerOutcome> | RunnerOutcome,
  ) => Promise<RunnerOutcome>;
  _applyExplicitInputs: (target?: JsonRecord | null) => void;
  _saveScopedSession: (options?: {
    ui?: RunnerStorageState | null;
    variables?: JsonRecord | null;
    scope?: RunnerAuthScope | null;
  }) => void;
  _accountRuntimeVars: (accountId: string) => JsonRecord;
  uiLogin: (caseObj: RunnerCase, force: boolean) => Promise<RunnerOutcome>;
}

export function apiReplay(
  host: ApiSessionHost,
  client: RunnerApiClient,
  caseObj: RunnerCase,
  variables: JsonRecord,
  { kind = 'case', managedSession = false }: { kind?: string; managedSession?: boolean } = {},
): Promise<RunnerOutcome> {
  return host.attempt(caseObj, kind, async () => {
    const outcome = await runApiCase(client, caseObj, host.config, variables);
    host._applyExplicitInputs(variables);
    const status = outcome.response?.status;
    const expectedStatus = asRecord(caseObj.assertions).status;
    const authStatusFail = status === 401 || status === 403;
    const expectedAuth = expectedStatus === 401 || expectedStatus === 403;
    if (
      managedSession
      && outcome.category === 'assertion_failed'
      && (authStatusFail || hasSoftApiSessionExpired(outcome))
      && !expectedAuth
    ) {
      outcome.status = 'Blocked';
      outcome.category = 'session_expired';
    }
    return outcome;
  });
}

export async function tryReuseApiLogin(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  wanted: string[],
  kept: JsonRecord,
  targetClient: RunnerApiClient,
  targetVars: JsonRecord,
): Promise<RunnerOutcome | null> {
  if (!wanted.length || !wanted.every((name) => Object.hasOwn(kept, name))) return null;
  const probe = host.cases[host.auth.api_check_case ?? ''];
  const probeRes = probe
    ? await apiReplay(host, targetClient, probe, { ...kept }, { kind: 'login_probe', managedSession: true })
    : { status: 'Pass' };
  if (probeRes.status !== 'Pass') return null;
  for (const name of wanted) {
    targetVars[name] = kept[name];
  }
  host._applyExplicitInputs(targetVars);
  return host.attempt(caseObj, 'session_reuse', () => ({
    status: 'Pass',
    actual: '复用已保存的登录信息',
    reason: '',
    category: '',
    assertions: [],
    duration_ms: 0,
    reused: true,
  }));
}

export function persistExtractedApiVariables(
  host: ApiSessionHost,
  wanted: string[],
  targetVars: JsonRecord,
  bucket: RunnerSavedSession,
  scope: RunnerAuthScope | null,
): void {
  if (!wanted.length) return;
  const extracted: JsonRecord = {};
  for (const name of wanted) {
    if (Object.hasOwn(targetVars, name)) extracted[name] = targetVars[name];
  }
  bucket.variables = extracted;
  if (!host.apiOnly) host._saveScopedSession({ variables: bucket.variables, scope });
}

export async function apiLogin(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  force: boolean,
  options: ApiLoginOptions = {},
): Promise<RunnerOutcome> {
  const wanted = Object.keys(caseObj.extensions?.extract ?? {});
  const bucket = options.saved ?? host.saved;
  const targetVars = options.variables ?? host.variables;
  const targetClient = options.client ?? host.client;
  if (!force) {
    const reused = await tryReuseApiLogin(host, caseObj, wanted, bucket?.variables ?? {}, targetClient, targetVars);
    if (reused) return reused;
  }
  const outcome = await apiReplay(host, targetClient, caseObj, targetVars, { managedSession: true });
  if (outcome.status === 'Pass') {
    persistExtractedApiVariables(host, wanted, targetVars, bucket, options.scope ?? null);
  }
  return outcome;
}

export function applyStateVariables(
  host: ApiSessionHost,
  saved: RunnerSavedSession | null = null,
  variables: JsonRecord | null = null,
): void {
  const bucket = saved ?? host.saved;
  const target = variables ?? host.variables;
  const stored: JsonRecord = {};
  for (const origin of bucket?.ui?.origins ?? []) {
    for (const item of origin.localStorage ?? []) {
      stored[item.name] = item.value;
    }
  }
  for (const [name, source] of Object.entries(host.auth.state_variables ?? {})) {
    if (source?.name && Object.hasOwn(stored, source.name)) {
      target[name] = stored[source.name];
    }
  }
  host._applyExplicitInputs(target);
}

export async function runOverrideApiCase(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  accountMeta: RunnerAccountSummary,
  scope: RunnerAuthScope,
): Promise<RunnerOutcome> {
  const caseId = caseObj.id;
  const oid = String(accountMeta.account_id || '');
  if (!Object.hasOwn(host._overrideSessions, oid)) host._overrideSessions[oid] = {};
  const savedBucket = host._overrideSessions[oid] ?? (host._overrideSessions[oid] = {});
  let client = host._overrideClients.get(oid);
  if (!client) {
    client = newApiClient(host.config, savedBucket.ui);
    host._overrideClients.set(oid, client);
  }
  const caseVars: JsonRecord = { ...host.variables, ...host._accountRuntimeVars(oid), ...savedBucket.variables };
  host._applyExplicitInputs(caseVars);
  if (!host.apiOnly) applyStateVariables(host, savedBucket, caseVars);
  const login = host.cases[host.auth.api_case ?? ''];
  const needsApiLogin = Boolean(login) && needs(caseId, login?.id, host.cases);
  if (needsApiLogin && login && !host._overrideLoggedApi.has(oid)) {
    const loginRes = await apiLogin(host, login, host.forceLogin, {
      client, variables: caseVars, saved: savedBucket, scope,
    });
    if (loginRes.status !== 'Pass') {
      return blocked(`账号「${accountMeta.label ?? oid}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
    }
    host._overrideLoggedApi.add(oid);
  }
  let outcome = await apiReplay(host, client, caseObj, caseVars, { managedSession: needsApiLogin });
  if (outcome.category === 'session_expired' && needsApiLogin && login && !host.cancelRequested()) {
    const relogin = await apiLogin(host, login, true, { client, variables: caseVars, saved: savedBucket, scope });
    if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
    outcome = await apiReplay(host, client, caseObj, caseVars, { kind: 'relogin_retry', managedSession: false });
    outcome.relogin = true;
  }
  return outcome;
}

export async function runStandaloneApiCase(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  anonymous = false,
): Promise<RunnerOutcome> {
  const fresh = newApiClient(host.config);
  try {
    const vars = anonymous ? { ...host.variables } : host.variables;
    const outcome = await apiReplay(host, fresh, caseObj, vars);
    if (!anonymous) {
      const cookies = fresh.jar.store.getAllCookiesSync?.() ?? [];
      for (const cookie of cookies) {
        host.client.jar.setCookieSync(
          cookie,
          `${cookie.secure ? 'https' : 'http'}://${cookie.domain ?? ''}${cookie.path || '/'}`,
        );
      }
    }
    return outcome;
  } finally {
    await fresh.close();
  }
}

export function runDirectApiLoginCase(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  accountMeta: RunnerAccountSummary | null,
): Promise<RunnerOutcome> {
  const accId = accountMeta?.account_id || '';
  if (accId) {
    for (const [k, v] of Object.entries(host._accountRuntimeVars(accId))) {
      if (!Object.hasOwn(host.variables, k)) host.variables[k] = v;
    }
    host._applyExplicitInputs(host.variables);
  }
  return apiLogin(host, caseObj, host.forceLogin);
}

export async function recoverApiSession(
  host: ApiSessionHost,
  caseObj: RunnerCase,
  needsApiLogin: boolean,
  needsUiLogin: boolean,
): Promise<RunnerOutcome | null> {
  if (needsApiLogin) {
    const login = host.cases[host.auth.api_case ?? ''];
    if (!login) return null;
    const relogin = await apiLogin(host, login, true);
    if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
  } else if (needsUiLogin) {
    const uiLoginCase = host.cases[host.auth.ui_case ?? ''];
    if (!uiLoginCase) return null;
    const relogin = await host.uiLogin(uiLoginCase, true);
    if (relogin.status !== 'Pass') return blocked('登录已过期，重新登录没有成功', 'session_expired');
  } else {
    return null;
  }
  const retried = await apiReplay(host, host.client, caseObj, host.variables, { kind: 'relogin_retry', managedSession: false });
  retried.relogin = true;
  return retried;
}

export function apiAuthDependencyFlags(
  host: ApiSessionHost,
  caseId: string,
): { needsApiLogin: boolean; needsUiLogin: boolean; managedSession: boolean } {
  const needsApiLogin = Boolean(host.cases[host.auth.api_case ?? '']) && needs(caseId, host.auth.api_case, host.cases);
  const needsUiLogin = Boolean(host.cases[host.auth.ui_case ?? '']) && needs(caseId, host.auth.ui_case, host.cases);
  return { needsApiLogin, needsUiLogin, managedSession: needsApiLogin || needsUiLogin };
}

export async function runManagedApiCase(host: ApiSessionHost, caseObj: RunnerCase): Promise<RunnerOutcome> {
  const caseId = caseObj.id;
  const { needsApiLogin, needsUiLogin, managedSession } = apiAuthDependencyFlags(host, caseId);
  const outcome = await apiReplay(host, host.client, caseObj, host.variables, { managedSession });
  if (outcome.category === 'session_expired' && managedSession && !host._reloggedCases.has(caseId) && !host.cancelRequested()) {
    host._reloggedCases.add(caseId);
    const recovered = await recoverApiSession(host, caseObj, needsApiLogin, needsUiLogin);
    if (recovered) return recovered;
  }
  return outcome;
}
