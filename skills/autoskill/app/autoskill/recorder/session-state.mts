// Shared state, types, error helpers, scope guards, and secret helpers for recording sessions.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dataRefs from '../data-refs.mts';
import * as executionInputs from '../execution-inputs.mts';
import { shortSha256 } from '../files.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as secrets from '../secrets.mts';
import * as taskContext from '../task-context.mts';
import * as agent from './agent.mts';
import { sameOriginOrHttpsUpgrade } from './navigation.mts';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS: string = readFileSync(join(THIS_DIR, '..', 'replay', 'dom.js'), 'utf-8');
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const TARGETED = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'select']);
export const DENIED = new Set([
  'install', 'upgrade', 'update', 'doctor', 'skills', 'connect', 'dashboard', 'auth', 'state', 'cookies',
  'storage', 'network', 'close', 'record', 'flow', 'mcp', 'chat', 'batch', 'pdf', 'download',
]);
export const DENIED_FLAGS = new Set([
  '--provider', '-p', '--proxy', '--cdp', '--auto-connect', '--config', '--executable-path', '--args',
  '--allowed-domains', '--state', '--profile', '--session', '--headers', '--extension', '--init-script',
  '--restore', '--capture', '--namespace', '--engine',
]);
export const ROLE_SHORTHANDS = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);
export const PAGE_STATE_JS = "JSON.stringify({url: String(location.href || ''), state: document.readyState || '', password: !!document.querySelector('input[type=password]')})";
export const MEDIA_OR_STRUCTURED_TAGS = new Set(['img', 'svg', 'canvas', 'pre', 'figure', 'table', 'picture', 'video']);
export const AS_LOGIN_STEP_BUDGET = 12;
export const MAX_WAIT_READY_SECONDS = 12;
export const INTERACTIVE_QUIET_SETTLE_MS = 1500;

export type JsonRecord = Record<string, unknown>;

export interface LocatorDef {
  by: string;
  value?: string;
  role?: string;
  name?: string | null;
  nth?: number;
  unique?: boolean;
  anchor?: LocatorDef;
  xpath_anchor?: unknown;
  context?: ContextSegment[];
  [key: string]: unknown;
}

export interface ContextSegment {
  kind: string;
  locators: LocatorDef[];
  frame_url?: string;
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RefEntry {
  role?: string;
  name?: string;
  selector?: string;
  in_global_nav?: boolean;
  constraints?: unknown;
  locators?: LocatorDef[];
  context?: ContextSegment[];
  [key: string]: unknown;
}

export interface TabInfo {
  id: string;
  active: boolean;
  url: string;
  title: string;
}

export interface TabChangeOpenedItem {
  id: string;
  url: string;
}

export interface TabChange {
  opened: TabChangeOpenedItem[];
  closed: string[];
  active: string;
}

export interface CandidateHubItem {
  text: string;
  url: string;
  target: string;
}

export interface CandidateHub {
  url: string;
  norm_url: string;
  candidates: CandidateHubItem[];
}

export interface LastProbe {
  url: string;
  matched: boolean;
  misses: string[];
}

export interface LastScreenshot {
  sha256: string;
  url: string;
  frame_url: string;
}

export interface SetupResultItem {
  case_id?: string;
  revision?: number;
  content_hash?: string;
  status?: string;
  reason?: string;
}

export interface RecordingStep {
  action?: string;
  assertion?: string;
  op?: string;
  turn_id?: string;
  url?: string;
  tab?: string;
  active?: string;
  tabs?: TabChange;
  locators?: LocatorDef[];
  context?: ContextSegment[];
  value?: string;
  key?: string;
  key_target?: string;
  focus_hint?: unknown;
  image?: LocatorDef[];
  files?: string[];
  response?: string;
  prompt_text?: string;
  expected?: unknown;
  summary_target?: unknown;
  expression?: string;
  value_kind?: string;
  pagination?: unknown;
  variables_targets?: unknown;
  variables?: unknown;
  tolerance?: unknown;
  attribute?: string;
  timeout_seconds?: unknown;
  stable_for_seconds?: number;
  mode?: string;
  transition_from?: unknown;
  oracle?: { source: string; declared_at: string };
  recording_result?: { passed?: boolean; observed_at?: string; [key: string]: unknown };
  passed?: boolean;
  selector?: string;
  target?: string;
  expect?: unknown;
  [key: string]: unknown;
}

export interface PlannedCaseRow {
  id: string;
  title?: string;
  description?: string;
  preconditions?: unknown;
  steps?: unknown;
  expected?: unknown;
  module?: string;
  priority?: unknown;
  author?: unknown;
  remarks?: unknown;
  prefix?: unknown;
  requirement_ids?: unknown;
  business_path?: unknown;
  biz_path?: unknown;
  source?: unknown;
  covers?: unknown[];
  [key: string]: unknown;
}

export interface PlanSnapshot {
  task_id?: unknown;
  draft_task_id?: unknown;
  design_version?: unknown;
  design_hash?: string;
  excel?: unknown;
  project?: string;
  cases: PlannedCaseRow[];
  [key: string]: unknown;
}

export interface TestCaseDocument {
  module?: string;
  description?: string;
  preconditions?: unknown;
  steps?: unknown;
  expected?: unknown;
  priority?: unknown;
  author?: unknown;
  remarks?: unknown;
  prefix?: unknown;
  requirement_ids?: unknown;
  business_path?: unknown;
  source?: {
    kind: string;
    file?: unknown;
    case_id?: string;
    task_id?: unknown;
    business_row_hash?: unknown;
    design_hash?: unknown;
    design_version?: unknown;
    hash_scope?: string;
    upstream?: unknown;
    design_sha256?: string;
  };
  [key: string]: unknown;
}

export interface RecordingBuiltins {
  timestamp: string;
  timestamp_ms: string;
  random: string;
  uuid: string;
  run_seq: string;
  [key: string]: string;
}

export interface NetworkEvidence {
  available?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface RecordingState {
  project_id: string;
  session_id?: string | number | null;
  started_at?: string;
  start_url?: string;
  steps: RecordingStep[];
  refs: Record<string, RefEntry>;
  secrets?: string[];
  used_login?: boolean;
  as_login?: boolean;
  explore?: boolean;
  explicit_headed?: boolean;
  explicit_url?: boolean;
  setup_cases?: Array<{ case_id?: string; revision?: unknown; content_hash?: unknown; automation?: JsonRecord }>;
  setup_status?: string;
  setup_evidence?: string;
  setup_results?: SetupResultItem[];
  rand?: string;
  builtins?: Record<string, unknown>;
  plan_at_start?: PlanSnapshot | null;
  headed?: boolean;
  deep?: boolean;
  context?: ContextSegment[];
  exposed_refs?: unknown;
  tab_map?: Record<string, string>;
  live_tabs?: string[];
  active_tab?: string;
  next_tab?: number;
  tab_info?: TabInfo[];
  last_probe?: LastProbe;
  last_screenshot?: LastScreenshot;
  unmet_probes?: Record<string, string[]>;
  visited_urls?: string[];
  candidate_hubs?: CandidateHub[];
  approved_entry?: string | null;
  network_capture?: unknown;
  network_evidence?: NetworkEvidence | null;
  verification_screenshots?: Array<Record<string, unknown>>;
  planned_case?: string;
  plan_case_id?: string;
  design_version?: unknown;
  design_hash?: string | null;
  row_design_hash?: string | null;
  planned_title?: string;
  planned_expected?: string;
  planned_covers?: unknown[];
  test_case_document?: TestCaseDocument;
  workflow_binding?: { plan_case_id?: string };
  turn?: unknown;
  login_landing_path?: string;
  [key: string]: unknown;
}

export interface PageStateResult {
  url: string;
  state: string;
  password: boolean;
  slow?: boolean;
  seconds?: number;
}

export interface SnapshotMeta {
  partial?: boolean;
  full?: boolean;
  total_lines?: unknown;
  matched_count?: unknown;
  grep?: unknown;
  offset?: unknown;
  limit?: unknown;
  has_more?: unknown;
  next_offset?: unknown;
  [key: string]: unknown;
}

export interface ParsedSnapshotArgs {
  argv: string[];
  interactive: boolean;
  compact: boolean;
  urls: boolean;
  delta: boolean;
  full: boolean;
  partial: boolean;
  depth: number | null;
  selector: string | null;
  grep: string | null;
  context: number;
  offset: number | null;
  limit: number | null;
}

export interface TargetSpec {
  locator?: LocatorDef;
  framePath?: ContextSegment[];
  preferTop?: boolean;
  isFrameRef?: boolean;
  only?: boolean;
  ref?: {
    role?: string;
    name?: string;
    box: BoundingBox | null;
    strictBox?: boolean;
  };
  [key: string]: unknown;
}

export interface ResolvedTarget {
  tag?: string;
  role?: string;
  name?: string;
  href?: string;
  editable?: boolean;
  checkable?: boolean;
  locators: LocatorDef[];
  context?: ContextSegment[];
  [key: string]: unknown;
}

export interface RecordErrorOptions {
  code?: string;
  details?: JsonRecord | null;
}

export class RecordError extends Error {
  code: string;
  details: JsonRecord;

  constructor(message: string, { code = 'validation_error', details = null }: RecordErrorOptions = {}) {
    super(message);
    this.name = 'RecordError';
    this.code = code;
    this.details = details ?? {};
  }
}

export interface CallBrowserOptions {
  stdinText?: string;
  check?: boolean;
  timeout?: number;
  launch?: unknown;
  [key: string]: unknown;
}

export interface BrowserReply {
  tabs?: Array<{ tabId: string; active?: boolean; url?: string; title?: string }>;
  result?: unknown;
  url?: string;
  title?: string;
  box?: BoundingBox | null;
  state_diff?: JsonRecord;
  snapshot?: unknown;
  refs?: Record<string, RefEntry>;
  removedRefs?: unknown[];
  removed_refs?: unknown[];
  unchanged?: boolean;
  partial?: boolean;
  full?: boolean;
  delta?: unknown;
  treeChange?: unknown;
  origin?: string;
  [key: string]: unknown;
}

export interface ProjectConfig {
  base_url: string;
  allowed_origins: string[];
  page_load_seconds?: number;
  timeout_seconds?: number;
  [key: string]: unknown;
}

export function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function errorCode(err: unknown): string | undefined {
  if (isRecord(err) && typeof err.code === 'string') return err.code;
  return undefined;
}

export function errorName(err: unknown): string | undefined {
  if (err instanceof Error) return err.name;
  if (isRecord(err) && typeof err.name === 'string') return err.name;
  return undefined;
}

export function errorDetails(err: unknown): JsonRecord | undefined {
  if (isRecord(err) && isRecord(err.details)) return err.details;
  return undefined;
}

export function errorOccludedBy(err: unknown): string | undefined {
  if (isRecord(err) && typeof err.occluded_by === 'string' && err.occluded_by) return err.occluded_by;
  return undefined;
}

export function callBrowser(
  browserSession: string | null | undefined,
  args: string[],
  opts: CallBrowserOptions = {},
  { useAsync = false }: { useAsync?: boolean } = {},
): BrowserReply | null | Promise<BrowserReply | null> {
  const sess = browserSession || sessionName();
  const agentOpts = opts as Parameters<typeof agent.call>[2];
  if (useAsync && typeof agent.callAsync === 'function') {
    return agent.callAsync(sess, args, agentOpts) as Promise<BrowserReply | null>;
  }
  return agent.call(sess, args, agentOpts) as BrowserReply | null;
}

export function sessionName(): string {
  const identityValue = taskContext.sessionId();
  if (identityValue === null || identityValue === undefined) {
    return `autoskill-${createHash('sha1').update(paths.workspace().toLowerCase(), 'utf-8').digest('hex').slice(0, 10)}`;
  }
  const value = Buffer.from(JSON.stringify([paths.workspace(), identityValue]), 'utf-8');
  return `autoskill-${shortSha256(value, 20)}`;
}

export function recordingDir(): string {
  let folder = paths.localPath();
  if (taskContext.sessionId() !== null && taskContext.sessionId() !== undefined) {
    folder = join(folder, 'recordings', taskContext.sessionKey());
  }
  mkdirSync(folder, { recursive: true });
  return folder;
}

export const recFile = (): string => join(recordingDir(), 'recording.json');

export function unlinkIfPresent(file: string): void {
  try {
    unlinkSync(file);
  } catch (err: unknown) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
}

export function current(required: true): RecordingState;
export function current(required?: false): RecordingState | null;
export function current(required: boolean): RecordingState | null;
export function current(required = true): RecordingState | null {
  const file = recFile();
  if (existsSync(file)) {
    const rec = JSON.parse(readFileSync(file, 'utf-8')) as RecordingState;
    if (required && (rec.setup_status ?? 'ready') !== 'ready') {
      throw new RecordError('录制尚未就绪。请用 record status 核对前置回执和现场后再处理');
    }
    ir.set_rand(rec.rand ?? '');
    if (rec.builtins && typeof rec.builtins === 'object') {
      ir.set_variables(rec.builtins);
    }
    return rec;
  }
  if (required) throw new RecordError('当前没有进行中的录制；先运行 autoskill record start <项目>');
  return null;
}

export const saveRec = (rec: RecordingState): void => {
  executionInputs.writeJson(recFile(), rec);
};

export function retainScreenshot(target: string, proof: JsonRecord): void {
  const rec = current(true);
  const evidence: JsonRecord = {};
  for (const key of ['reference', 'sha256', 'width', 'height', 'doc']) evidence[key] = proof[key];
  if (!rec.verification_screenshots) rec.verification_screenshots = [];
  rec.verification_screenshots.push({ target, ...evidence });
  if (rec.verification_screenshots.length > 50) {
    rec.verification_screenshots.splice(0, rec.verification_screenshots.length - 50);
  }
  saveRec(rec);
}

export function rollbackVerification(before: {
  started_at?: string;
  steps: RecordingStep[];
  plan_at_start?: PlanSnapshot | null;
}): void {
  const rec = current(false);
  if (!rec || rec.started_at !== before.started_at) return;
  rec.steps = before.steps;
  if (Object.hasOwn(before, 'plan_at_start')) rec.plan_at_start = before.plan_at_start;
  else Reflect.deleteProperty(rec, 'plan_at_start');
  saveRec(rec);
}

export function retainRecording(rec: RecordingState): string {
  const file = join(recordingDir(), `recording-retained-${randomUUID().replaceAll('-', '')}.json`);
  writeFileSync(file, JSON.stringify(rec, null, 1), 'utf-8');
  return String(dataRefs.store(file));
}

export function relative(url: string, baseUrl: string): string {
  if (baseUrl && sameOriginOrHttpsUpgrade(url, baseUrl)) {
    try {
      const parts = new URL(url);
      return (parts.pathname || '/') + parts.search + parts.hash;
    } catch {
      return url;
    }
  }
  return url;
}

export function normUrl(url: string): string {
  const cleaned = (url || '').split('#', 1)[0]?.replace(/\/+$/, '') ?? '';
  return cleaned || ((url || '').trim().startsWith('/') ? '/' : '');
}

export function activeTabUrl(rec: RecordingState | null | undefined): string {
  for (const item of rec?.tab_info ?? []) if (item.active && item.url) return String(item.url);
  return '';
}

export function identity(rec: RecordingState): {
  session_id: string | number | null;
  browser_session: string;
  headed: boolean | undefined;
  tab?: string;
} {
  const result: {
    session_id: string | number | null;
    browser_session: string;
    headed: boolean | undefined;
    tab?: string;
  } = { session_id: rec.session_id ?? null, browser_session: sessionName(), headed: rec.headed };
  if (rec.active_tab && rec.tab_map) result.tab = rec.tab_map[rec.active_tab];
  return result;
}

export function setupSummary(rec: RecordingState): JsonRecord {
  return rec.setup_cases?.length
    ? { setup: { status: rec.setup_status, cases: rec.setup_results ?? [], evidence: rec.setup_evidence } }
    : {};
}

export function checkPageScope(rec: RecordingState, url: string): void {
  const entry = rec.approved_entry;
  if (!entry) return;
  const trimmed = String(url ?? '').trim();
  if ((!trimmed || trimmed === 'about:blank') && ((rec.visited_urls?.length ?? 0) > 0 || rec.start_url)) {
    throw new RecordError(
      '录制浏览器会话在上一条命令结束后被重置为 about:blank（常见于每条命令退出后自动回收子进程的隔离环境）。请先后台启动 autoskill dashboard 并设置 AUTOSKILL_BRIDGE=on 保持浏览器会话，或改用 browser batch / case submit 在单条命令内完成操作',
      { code: 'browser_session_lost', details: { url: trimmed || 'about:blank', approved_entry: entry } },
    );
  }
  if (!/^https?:\/\//i.test(trimmed) || !sameOriginOrHttpsUpgrade(trimmed, entry)) {
    throw new RecordError(`当前页面已超出录制授权站点，请执行 qa act --open ${entry}（或 browser open ${entry}）返回授权首页，改用 qa find 查找站内栏目`);
  }
}

export function checkDirectNavigation(rec: RecordingState, url: string): void {
  const entry = rec.approved_entry;
  if (!entry) return;
  if (sameOriginOrHttpsUpgrade(url, entry)) return;
  throw new RecordError('不能直接导航到未授权站点的页面。请在项目允许的站点范围内继续操作');
}

export function recordCandidateHub(rec: RecordingState, curUrl: string, items: CandidateHubItem[]): void {
  const norm = normUrl(curUrl);
  if (!norm || !/^https?:\/\//i.test(norm) || items.length < 2) return;
  const hubs = Array.isArray(rec.candidate_hubs) ? rec.candidate_hubs.filter((hub) => hub?.norm_url && hub.norm_url !== norm) : [];
  hubs.push({ url: curUrl, norm_url: norm, candidates: items.slice(0, 8).map((item) => ({ text: item.text, url: item.url, target: item.target })) });
  rec.candidate_hubs = hubs.slice(-5);
  saveRec(rec);
}

export function nearestBacktrackHub(
  rec: RecordingState,
  curUrl: string,
): { url: string; remaining: CandidateHubItem[] } | null {
  const curNorm = normUrl(curUrl);
  const visited = new Set((rec.visited_urls ?? []).map((u) => normUrl(u)));
  const hubs = Array.isArray(rec.candidate_hubs) ? rec.candidate_hubs : [];
  for (let i = hubs.length - 1; i >= 0; i -= 1) {
    const hub = hubs[i];
    if (!hub?.url || hub.norm_url === curNorm) continue;
    const remaining = (hub.candidates ?? []).filter((cand) => !visited.has(normUrl(cand.url)));
    if (remaining.length > 0) return { url: hub.url, remaining: remaining.slice(0, 4) };
  }
  return null;
}

export function buildAsLoginStepWarning(rec: RecordingState | null | undefined): {
  warning: string;
  step_count: number;
  hint: string;
} | null {
  if (!rec?.as_login || !Array.isArray(rec.steps) || rec.steps.length < AS_LOGIN_STEP_BUDGET) return null;
  return {
    warning: 'as_login_step_budget_exceeded',
    step_count: rec.steps.length,
    hint: '登录录制（--as-login）已达到或超过 12 步，建议尽快运行 autoskill record stop --title "登录" 结束登录态录制，再开启业务用例录制',
  };
}

export function recordStep(rec: RecordingState, step: RecordingStep): JsonRecord {
  if (!rec.steps.length && (rec.plan_at_start === null || rec.plan_at_start === undefined)) rec.plan_at_start = null;
  rec.steps.push(step);
  saveRec(rec);
  const loginWarn = buildAsLoginStepWarning(rec);
  return {
    recorded: rec.steps.length,
    step: ir.describe(step),
    ...(loginWarn ? { warning: loginWarn.warning, warning_hint: loginWarn.hint } : {}),
  };
}

export function recordVisitedUrl(rec: RecordingState, url: string): void {
  const norm = normUrl(url);
  if (norm && /^https?:\/\//i.test(norm)) {
    if (!rec.visited_urls) rec.visited_urls = [];
    if (!rec.visited_urls.includes(norm)) {
      rec.visited_urls.push(norm);
      saveRec(rec);
    }
  }
}

export function readCurrentBrowserUrl(): string {
  const reply = agent.call(sessionName(), ['get', 'url']) as BrowserReply | null;
  return String(
    (typeof reply?.url === 'string' ? reply.url : '') || '',
  );
}

export function after(rec: RecordingState, result: JsonRecord, { url = null }: { url?: string | null } = {}): JsonRecord {
  const rawUrl = url || readCurrentBrowserUrl();
  const resolved = rawUrl;
  checkPageScope(rec, resolved);
  recordVisitedUrl(rec, resolved);
  Object.assign(result, { url: resolved }, identity(rec));
  try {
    const config = projects.config(rec.project_id) as ProjectConfig;
    ir.check_origin(resolved, config.allowed_origins);
  } catch (error: unknown) {
    if (errorName(error) === 'PermissionError') result.warning = errorMessage(error);
    else throw error;
  }
  return result;
}

export function plainSecretRef(text: string): string {
  return text.startsWith('secret:') && SECRET_NAME.test(text.slice(7)) ? `\${ENV:${text.slice(7)}}` : text;
}

export function createRecordingBuiltins(): RecordingBuiltins {
  const nowMs = Date.now();
  return {
    timestamp: String(Math.floor(nowMs / 1000)),
    timestamp_ms: String(nowMs),
    random: randomBytes(3).toString('hex'),
    uuid: randomUUID(),
    run_seq: '1',
  };
}

export function secretValue(rec: RecordingState, text: string, _isSecretField = false): [string, string] {
  if (rec?.builtins && typeof rec.builtins === 'object') {
    ir.set_variables(rec.builtins);
  }
  const existingSecrets = Array.isArray(rec.secrets) ? rec.secrets : [];
  const refs = secrets.references(text) as Set<string>;
  if (refs.size) {
    rec.secrets = [...new Set([...existingSecrets, ...refs])].sort();
    return [String(secrets.resolve(ir.expand(text))), text];
  }
  return [String(ir.expand(text)), text];
}

const _lastSnapshotMeta = new WeakMap<object, SnapshotMeta>();

export function getLastSnapshotMeta(rec: RecordingState): SnapshotMeta {
  return _lastSnapshotMeta.get(rec) ?? {};
}

export function setLastSnapshotMeta(rec: RecordingState, meta: SnapshotMeta): void {
  _lastSnapshotMeta.set(rec, meta);
}

export { sameOriginOrHttpsUpgrade };
