// Shared strict types for runner-* submodules (erasable syntax only, zero `any`).

import type { ChildProcess } from 'node:child_process';

export type JsonRecord = Record<string, unknown>;

export interface DbStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { changes?: number };
}

export interface DbConnection {
  prepare(sql: string): DbStatement;
}

export interface RunnerErrorLike {
  name?: string;
  message?: string;
  stack?: string;
  code?: string;
}

export interface RunnerAccountSummary extends JsonRecord {
  account_id?: string;
  label?: string;
  username?: string;
  platform_id?: string;
  platform_name?: string;
  environment_key?: string;
  environment_name?: string;
  mode?: string;
}

export interface RunnerEnvMeta extends JsonRecord {
  id: string;
  name: string;
  base_url: string;
}

export interface RunnerEnvironment extends JsonRecord {
  id?: string;
  name?: string;
  platform_id?: string;
  login_required?: boolean;
  entry?: JsonRecord | null;
  variables?: JsonRecord;
}

export interface RunnerAccountCredentials extends JsonRecord {
  username?: string;
  password?: string;
  variables?: JsonRecord;
}

export interface RunnerAuthConfig extends JsonRecord {
  ui_case?: string;
  ui_login_case?: string;
  api_case?: string;
  api_check_case?: string;
  state_variables?: Record<string, { name?: string } | undefined>;
}

export interface RunnerLocator extends JsonRecord {
  by: string;
  value?: unknown;
  context?: unknown;
  nth?: number;
}

export interface RunnerActionStep extends JsonRecord {
  action?: string;
  value?: unknown;
  assertion?: string;
  expected?: unknown;
  expect?: JsonRecord;
  locators?: RunnerLocator[];
  destination?: RunnerLocator[];
  context?: unknown;
  frame_url?: unknown;
  to?: unknown;
  recording_result?: { actual?: unknown };
}

export interface RunnerAutomation extends JsonRecord {
  start_url?: string;
  landed_url?: string;
  actions?: RunnerActionStep[];
  assertions?: RunnerActionStep[];
  setup_cases?: Array<{ automation?: RunnerAutomation } & JsonRecord>;
}

export interface RunnerCaseExtensions extends JsonRecord {
  automation?: RunnerAutomation;
  postconditions?: string[];
  extract?: Record<string, unknown>;
  oracle?: { source?: string };
  functional_design?: { state?: string };
  auth_override?: { mode?: string; account_id?: string };
  auth?: { mode?: string };
  account_id?: string;
  entry?: JsonRecord | null;
  no_login?: boolean;
  as_login?: boolean;
  login_landing_path?: string;
  nav_prefix?: { prefix_length?: number };
  design_version?: unknown;
  design_binding?: { design_version?: unknown };
  test_case_document?: { source?: { design_version?: unknown } };
}

export interface RunnerCase extends JsonRecord {
  id: string;
  title?: string;
  kind?: string;
  lifecycle?: string;
  risk?: string;
  revision?: number;
  design_version?: unknown;
  as_login?: boolean;
  depends_on?: string[];
  assertions?: JsonRecord | unknown[];
  expect?: JsonRecord | unknown[];
  extensions?: RunnerCaseExtensions;
}

export interface RunnerStepRecord extends JsonRecord {
  index?: number;
  action_index?: number;
  text?: string;
  status?: string;
  ms?: number;
  entry?: unknown;
  healing?: unknown;
}

export interface RunnerAssertionRow extends JsonRecord {
  name?: string;
  expected?: unknown;
  actual?: unknown;
  passed?: boolean | null;
  scope?: string;
  screenshot?: string;
  _from_action_expect?: boolean;
}

export interface RunnerActionEvidence extends JsonRecord {
  expect_kind?: unknown;
  verified?: boolean;
}

export interface RunnerHttpResponse extends JsonRecord {
  status?: number;
  url?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
  body_truncated?: boolean;
}

export interface RunnerExecutionBlocker extends JsonRecord {
  category?: string;
}

export interface RunnerOutcome extends JsonRecord {
  status: string;
  target_started?: boolean;
  reason?: string;
  category?: string;
  actual?: string;
  assertions?: RunnerAssertionRow[];
  steps?: RunnerStepRecord[];
  action_evidence?: RunnerActionEvidence[];
  duration_ms?: number;
  request?: unknown;
  response?: RunnerHttpResponse;
  screenshots?: string[];
  screenshot_warnings?: Array<{ path: string; operation: string; error: string }>;
  reused?: boolean;
  relogin?: boolean;
  write_deduplicated?: boolean;
  write_committed?: boolean;
  cold_replay?: boolean;
  actions_total?: number;
  actions_verified?: number;
  assertions_total?: number;
  business_status?: string;
  business_verified?: boolean;
  verification?: string;
  execution_status?: string;
  execution_only_pass?: boolean;
  execution_blocker?: RunnerExecutionBlocker;
  performance_status?: string;
  performance_assertions?: RunnerAssertionRow[];
  last_attempt_status?: string;
  postcondition_source?: RunnerOutcome | null;
  postcondition_results?: RunnerPostconditionRow[];
  setup_cases?: RunnerOutcome[];
  extracted?: string[];
  attempts?: RunnerAttemptRef[];
  healing_actions?: RunnerHealingAction[];
}

export interface RunnerHealingAction extends JsonRecord {
  kind?: string;
  setup_case_id?: string;
  step_index?: number;
  scope?: string;
  selected_index?: number;
  promoted_locator?: RunnerLocator;
}

export interface RunnerVerificationResult extends JsonRecord {
  execution_only_pass?: boolean;
  verification: string;
  business_status: string;
  business_verified: boolean;
  execution_status: string;
  performance_status: string;
  performance_assertions: RunnerAssertionRow[];
}

export interface RunnerPostconditionRow extends JsonRecord {
  case_id: string;
  status?: string;
  detail?: string | JsonRecord;
}

export interface RunnerAttemptRef extends JsonRecord {
  id: string;
  path: string;
  sha256: string;
  case_id: string;
  kind: string;
  status: string;
  business_status?: string;
}

export interface RunnerAttemptEntry {
  ref: RunnerAttemptRef;
  outcome: RunnerOutcome;
}

export interface RunnerAttemptReceipt extends JsonRecord {
  schema_version: number;
  id: string;
  run_id: string;
  case_id: string;
  input_hash: string;
  case_content_hash: string;
  case_scope_hash: string;
  kind: string;
  started_at: string;
  finished_at?: string;
  state: string;
  target_started?: boolean;
  outcome: RunnerOutcome | null;
  artifacts?: Array<{ path: string; sha256: string }>;
}

export interface RunnerStorageOrigin {
  localStorage?: Array<{ name: string; value: unknown }>;
}

export interface RunnerCookieSeed {
  domain?: string;
  name: string;
  value: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: number;
  sameSite?: string;
}

export interface RunnerStorageState extends JsonRecord {
  origins?: RunnerStorageOrigin[];
  cookies?: RunnerCookieSeed[];
}

export interface RunnerSavedSession extends JsonRecord {
  ui?: RunnerStorageState | null;
  variables?: JsonRecord;
}

export interface RunnerRegressionItem extends JsonRecord {
  layer?: unknown;
  execution_strategy?: unknown;
}

export interface RunnerRegressionSchedule extends JsonRecord {
  ordered_all_ids?: string[];
  by_case_id?: Record<string, RunnerRegressionItem | undefined>;
}

export interface RunnerConfig extends JsonRecord {
  base_url?: string;
  timeout_seconds?: number;
  _execution_runtime?: Record<string, string | null>;
  _environment?: { variables?: JsonRecord };
}

export interface RunnerManifest extends JsonRecord {
  selected: string[];
  cases: Record<string, RunnerCase>;
  case_hashes: Record<string, string>;
  scope_hashes: Record<string, string>;
  config: RunnerConfig;
  engine: { runtime?: Record<string, { path: string } | null | undefined> };
  auth: RunnerAuthConfig;
  environment?: RunnerEnvironment | null;
  account?: RunnerAccountSummary | null;
  platform?: JsonRecord | null;
  _account_credentials?: Record<string, RunnerAccountCredentials>;
  override_accounts?: Record<string, RunnerAccountSummary>;
  api_only?: boolean;
  mixed?: boolean;
  saved_session?: RunnerSavedSession;
  override_sessions?: Record<string, RunnerSavedSession>;
  inputs?: JsonRecord;
  variables: JsonRecord;
  credentials?: unknown;
  design_version?: unknown;
  repetition_index?: number;
  regression_schedule?: RunnerRegressionSchedule;
}

export interface RunnerRecord extends JsonRecord {
  id: string;
  batch_id?: string | null;
  project_id: string;
  engine: string;
  trigger?: string;
  task_id?: string | null;
  status: string;
  case_ids?: string[] | string;
  total?: number;
  created_at?: string;
  headed?: number | boolean;
  force_login?: number | boolean;
  session_id?: string | null;
  family?: string;
  plan_path?: string;
  input_manifest?: string;
  input_hash?: string;
  cancel?: number | boolean;
  delete_requested?: number | boolean;
  deleted?: boolean;
  pid?: number | null;
  claim_token?: string;
  owner_identity?: string;
  environment_id?: string;
  environment_name?: string;
  account_id?: string;
  account_label?: string;
  account_lock_key?: string;
  publication?: { complete?: boolean } & JsonRecord;
  publication_error?: string;
  test_report?: JsonRecord;
  state?: unknown;
}

export interface RunnerCounts extends JsonRecord {
  done: number;
  passed: number;
  failed: number;
  blocked: number;
}

export interface RunnerPooledSlot {
  busy?: boolean;
  lastUsed?: number;
  handles?: Array<{ unref?: () => void }>;
}

export interface RunnerBrowserProcess {
  exitCode?: number | null;
  signalCode?: string | null;
  kill: (signal: NodeJS.Signals) => boolean;
  once: (event: 'exit', listener: (...args: unknown[]) => void) => unknown;
}

export interface RunnerPageLike {
  on?: (event: string, listener: (resp: RunnerNetworkResponseLike) => void) => void;
  off?: (event: string, listener: (resp: RunnerNetworkResponseLike) => void) => void;
}

export interface RunnerNetworkResponseLike {
  status: () => number;
  url: () => string;
  request: () => { method: () => string };
}

export interface RunnerDriver {
  isPooledBrowser?: boolean;
  _pooledSlot?: RunnerPooledSlot | null;
  browser?: {
    process?: () => RunnerBrowserProcess | null;
    close: () => Promise<unknown>;
  } | null;
  page?: RunnerPageLike | null;
  cancel_requested?: () => boolean;
  close: () => Promise<unknown>;
  reset: (state: unknown, options?: { targetUrl?: string | null }) => Promise<unknown>;
  goto: (url: string | null) => Promise<unknown>;
  url?: () => string | Promise<string>;
  count: (loc: unknown) => Promise<number>;
  read: (loc: unknown, attr: string) => Promise<unknown>;
  act: (loc: unknown, action: string, value: unknown) => Promise<unknown>;
  storageState: () => Promise<RunnerStorageState>;
  createContextWorker?: () => RunnerDriver;
}

export interface RunnerCookieLike {
  key: string;
  value: string;
  path?: string;
  domain?: string;
  hostOnly?: boolean;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: string;
  sameSite?: string;
}

export interface RunnerApiClient {
  close: () => Promise<unknown>;
  jar: {
    store: {
      getAllCookiesSync?: () => RunnerCookieLike[];
    };
    setCookieSync: (cookie: RunnerCookieLike, url: string) => void;
    serializeSync: () => { cookies: RunnerCookieLike[] };
  };
}

export interface RunnerTaskStateMod {
  run?: (run: RunnerRecord) => unknown;
  caseOutcome?: (row: RunnerPostconditionRow, detail: JsonRecord, options?: { evidenceValid?: boolean }) => string;
  case_outcome?: (row: RunnerPostconditionRow, detail: JsonRecord, options?: { evidenceValid?: boolean }) => string;
}

export interface RunnerPlanMod {
  captureLinkedExecution?: (prepared: RunnerRecord, manifest: RunnerManifest) => unknown;
  capture_linked_execution?: (prepared: RunnerRecord, manifest: RunnerManifest) => unknown;
  sync?: (options: { quiet?: boolean; folder?: string; runId?: string; run_id?: string }) => unknown;
}

export interface RunnerTaskReportsMod {
  forRun?: (runId: string) => JsonRecord;
  for_run?: (runId: string) => JsonRecord;
}

export interface RunnerLoadTestingMod {
  executeClaimed: (run: RunnerRecord) => Promise<RunnerRecord | null>;
}

export interface RunnerPrepareOptions {
  trigger?: string;
  taskId?: string | null;
  batchId?: string | null;
  headed?: boolean | null;
  forceLogin?: boolean;
  sessionId?: string | null;
  candidateCases?: unknown;
  planPath?: string | null;
  candidateAuth?: unknown;
  apiOnly?: boolean;
  uiOnly?: boolean;
  mixed?: boolean;
  inputs?: JsonRecord | null;
  environmentId?: string | null;
  accountId?: string | null;
  strictVariables?: boolean;
  useActiveContext?: boolean;
  regression?: unknown;
  repetitionIndex?: number;
  repetitionTotal?: number;
  designVersion?: unknown;
  planMod?: RunnerPlanMod | null;
  taskStateMod?: RunnerTaskStateMod | null;
}

export interface RunnerExecuteOptions {
  claimToken?: string | null;
  taskReportsMod?: RunnerTaskReportsMod | null;
  taskStateMod?: RunnerTaskStateMod | null;
  loadTestingMod?: RunnerLoadTestingMod | null;
  planMod?: RunnerPlanMod | null;
}

export interface RunnerSpawnOptions {
  taskReportsMod?: RunnerTaskReportsMod | null;
  planMod?: RunnerPlanMod | null;
}

export type RunnerAuthScope = [string, string, string];
export type RunnerPlanEntry = [string, boolean];

export interface RunnerLivePostLogin {
  url: string;
  scopeKey: string;
}

export interface RunnerNavPrefixInfo {
  groupKey: string;
  prefixHash: string;
  prefixLength: number;
  startUrl: string;
  authKey: string;
}

export interface RunnerParallelGroup {
  groupKey: string;
  prefixLength: number;
  entries: RunnerPlanEntry[];
}

export interface RunnerActiveSession {
  abortActiveIo: () => void;
}

export type RunnerChildMap = Map<number, ChildProcess>;
export type RunnerActiveSessionMap = Map<string, RunnerActiveSession>;

export interface RunnerSessionLike {
  run: RunnerRecord;
  pid: string;
  frozenManifest: RunnerManifest;
  manifest: RunnerManifest;
  config: RunnerConfig;
  cases: Record<string, RunnerCase>;
  auth: RunnerAuthConfig;
  environment: RunnerEnvironment | null;
  account: RunnerAccountSummary | null;
  saved: RunnerSavedSession;
  caseContexts: Map<string, [RunnerEnvMeta, JsonRecord]>;
  browser: () => Promise<RunnerDriver | null>;
  shot: (caseId: string) => string;
  absolute: (url: string) => string;
  attempt: (caseObj: RunnerCase, kind: string, invoke: (attemptId: string) => Promise<RunnerOutcome> | RunnerOutcome) => Promise<RunnerOutcome>;
  summarize: (caseObj: RunnerCase, outcome: RunnerOutcome) => Promise<RunnerOutcome>;
  runOne: (caseObj: RunnerCase) => Promise<RunnerOutcome> | RunnerOutcome;
  _resetDriver: (driver: RunnerDriver, state: unknown, automation?: RunnerAutomation | null) => Promise<void>;
  _loginProbeUrl: (caseOrAutomation: RunnerCase | RunnerAutomation | null | undefined, targetStartUrl?: string) => string;
}

export function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

export function asErrorLike(error: unknown): RunnerErrorLike {
  return error && typeof error === 'object'
    ? error as RunnerErrorLike
    : {};
}
