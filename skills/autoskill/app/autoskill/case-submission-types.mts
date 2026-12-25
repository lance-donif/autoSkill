// Shared strict types and safe narrowing helpers for case-submission submodules.

export type JsonRecord = Record<string, unknown>;

export interface LocatorTarget {
  by: string;
  value?: string;
  role?: string;
  name?: string;
  [key: string]: unknown;
}

export interface DesignBinding extends JsonRecord {
  design_id?: string;
  design_version?: unknown;
  design_hash?: string;
  feature_id?: string;
  scenario_id?: string;
  case_id?: string;
  task_id?: string;
  project_id?: string;
}

export interface EnsureReadyRecord extends JsonRecord {
  publish_actions?: JsonRecord[];
  restock_actions?: JsonRecord[];
}

export interface AutomationRecord extends JsonRecord {
  start_url?: string;
  actions?: JsonRecord[];
  assertions?: JsonRecord[];
  setup_cases?: unknown[];
  ensure_ready?: EnsureReadyRecord;
}

export interface TestCaseDocumentSource extends JsonRecord {
  kind?: string;
  case_id?: string;
  file?: string;
}

export interface TestCaseDocument extends JsonRecord {
  source?: TestCaseDocumentSource;
  feature_id?: string;
  scenario_id?: string;
}

export interface CaseExtensions extends JsonRecord {
  automation?: AutomationRecord;
  flow?: unknown;
  extract?: JsonRecord | null;
  postconditions?: string[];
  internal_id?: string;
  category?: string;
  covers?: string[];
  boundary_ids?: string[];
  equivalence_ids?: string[];
  requirement_ids?: string[];
  update_reason?: string;
  design_binding?: DesignBinding;
  crud?: unknown;
  execution?: JsonRecord;
  recording_result?: { status: string; reason: string };
  test_case_document?: TestCaseDocument;
  depends_on?: string[];
  anchor_node_id?: string;
  case_key?: string;
}

export interface CaseRecord extends JsonRecord {
  id: string;
  kind: string;
  title: string;
  module?: string;
  priority?: string;
  preconditions?: string;
  steps?: string[];
  expected?: string;
  test_data?: unknown;
  tags?: string[];
  risk?: string;
  revision?: number;
  status?: string;
  active?: boolean;
  requirement_ids?: string[];
  depends_on?: string[];
  covers?: string[];
  method?: string;
  path?: string;
  params?: unknown;
  json?: unknown;
  form?: unknown;
  headers?: unknown;
  assertions?: unknown;
  extensions: CaseExtensions;
}

export interface CaseAuth extends JsonRecord {
  ui_case?: string | null;
  api_case?: string | null;
}

export interface FrozenDesign {
  project_id: string;
  task_id: string;
  design_version: unknown;
  design_hash: string;
  active_case_id: string | null;
  cases: JsonRecord[];
  scenarios: JsonRecord[];
}

export interface PlanCaseRow extends JsonRecord {
  id?: string;
  title?: string;
  status?: string;
  covers?: string[];
}

export interface PlanSheet extends JsonRecord {
  project?: string;
  excel?: string;
  task_id?: string;
  draft_task_id?: string;
  design_version?: unknown;
  design_hash?: string;
  cases?: PlanCaseRow[];
}

export interface PlanLike {
  show?: (opts: JsonRecord) => PlanSheet | null;
  useFolder?: <T>(folder: string, fn: () => T) => T;
  sync?: (opts: JsonRecord) => unknown;
  resolveProjectPlanFolder?: (projectId: string, opts: JsonRecord) => string | null;
  projectProgress?: (projectId: string, opts: JsonRecord) => unknown;
  bindExecutionBatch?: (
    items: Array<{ planCase: string; candidateCase: CaseRecord }>,
    projectId: string,
    opts: JsonRecord,
  ) => unknown;
  bindExecution?: (
    planCase: string,
    projectId: string,
    candidateCase: CaseRecord,
    extra: null,
    opts: JsonRecord,
  ) => unknown;
}

export interface PlanExecRegistration extends JsonRecord {
  task_id?: string;
  folder?: string;
}

export interface PlanExecLike {
  registered?: (projectId: string, sessionId: string, opts: JsonRecord) => [PlanExecRegistration | null, PlanExecRegistration[] | null];
}

export interface LoadedPlan {
  sheet: PlanSheet | null;
  plan: PlanLike;
  planExec: PlanExecLike;
  error: string | null;
}

export interface RunnerLike {
  planFolder?: (path: string) => string;
  processAlive?: (pid: number) => boolean;
  parallelLimit?: () => number;
  execute?: (runId: string) => Promise<unknown>;
  spawn?: (runId: string) => Promise<number | null>;
  recoverRuns?: () => Promise<unknown>;
  publicRun?: (row: unknown) => unknown;
}

export interface CliLike {
  runSummary?: (run: unknown, opts: { brief?: boolean }) => RunSummary;
  run_summary?: (run: unknown, opts: { brief?: boolean }) => RunSummary;
}

export interface CandidateEntry {
  case: CaseRecord;
  action: string;
  auto_allocated: boolean;
  explicit_design_case: boolean;
  plan_case: string | null;
  plan_folder_path: string | null;
  design_note: string | null;
}

export interface PublicationState extends JsonRecord {
  complete?: boolean;
  status?: string;
  published_ids?: string[];
  unpublished?: JsonRecord;
}

export interface TaskBatch extends JsonRecord {
  id?: string;
  run_ids?: string[];
  publication?: PublicationState | null;
}

export interface CandidateTaskSource extends JsonRecord {
  action?: string;
  payload_hash?: string;
  case_id?: string;
  case_ids?: string[];
  submission_id?: string;
  update_reason?: string;
}

export interface CandidateTask extends JsonRecord {
  id: string;
  project_id?: string;
  status?: string;
  superseded_by?: string;
  source?: CandidateTaskSource;
  cases?: CaseRecord[];
  batches?: TaskBatch[];
}

export interface RunRow extends JsonRecord {
  id: string;
  status: string;
  family?: string;
  project_id?: string;
  account_lock_key?: string;
  reason?: string;
  created_at?: string;
}

export interface FailedCaseItem extends JsonRecord {
  case_id?: string;
  category?: string;
  reason?: string;
  actual?: unknown;
  prerequisite?: unknown;
}

export interface RunSummary extends JsonRecord {
  id?: string | null;
  status?: string;
  reason?: string;
  failed_cases?: FailedCaseItem[];
}

export interface WaitDiagnostic extends JsonRecord {
  run_id?: string | null;
  case_id?: string;
  category: string;
  non_product_issue: boolean;
  reason: string;
  actual?: unknown;
  hint: string;
}

export interface PreflightWarning {
  case_id: string;
  code: string;
  message: string;
}

export interface QueuedRunState {
  candidate_id?: string;
  batch_id?: string;
  run_id?: string | null;
  run_ids?: string[];
  publication?: PublicationState | null;
  worker_status?: string;
}

export interface CodedError extends Error {
  code?: string;
  existing_case_id?: string;
  case_key?: string;
  next_action?: JsonRecord;
}

export interface ParsedSubmitItem {
  item: JsonRecord;
  title: string;
  kind: 'ui' | 'api';
  planCase: string | null;
  updateCaseId: string | null;
  updateExpected: boolean;
  upsert?: boolean;
}

export function asErrorWithMessage(error: unknown): { message: string; code?: string } {
  if (error instanceof Error) {
    const coded = error as CodedError;
    return { message: error.message, code: coded.code };
  }
  if (error && typeof error === 'object') {
    const rec = error as JsonRecord;
    return {
      message: typeof rec.message === 'string' ? rec.message : String(error),
      code: typeof rec.code === 'string' ? rec.code : undefined,
    };
  }
  return { message: String(error ?? '') };
}

export function makeCodedError(
  code: string,
  message: string,
  extra?: { existing_case_id?: string; case_key?: string; next_action?: JsonRecord },
): CodedError {
  const err = new Error(message) as CodedError;
  err.code = code;
  if (extra?.existing_case_id) err.existing_case_id = extra.existing_case_id;
  if (extra?.case_key) err.case_key = extra.case_key;
  if (extra?.next_action) err.next_action = extra.next_action;
  return err;
}

export function asString(value: unknown, fallback = ''): string {
  return value === null || value === undefined ? fallback : String(value);
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? '')).filter(Boolean) : [];
}

export function getRec(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}
