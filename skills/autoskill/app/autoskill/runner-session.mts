// Runner Session: manages per-run browser/HTTP clients, attempts, API & UI replay, and auth recovery.

import type { UiCase } from './replay/ui-locator.mts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as dataRefs from './data-refs.mts';
import * as database from './database.mts';
import * as executionInputs from './execution-inputs.mts';
import { hexId } from './files.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import * as ui from './replay/ui.mts';
import type { UiDriver } from './replay/ui-locator.mts';
import * as sessions from './sessions.mts';
import {
  blocked,
  browserProfileTempDir,
  cancelled,
  closeDriverBounded,
  emptyAccountSummary,
  evidenceDir,
  formatDriverLaunchError,
  launchDriverInIsolatedTemp,
  releaseBrowserProfileTempDir,
  sleepMs,
  waitBrowserProcessExit,
} from './runner-lifecycle.mts';
import {
  attachUiWriteAndAuthMonitor,
  flowStartsWithAction,
  needs,
  postLoginTailActions,
  registerScreenshots,
  sameUrl,
  shouldRetryCaptchaAttempt,
  summarizeOutcomes,
  verification,
  type UiWriteAndAuthMonitor,
} from './runner-planning.mts';
import {
  apiAuthDependencyFlags,
  apiLogin as runApiLogin,
  apiReplay as runApiReplay,
  applyStateVariables,
  newApiClient,
  persistExtractedApiVariables,
  recoverApiSession,
  runDirectApiLoginCase,
  runManagedApiCase,
  runOverrideApiCase,
  runStandaloneApiCase,
  tryReuseApiLogin,
  type ApiLoginOptions,
} from './runner-session-api.mts';
import {
  checkUiSessionExpired,
  checkStillSignedIn,
  detectUiReloginGuard,
  probeSavedUiLogin,
  verifyCommittedUiWrite,
  dismissLoginTailModals,
  extractUiVariables,
  firstStepReadyOnLivePage,
  hasVisibleLoginInput,
  isCandidateLocatorReady,
  runUiCase,
} from './runner-session-ui.mts';
import {
  accountRuntimeVars,
  buildMixedUiCookies,
  effectiveAuth,
  effectiveEntry,
  loginProbeUrl,
  resolveLoginCredentialOverride,
  truncateOutcomeResponseBody,
  withLoginCredentialOverrides,
  type AuthResolutionContext,
} from './runner-session-auth.mts';
import {
  asErrorLike,
  type JsonRecord,
  type RunnerAccountCredentials,
  type RunnerAccountSummary,
  type RunnerActionStep,
  type RunnerApiClient,
  type RunnerAttemptEntry,
  type RunnerAttemptReceipt,
  type RunnerAttemptRef,
  type RunnerAuthConfig,
  type RunnerAuthScope,
  type RunnerAutomation,
  type RunnerBrowserProcess,
  type RunnerCase,
  type RunnerConfig,
  type RunnerDriver,
  type RunnerEnvMeta,
  type RunnerEnvironment,
  type RunnerLivePostLogin,
  type RunnerManifest,
  type RunnerOutcome,
  type RunnerRecord,
  type RunnerSavedSession,
  type RunnerStorageState,
} from './runner-types.mts';

interface UiReplayOptions {
  entry?: JsonRecord | null; keepPage?: boolean; postEnterActions?: RunnerActionStep[] | null;
  signedIn?: boolean; login?: RunnerCase | null; isReloginRetry?: boolean;
}
interface UiLoginReuseOptions {
  entry?: JsonRecord | null; scope?: RunnerAuthScope | null;
  signedIn?: boolean; login?: RunnerCase | null; isReloginRetry?: boolean;
}

const dbOne = database.one as (sql: string, args?: unknown[]) => RunnerRecord | null;
const saveSession = sessions.save as (
  projectId: string,
  uiState: RunnerStorageState | null,
  variables: JsonRecord | null,
  options?: JsonRecord,
) => unknown;
export class Session {
  run: RunnerRecord;
  pid: string;
  frozenManifest: RunnerManifest;
  manifest: RunnerManifest;
  config: RunnerConfig;
  cases: Record<string, RunnerCase>;
  auth: RunnerAuthConfig;
  environment: RunnerEnvironment | null;
  account: RunnerAccountSummary | null;
  platform: JsonRecord | null;
  accountCredentials: Record<string, RunnerAccountCredentials>;
  overrideAccounts: Record<string, RunnerAccountSummary>;
  apiOnly: boolean;
  mixed: boolean;
  forceLogin: boolean;
  saved: RunnerSavedSession;
  _overrideSessions: Record<string, RunnerSavedSession>;
  _overrideClients: Map<string, RunnerApiClient>;
  _overrideLoggedApi: Set<string>;
  _overrideLoggedUi: Set<string>;
  sessionScope: RunnerAuthScope;
  rand: unknown;
  count: number;
  explicitInputs: JsonRecord;
  variables: JsonRecord;
  driver: RunnerDriver | null;
  driverError: string;
  tempProfileDir: string;
  client: RunnerApiClient;
  _reloggedCases: Set<string>;
  attempts: Map<string, RunnerAttemptEntry[]>;
  caseContexts: Map<string, [RunnerEnvMeta, JsonRecord]>;
  _postLoginLive: RunnerLivePostLogin | null;
  _cancelled: boolean;
  _abortedClients: boolean;
  _abortedDriver: boolean;
  _cancelWatchTimer: ReturnType<typeof setInterval> | null;
  _driverAbortPromise: Promise<unknown> | null;
  _browserProc: RunnerBrowserProcess | null;
  flowState: RunnerStorageState | null;

  constructor(run: RunnerRecord, forceLogin = false) {
    this.run = run;
    this.pid = run.project_id;
    const loadedManifest = executionInputs.load(run, { checkEngine: true }) as RunnerManifest;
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
    this.client = newApiClient(this.config, this.saved?.ui);
    this._reloggedCases = new Set();
    this.attempts = new Map();
    this.caseContexts = new Map();
    this._postLoginLive = null;
    this._cancelled = Boolean(run.cancel);
    this._abortedClients = false;
    this._abortedDriver = false;
    this._cancelWatchTimer = null;
    this._driverAbortPromise = null;
    this._browserProc = null;
    this.flowState = null;
  }

  private _authCtx(): AuthResolutionContext {
    return {
      account: this.account,
      accountCredentials: this.accountCredentials,
      overrideAccounts: this.overrideAccounts,
      environment: this.environment,
      config: this.config,
      explicitInputs: this.explicitInputs,
      sessionScope: this.sessionScope,
    };
  }

  startCancelWatch(): void {
    if (this._cancelWatchTimer) return;
    this._cancelWatchTimer = setInterval(() => {
      if (this.cancelRequested()) this.abortActiveIo();
    }, 80);
    this._cancelWatchTimer.unref?.();
  }

  abortActiveIo(): void {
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

  _applyExplicitInputs(target: JsonRecord | null = null): void {
    const bucket = target ?? this.variables;
    if (this.explicitInputs && Object.keys(this.explicitInputs).length) {
      Object.assign(bucket, structuredClone(this.explicitInputs));
    }
  }

  _saveScopedSession({ ui: uiState = null, variables = null, scope = null }: {
    ui?: RunnerStorageState | null;
    variables?: JsonRecord | null;
    scope?: RunnerAuthScope | null;
  } = {}): void {
    const [platformId, envId, accId] = scope ?? this.sessionScope;
    if (platformId || envId || accId) {
      saveSession(this.pid, uiState, variables, { platformId, environmentId: envId, accountId: accId });
    } else {
      saveSession(this.pid, uiState, variables);
    }
  }

  _envMeta(): RunnerEnvMeta {
    return {
      id: String(this.environment?.id || ''),
      name: String(this.environment?.name || ''),
      base_url: String(this.config.base_url || ''),
    };
  }

  _accountRuntimeVars(accountId: string): JsonRecord { return accountRuntimeVars(this.accountCredentials, accountId); }
  _resolveLoginCredentialOverride(scope: RunnerAuthScope | null = null): { username: string; password: string } { return resolveLoginCredentialOverride(this._authCtx(), scope); }
  _withLoginCredentialOverrides(caseObj: RunnerCase, scope: RunnerAuthScope | null = null): RunnerCase { return withLoginCredentialOverrides(this._authCtx(), caseObj, scope); }
  _effectiveAuth(caseObj: RunnerCase): [string, RunnerAccountSummary, RunnerAuthScope | null, string] { return effectiveAuth(this._authCtx(), caseObj); }
  _effectiveEntry(caseObj: RunnerCase, authMode: string): JsonRecord | null { return effectiveEntry(this.environment, caseObj, authMode); }

  cancelRequested(): boolean {
    if (!this._cancelled) {
      const cur = dbOne('SELECT cancel FROM runs WHERE id = ?', [this.run.id]);
      this._cancelled = Boolean(cur?.cancel);
    }
    return this._cancelled;
  }

  async close(): Promise<void> {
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

  async browser(): Promise<RunnerDriver | null> {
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

  shot(caseId: string): string {
    return `${caseId.replace(/[^A-Za-z0-9_.-]/g, '_')}.png`;
  }

  absolute(url: string): string {
    return ir.absolute_url(String(ir.expand(url)), this.config.base_url, ir.rebase_origins(this.config));
  }

  async attempt(
    caseObj: RunnerCase,
    kind: string,
    invoke: (attemptId: string) => Promise<RunnerOutcome> | RunnerOutcome,
  ): Promise<RunnerOutcome> {
    const attemptId = hexId('attempt-');
    const folder = evidenceDir(this.run.id);
    const file = join(folder, 'attempts', `${attemptId}.json`);
    const receipt: RunnerAttemptReceipt = {
      schema_version: 1,
      id: attemptId,
      run_id: this.run.id,
      case_id: caseObj.id,
      input_hash: this.run.input_hash ?? '',
      case_content_hash: this.manifest.case_hashes[caseObj.id] ?? '',
      case_scope_hash: this.manifest.scope_hashes[caseObj.id] ?? '',
      kind,
      started_at: database.now(),
      state: 'started',
      outcome: null,
    };
    executionInputs.writeJson(file, receipt);
    const markStarted = (): void => {
      receipt.target_started = true;
      executionInputs.writeJson(file, receipt);
    };
    const isTarget = kind === 'case' || kind === 'captcha_retry' || kind === 'relogin_retry';
    let outcome: RunnerOutcome;
    try {
      outcome = await executionInputs.withTargetStart(isTarget ? markStarted : null, async () => (
        this.cancelRequested() ? cancelled() : invoke(attemptId)
      )) as RunnerOutcome;
    } catch (error) {
      outcome = (this.cancelRequested() || (error instanceof ui.StepError && error.category === 'cancelled'))
        ? cancelled()
        : blocked(`执行器出错：${asErrorLike(error).name || 'Error'}`, 'environment');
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
    const reference: RunnerAttemptRef = {
      id: attemptId,
      path: dataRefs.store(file),
      sha256: executionInputs.contentHash(receipt),
      case_id: caseObj.id,
      kind,
      status: outcome.status,
      business_status: outcome.business_status,
    };
    const storedOutcome = truncateOutcomeResponseBody(outcome);
    let list = this.attempts.get(caseObj.id);
    if (!list) {
      list = [];
      this.attempts.set(caseObj.id, list);
    }
    list.push({ ref: reference, outcome: storedOutcome });
    return outcome;
  }

  apiReplay(
    client: RunnerApiClient,
    caseObj: RunnerCase,
    variables: JsonRecord,
    options: { kind?: string; managedSession?: boolean } = {},
  ): Promise<RunnerOutcome> {
    return runApiReplay(this, client, caseObj, variables, options);
  }

  async summarize(caseObj: RunnerCase, outcome: RunnerOutcome): Promise<RunnerOutcome> {
    if (!(this.attempts.get(caseObj.id)?.length)) {
      await this.attempt(caseObj, 'not_executed', () => outcome);
    }
    return summarizeOutcomes(caseObj, this.attempts.get(caseObj.id) ?? [], outcome);
  }

  _targetUrl(automation: RunnerAutomation | null | undefined): string | null {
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

  async _resetDriver(driver: RunnerDriver, state: unknown, automation: RunnerAutomation | null = null): Promise<void> {
    this._postLoginLive = null;
    const targetUrl = this._targetUrl(automation);
    await driver.reset(state, { targetUrl });
  }

  async _extractUiVariables(caseObj: RunnerCase): Promise<string[] | RunnerOutcome> {
    const values = await extractUiVariables(this.driver, caseObj);
    if (typeof values.status === 'string') return values as RunnerOutcome;
    this.variables = { ...this.variables, ...values, ...this.explicitInputs };
    return Object.keys(values);
  }

  _hasVisibleLoginInput(loginCase: RunnerCase | null | undefined): Promise<boolean> {
    return hasVisibleLoginInput(this.driver, loginCase);
  }

  _checkUiSessionExpired(
    caseObj: RunnerCase,
    loginCase: RunnerCase | null | undefined,
    monitor: UiWriteAndAuthMonitor,
  ): Promise<boolean> {
    return checkUiSessionExpired(this.driver, caseObj, loginCase, monitor, this.config);
  }

  async _executeSingleUiAttempt(
    attemptId: string,
    caseObj: RunnerCase,
    { entry, keepPage, postEnterActions, signedIn, login, isReloginRetry }: UiReplayOptions,
  ): Promise<RunnerOutcome> {
    const monitor = signedIn && login && !isReloginRetry
      ? attachUiWriteAndAuthMonitor(this.driver?.page, login)
      : null;
    let result: RunnerOutcome;
    try {
      if (!this.driver) return blocked('浏览器未启动', 'environment');
      result = await runUiCase(
        this.driver as unknown as UiDriver,
        caseObj as unknown as UiCase,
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
      const reloginGuard = await detectUiReloginGuard(this.driver, this.config);
      if (reloginGuard || await this._checkUiSessionExpired(caseObj, login, monitor)) {
        if (reloginGuard) {
          const existing = Array.isArray(result.guards_applied) ? result.guards_applied : [];
          result.guards_applied = [...existing, reloginGuard];
        }
        result.status = 'Blocked';
        result.category = 'session_expired';
        result.reason = reloginGuard
          ? `会话已过期（命中守卫「${reloginGuard.label || reloginGuard.guard_id}」），等待前置登录自动恢复`
          : '会话已过期，等待前置登录自动恢复';
        result.write_committed = monitor.writeCommitted();
      }
    }
    return result;
  }

  async _prepareDriverForAttempt(
    state: unknown,
    automation: RunnerAutomation | null | undefined,
    useLivePage: boolean,
  ): Promise<RunnerOutcome | null> {
    if (useLivePage) return null;
    if (!this.driver) return blocked('浏览器未启动', 'environment');
    try {
      await this._resetDriver(this.driver, state, automation);
      return null;
    } catch (error) {
      const [, detail] = ui.classify(error, this.driver as unknown as UiDriver);
      return blocked(`浏览器重启失败：${detail}`, 'environment');
    }
  }

  _resolveUiAttemptKind(index: number, isReloginRetry: boolean): string {
    if (isReloginRetry) return 'relogin_retry';
    return index > 0 ? 'captcha_retry' : 'case';
  }

  async replay(caseObj: RunnerCase, state: unknown = null, options: UiReplayOptions = {}): Promise<RunnerOutcome> {
    const {
      entry = null, keepPage = false, postEnterActions = null,
      signedIn = false, login = null, isReloginRetry = false,
    } = options;
    const automation = caseObj.extensions?.automation ?? {};
    const firstCaptcha = (automation.actions ?? []).findIndex((s) => s.action === 'captcha');
    const maxAttempts = firstCaptcha >= 0 ? 5 : 1;
    let outcome: RunnerOutcome = blocked('未执行用例', 'environment');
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

  _verifyCommittedUiWrite(caseObj: RunnerCase, state: unknown): Promise<RunnerOutcome> {
    return verifyCommittedUiWrite(this, this.driver, caseObj, state);
  }

  _dismissLoginTailModals(
    driver: RunnerDriver,
    tail: RunnerActionStep[],
    options: { skipFlow?: RunnerAutomation | null } = {},
  ): Promise<void> {
    return dismissLoginTailModals(driver, tail, options);
  }

  _probeSavedUiLogin(
    driver: RunnerDriver, caseObj: RunnerCase, state: unknown,
    probes: RunnerActionStep[], tail: RunnerActionStep[], scope: RunnerAuthScope | null,
  ): Promise<RunnerOutcome | null> {
    return probeSavedUiLogin(this, driver, caseObj, state, probes, tail, scope);
  }

  async uiLogin(
    caseObj: RunnerCase,
    force: boolean,
    { saved = null, scope = null, updateDefaultClient = true }: {
      saved?: RunnerSavedSession | null;
      scope?: RunnerAuthScope | null;
      updateDefaultClient?: boolean;
    } = {},
  ): Promise<RunnerOutcome> {
    const driver = await this.browser();
    if (!driver) return blocked(this.driverError, 'environment');
    const bucket = saved ?? this.saved;
    const state = bucket?.ui;
    const effectiveLoginCase = this._withLoginCredentialOverrides(caseObj, scope);
    const probes = effectiveLoginCase.extensions?.automation?.assertions ?? [];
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
        this.client = newApiClient(this.config, bucket.ui);
      }
      this._postLoginLive = {
        url: await Promise.resolve().then(() => driver.url?.() ?? '').catch(() => ''),
        scopeKey: JSON.stringify(scope ?? this.sessionScope),
      };
    } else {
      this._postLoginLive = null;
    }
    return outcome;
  }

  _tryReuseApiLogin(
    caseObj: RunnerCase, wanted: string[], kept: JsonRecord, targetClient: RunnerApiClient, targetVars: JsonRecord,
  ): Promise<RunnerOutcome | null> {
    return tryReuseApiLogin(this, caseObj, wanted, kept, targetClient, targetVars);
  }

  _persistExtractedApiVariables(
    wanted: string[], targetVars: JsonRecord, bucket: RunnerSavedSession, scope: RunnerAuthScope | null,
  ): void {
    persistExtractedApiVariables(this, wanted, targetVars, bucket, scope);
  }

  apiLogin(caseObj: RunnerCase, force: boolean, options: ApiLoginOptions = {}): Promise<RunnerOutcome> {
    return runApiLogin(this, caseObj, force, options);
  }

  stateVariables(saved: RunnerSavedSession | null = null, variables: JsonRecord | null = null): void {
    applyStateVariables(this, saved, variables);
  }

  _runOverrideApiCase(caseObj: RunnerCase, accountMeta: RunnerAccountSummary, scope: RunnerAuthScope): Promise<RunnerOutcome> {
    return runOverrideApiCase(this, caseObj, accountMeta, scope);
  }

  _runStandaloneApiCase(caseObj: RunnerCase, anonymous = false): Promise<RunnerOutcome> {
    return runStandaloneApiCase(this, caseObj, anonymous);
  }

  _runDirectApiLoginCase(caseObj: RunnerCase, accountMeta: RunnerAccountSummary | null): Promise<RunnerOutcome> {
    return runDirectApiLoginCase(this, caseObj, accountMeta);
  }

  _recoverApiSession(caseObj: RunnerCase, needsApiLogin: boolean, needsUiLogin: boolean): Promise<RunnerOutcome | null> {
    return recoverApiSession(this, caseObj, needsApiLogin, needsUiLogin);
  }

  _apiAuthDependencyFlags(caseId: string): { needsApiLogin: boolean; needsUiLogin: boolean; managedSession: boolean } {
    return apiAuthDependencyFlags(this, caseId);
  }

  _runManagedApiCase(caseObj: RunnerCase): Promise<RunnerOutcome> {
    return runManagedApiCase(this, caseObj);
  }

  _runApiCase(
    caseObj: RunnerCase,
    authMode: string,
    accountMeta: RunnerAccountSummary,
    scope: RunnerAuthScope | null,
  ): Promise<RunnerOutcome> {
    if (authMode === 'none') return this._runStandaloneApiCase(caseObj, true);
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      return this._runOverrideApiCase(caseObj, accountMeta, scope);
    }
    if (!this.apiOnly) this.stateVariables();
    if (caseObj.id === this.auth.api_case) return this._runDirectApiLoginCase(caseObj, accountMeta);
    if (!this.mixed && !projects.dependsOn(caseObj).length) return this._runStandaloneApiCase(caseObj, false);
    return this._runManagedApiCase(caseObj);
  }

  _isCandidateLocatorReady(
    driver: RunnerDriver,
    item: JsonRecord,
    ctx: unknown,
    actionName: string | undefined,
  ): Promise<boolean> {
    return isCandidateLocatorReady(driver, item, ctx, actionName);
  }

  _firstStepReadyOnLivePage(driver: RunnerDriver, flow: RunnerAutomation | null | undefined): Promise<boolean> {
    return firstStepReadyOnLivePage(driver, flow);
  }

  async _replayWithLoginReuse(
    driver: RunnerDriver,
    caseObj: RunnerCase,
    state: unknown,
    { entry = null, scope = null, signedIn = false, login = null, isReloginRetry = false }: UiLoginReuseOptions = {},
  ): Promise<RunnerOutcome> {
    const livePost = this._postLoginLive;
    this._postLoginLive = null;
    const firstFlow = Array.isArray(caseObj.extensions?.automation?.setup_cases) && caseObj.extensions.automation.setup_cases.length
      ? caseObj.extensions.automation.setup_cases[0]?.automation
      : caseObj.extensions?.automation;
    const firstStartUrl = firstFlow?.start_url ? this.absolute(String(ir.expand(firstFlow.start_url))) : (this.config.base_url || '');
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
      await this._dismissLoginTailModals(driver, tail, { skipFlow: firstFlow ?? null });
    }
    if (liveMatchesTarget && (await this._firstStepReadyOnLivePage(driver, firstFlow))) {
      keepPage = true;
    }
    let postEnterActions: RunnerActionStep[] | null = null;
    if (!keepPage && signedIn && login && !ui.entryActive(entry)) {
      const loginLanding = this.absolute(this._loginProbeUrl(login, firstStartUrl));
      if (tail.length && (sameUrl(firstStartUrl, loginLanding) || sameUrl(loginLanding, firstStartUrl, { ignoreQueryHash: true })) && !flowStartsWithAction(firstFlow, tail)) {
        postEnterActions = tail;
      }
    }
    return this.replay(caseObj, state, { entry, keepPage, postEnterActions, signedIn, login, isReloginRetry });
  }

  async _runOverrideUiCase(
    driver: RunnerDriver,
    caseObj: RunnerCase,
    accountMeta: RunnerAccountSummary,
    scope: RunnerAuthScope,
    entry: JsonRecord | null,
    signedIn: boolean,
    login: RunnerCase | null,
  ): Promise<RunnerOutcome> {
    const oid = String(accountMeta.account_id || '');
    if (!Object.hasOwn(this._overrideSessions, oid)) this._overrideSessions[oid] = {};
    const savedBucket = this._overrideSessions[oid] ?? (this._overrideSessions[oid] = {});
    if (signedIn && login && !this._overrideLoggedUi.has(oid)) {
      const extra = this._accountRuntimeVars(oid);
      ir.set_variables({ ...this.variables, ...extra, ...this.explicitInputs });
      const loginRes = await this.uiLogin(login, this.forceLogin, {
        saved: savedBucket, scope, updateDefaultClient: false,
      });
      if (loginRes.status !== 'Pass') {
        return blocked(`账号「${accountMeta.label ?? oid}」登录失败：${loginRes.reason || loginRes.status}`, 'session_expired');
      }
      this._overrideLoggedUi.add(oid);
    }
    const state = signedIn || this.environment?.login_required ? savedBucket.ui : null;
    return this._replayWithLoginReuse(driver, caseObj, state, { entry, scope, signedIn, login });
  }

  _buildMixedUiState(useState: RunnerStorageState | null | undefined): RunnerStorageState {
    const state: RunnerStorageState = this.flowState ?? useState ?? {};
    const cookies = buildMixedUiCookies(this.client);
    this._postLoginLive = null;
    return { ...state, origins: state.origins ?? [], cookies };
  }

  async _recoverExpiredUiCase(
    driver: RunnerDriver,
    caseObj: RunnerCase,
    login: RunnerCase,
    { entry, scope, signedIn, writeCommitted }: {
      entry: JsonRecord | null;
      scope: RunnerAuthScope | null;
      signedIn: boolean;
      writeCommitted: boolean;
    },
  ): Promise<RunnerOutcome> {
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

  async _syncMixedFlowClient(driver: RunnerDriver, outcome: RunnerOutcome): Promise<void> {
    if (!this.mixed || outcome.status !== 'Pass') return;
    this.flowState = await driver.storageState();
    await this.client.close();
    this.client = newApiClient(this.config, this.flowState);
  }

  _resolveUiInitialState(caseObj: RunnerCase, signedIn: boolean): RunnerStorageState | null | undefined {
    const baseState = signedIn || this.environment?.login_required ? this.saved?.ui : null;
    if (this.mixed && projects.dependsOn(caseObj).length) {
      return this._buildMixedUiState(baseState);
    }
    return baseState;
  }

  async _runUiCase(
    caseObj: RunnerCase,
    authMode: string,
    accountMeta: RunnerAccountSummary,
    scope: RunnerAuthScope | null,
  ): Promise<RunnerOutcome> {
    if (this.cancelRequested()) return cancelled();
    const caseId = caseObj.id;
    const entry = this._effectiveEntry(caseObj, authMode);
    if (caseId === this.auth.ui_case || caseObj.as_login || caseObj.extensions?.as_login) {
      return this.uiLogin(caseObj, this.forceLogin);
    }
    const driver = await this.browser();
    if (this.cancelRequested()) return cancelled();
    if (!driver) return blocked(this.driverError, 'environment');
    if (authMode === 'none') return this.replay(caseObj, null, { entry });
    const login = this.cases[this.auth.ui_case ?? ''] ?? null;
    const signedIn = Boolean(login) && needs(caseId, login?.id, this.cases);
    if (scope !== null && JSON.stringify(scope) !== JSON.stringify(this.sessionScope)) {
      return this._runOverrideUiCase(driver, caseObj, accountMeta, scope, entry, signedIn, login);
    }
    const useState = this._resolveUiInitialState(caseObj, signedIn);
    let outcome = await this._replayWithLoginReuse(driver, caseObj, useState, { entry, scope, signedIn, login });
    await this._syncMixedFlowClient(driver, outcome);
    if (outcome.category === 'session_expired' && signedIn && login && !this._reloggedCases.has(caseId) && !this.cancelRequested()) {
      this._reloggedCases.add(caseId);
      outcome = await this._recoverExpiredUiCase(driver, caseObj, login, {
        entry, scope, signedIn, writeCommitted: Boolean(outcome.write_committed),
      });
    }
    return outcome;
  }

  runOne(caseObj: RunnerCase): RunnerOutcome | Promise<RunnerOutcome> {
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
      ir.set_rand(`${String(this.rand)}${this.count}`);
      const accId = meta.account_id || '';
      const irVars = accId ? { ...this.variables, ...this._accountRuntimeVars(accId), ...this.explicitInputs } : this.variables;
      ir.set_variables(irVars);
      return caseObj.kind === 'api'
        ? this._runApiCase(caseObj, authMode, meta, scope)
        : this._runUiCase(caseObj, authMode, meta, scope);
    }, { seq: this.count }) as RunnerOutcome | Promise<RunnerOutcome>;
  }

  _loginProbeUrl(
    caseOrAutomation: RunnerCase | RunnerAutomation | null | undefined,
    targetStartUrl = '',
  ): string {
    return loginProbeUrl(this.config, caseOrAutomation, targetStartUrl);
  }

  stillSignedIn(login: RunnerCase, targetStartUrl = ''): Promise<boolean> {
    return checkStillSignedIn(this, this.driver, this.saved?.ui, login, targetStartUrl);
  }
}
