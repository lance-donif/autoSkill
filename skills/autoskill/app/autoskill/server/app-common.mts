import { textOrEmpty } from '../core/text.mts';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAgentSelectorChain } from '../core/target-semantics.mts';
import * as hostBindings from '../host-bindings.mts';
import * as dataPreferences from '../data-preferences.mts';
import * as database from '../database.mts';
import * as deletion from '../deletion.mts';
import { isRecord } from '../files.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import * as observedTestIds from '../observed-testids.mts';
import * as projects from '../projects.mts';
import { DIALOG_BLOCKED } from '../recorder/transport.mts';
import * as ir from '../replay/ir.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as taskState from '../task-state.mts';
import { JSONResponse } from './http.mts';
import * as jobs from './jobs.mts';
import * as metrics from './metrics.mts';

export type JsonRecord = Record<string, unknown>;

export interface RouteAppState {
  role?: string;
  ui_revision?: unknown;
  [k: string]: unknown;
}

export interface RouteParamSpec {
  type?: string;
  default?: unknown;
  required?: boolean;
}

export interface RouteSchemaLike {
  path?: Record<string, RouteParamSpec>;
  query?: Record<string, RouteParamSpec>;
  body?: RouteParamSpec;
}

export type RouteHandlerLike = (arg: never) => unknown;

export interface RouteApp {
  state: RouteAppState;
  get(path: string, schemaOrHandler: RouteSchemaLike | RouteHandlerLike, handler?: RouteHandlerLike): unknown;
  post(path: string, schemaOrHandler: RouteSchemaLike | RouteHandlerLike, handler?: RouteHandlerLike): unknown;
  put(path: string, schemaOrHandler: RouteSchemaLike | RouteHandlerLike, handler?: RouteHandlerLike): unknown;
  patch(path: string, schemaOrHandler: RouteSchemaLike | RouteHandlerLike, handler?: RouteHandlerLike): unknown;
  delete(path: string, schemaOrHandler: RouteSchemaLike | RouteHandlerLike, handler?: RouteHandlerLike): unknown;
}

export interface QueryParamsLike {
  get(name: string, fallback?: string): string | null;
}

export interface HttpRequestLike {
  query_params: QueryParamsLike;
}

export interface DeleteCaseItemInput {
  project_id?: string | null;
  case_id?: string | null;
}

export interface LocatorLike {
  by?: string;
  name?: string;
  value?: string;
}

export interface AutomationStepLike {
  action?: string;
  name?: string;
  assertion?: string;
  context?: Array<{ kind?: string; [k: string]: unknown }>;
  locators?: LocatorLike[];
  [k: string]: unknown;
}

export interface AutomationStageLike {
  start_url?: string;
  actions?: AutomationStepLike[];
  assertions?: AutomationStepLike[];
  setup_cases?: Array<{ case_id?: string; automation?: AutomationStageLike; [k: string]: unknown }>;
  [k: string]: unknown;
}

export interface CaseExtensionsLike {
  category?: string;
  sync?: unknown;
  automation?: AutomationStageLike | null;
  extract?: JsonRecord;
  traffic?: string;
  [k: string]: unknown;
}

export interface CaseLike {
  id?: string;
  kind?: string;
  title?: string;
  module?: string;
  priority?: string;
  risk?: string;
  revision?: number | string;
  expected?: unknown;
  extensions?: CaseExtensionsLike;
  assertions?: unknown;
  [k: string]: unknown;
}

export interface PageViewEntry {
  text?: string;
  full?: string;
  url?: string;
  refs?: unknown;
  [k: string]: unknown;
}

export interface ExecuteCaseSubmitOptions {
  suppressAutoClose?: boolean;
}

export type ExecuteCaseSubmitFn = (
  request: unknown,
  body: JsonRecord,
  options?: ExecuteCaseSubmitOptions,
) => Promise<JsonRecord>;

export function asRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

export function errMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (asRecord(error) && typeof error.message === 'string') return error.message;
  return String(error);
}

export const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
export const MAIN_MJS = resolve(THIS_DIR, '..', 'main.mts');

export const RAW_DENIED = new Set([
  'install', 'upgrade', 'update', 'doctor', 'skills', 'connect', 'dashboard', 'auth', 'state', 'cookies',
  'storage', 'network', 'record', 'flow', 'mcp', 'chat', 'batch', 'pdf', 'har', 'download',
]);
export const RAW_ALLOWED_COMMANDS = new Set([
  'open', 'navigate', 'goto', 'reload', 'back', 'forward',
  'snapshot', 'discover', 'inspect_dialog', 'inspect_dialogs',
  'inspect_tab', 'inspect_tabs', 'inspect_menu', 'inspect_menus',
  'diag', 'click', 'dblclick', 'hover', 'focus',
  'fill', 'type', 'select', 'check', 'uncheck', 'press',
  'upload', 'drag', 'wait', 'assert', 'dialog', 'captcha',
  'auth-transfer', 'tab', 'scroll', 'scrollintoview', 'mouse',
  'get', 'is', 'set', 'screenshot', 'eval', 'draft',
  'shadow', 'frame', 'context', 'restart', 'auto', 'steps', 'run-cases', 'close',
]);
export const RAW_DENIED_FLAGS = new Set([
  '--provider', '-p', '--proxy', '--cdp', '--auto-connect', '--config', '--executable-path', '--args',
  '--allowed-domains', '--state', '--profile', '--session', '--headers', '--extension', '--init-script',
  '--restore', '--capture', '--namespace', '--engine',
]);
export const RAW_TARGETED_NO_VAL = new Set(['click', 'dblclick', 'hover', 'focus', 'check', 'uncheck', 'scrollintoview']);
export const RAW_TARGETED_WITH_VAL = new Set(['fill', 'type', 'select']);
export const RAW_FIXED_THREE_ARG_OPS = new Set(['fill', 'type']);
export const RAW_INTERACTIVE_OPS = new Set([
  'click', 'dblclick', 'hover', 'focus', 'check', 'uncheck', 'scrollintoview',
  'fill', 'type', 'select', 'upload', 'captcha', 'dialog', 'press', 'drag',
]);
export const SUBMIT_ENVELOPE_KEYS = new Set([
  'project_id', 'from_browser_draft', 'browser_session', 'wait', 'wait_seconds',
  'plan', 'update', 'update_expected', 'headed', 'idempotency_key', 'request_id',
  'binding_id', 'binding_token', 'task_session_id', 'host', 'host_session_id', 'item', 'bug', 'defer_verify',
]);

export function deleteCasesPayload(items: DeleteCaseItemInput[]): {
  deleted: Array<{ project_id: string; case_id: string }>;
  errors: Array<{ project_id: string | null; case_id: string | null; message: string }>;
} {
  const deleted: Array<{ project_id: string; case_id: string }> = [];
  const errors: Array<{ project_id: string | null; case_id: string | null; message: string }> = [];
  const grouped = new Map<string, string[]>();
  for (const item of items) {
    const pid = item?.project_id;
    const cid = item?.case_id;
    if (typeof pid !== 'string' || !pid || typeof cid !== 'string' || !cid) {
      errors.push({ project_id: pid ?? null, case_id: cid ?? null, message: '缺少 project_id 或 case_id' });
      continue;
    }
    const list = grouped.get(pid);
    if (list) {
      list.push(cid);
    } else {
      grouped.set(pid, [cid]);
    }
  }
  for (const [pid, caseIds] of grouped.entries()) {
    try {
      const res = deletion.deleteCases(pid, caseIds) as { deleted?: string[]; not_found?: string[] };
      for (const cid of res.deleted || []) {
        deleted.push({ project_id: pid, case_id: cid });
      }
      for (const cid of res.not_found || []) {
        errors.push({ project_id: pid, case_id: cid, message: `用例 ${cid} 不存在` });
      }
    } catch (error: unknown) {
      const msg = errMessage(error);
      for (const cid of caseIds) {
        errors.push({ project_id: pid, case_id: cid, message: msg });
      }
    }
  }
  return { deleted, errors };
}

export function deleteRunsPayload(runIds: Array<string | number | null | undefined>): {
  deleted: string[];
  errors: Array<{ run_id: string; message: string }>;
} {
  const deleted: string[] = [];
  const errors: Array<{ run_id: string; message: string }> = [];
  const grouped = new Map<string, string[]>();
  for (const rawId of runIds) {
    const runId = String(rawId || '').trim();
    if (!runId) continue;
    const row = database.withConnection((conn: { prepare(sql: string): { get(...args: unknown[]): unknown } }) =>
      conn.prepare('SELECT id, project_id, status FROM runs WHERE id = ?').get(runId),
    ) as { id?: string; project_id?: string; status?: string } | undefined;
    if (!row || !row.project_id) {
      errors.push({ run_id: runId, message: '运行不存在' });
      continue;
    }
    if (row.status === 'Queued' || row.status === 'Running') {
      try { jobs.cancel(runId); } catch { /* Proceed to deletion attempt even if cancel raced completion. */ }
    }
    const list = grouped.get(row.project_id);
    if (list) {
      list.push(runId);
    } else {
      grouped.set(row.project_id, [runId]);
    }
  }
  for (const [pid, ids] of grouped.entries()) {
    try {
      const res = deletion.deleteRuns(pid, ids) as { deleted?: string[] };
      for (const rid of res.deleted || []) {
        deleted.push(rid);
      }
    } catch (error: unknown) {
      const msg = errMessage(error);
      for (const rid of ids) {
        errors.push({ run_id: rid, message: msg });
      }
    }
  }
  return { deleted, errors };
}

export function scopeOf(request: HttpRequestLike): ReturnType<typeof metrics.Scope.parse> {
  const q = request.query_params;
  const filters: Record<string, string> = {};
  for (const key of ['phase', 'outcome', 'business', 'performance', 'quality', 'evidence', 'report', 'delivery']) {
    const val = q.get(key);
    if (val) filters[key] = val;
  }
  return metrics.Scope.parse(q.get('projects'), q.get('start'), q.get('end'), {
    cycle: q.get('cycle', 'current') ?? 'current',
    ...filters,
  });
}

export function page(request: HttpRequestLike, defaultLimit = 50): [number, number] {
  const q = request.query_params;
  const limitRaw = q.get('limit');
  const offsetRaw = q.get('offset');
  const limit = limitRaw === null ? defaultLimit : Number.parseInt(limitRaw, 10);
  const offset = offsetRaw === null ? 0 : Number.parseInt(offsetRaw, 10);
  if (!Number.isInteger(limit) || !Number.isInteger(offset)) throw new Error('分页参数必须是整数');
  return [Math.max(1, Math.min(200, limit)), Math.max(0, offset)];
}

export function caseView(projectId: string, caseObj: CaseLike): JsonRecord {
  const view: JsonRecord = {};
  for (const k of ['id', 'kind', 'title', 'module', 'priority', 'risk', 'revision', 'expected']) {
    view[k] = caseObj[k];
  }
  view.project_id = projectId;
  view.depends_on = projects.dependsOn(caseObj);
  view.replayable = ir.is_replayable(caseObj);
  view.category = caseObj.extensions?.category || '';
  view.sync = caseObj.extensions?.sync ?? null;
  const anchorNodeId = typeof caseObj.extensions?.anchor_node_id === 'string' ? caseObj.extensions.anchor_node_id.trim() : '';
  const caseKey = typeof caseObj.extensions?.case_key === 'string' ? caseObj.extensions.case_key.trim() : '';
  if (anchorNodeId) view.anchor_node_id = anchorNodeId;
  if (caseKey) view.case_key = caseKey;

  const scope = new metrics.Scope([projectId]);
  const [latest, state] = metrics.snapshot(scope, (snap: { connection: { prepare(sql: string): { get(...args: unknown[]): unknown } } }) => {
    const connection = snap.connection;
    const row = connection.prepare(
      'SELECT r.* FROM results r JOIN runs u ON u.id=r.run_id WHERE r.project_id=? AND r.case_id=? '
      + `AND r.prerequisite=0 AND u.trigger!='login' AND u.family!='load' AND ${metrics._cycle(scope, 'u')} `
      + 'ORDER BY r.id DESC LIMIT 1',
    ).get(projectId, caseObj.id);
    const latestRow = asRecord(row) ? { ...row } : null;
    const currentResultFn = taskState.currentResult as (
      pid: string,
      c: CaseLike,
      r: JsonRecord,
      opts: { connection: unknown },
    ) => JsonRecord | null;
    const st = latestRow ? currentResultFn(projectId, caseObj, latestRow, { connection }) : null;
    return [latestRow, st] as const;
  }) as readonly [JsonRecord | null, JsonRecord | null];
  const current = Boolean(state?.current);
  view.state = state;
  view.last_state = state;
  view.current = current;
  view.current_status = current && state ? metrics.historyStatus(state as unknown as Parameters<typeof metrics.historyStatus>[0]) : null;
  view.last_status = latest ? latest.status : null;

  if (caseObj.kind === 'ui') {
    const automation: AutomationStageLike = caseObj.extensions?.automation || {};
    const projectInfo = projects.get(projectId) as { environment?: { base_url?: string }; base_url?: string } | null;
    const activeEnv = projectInfo?.environment || {};
    const baseUrl = activeEnv.base_url || projectInfo?.base_url || '';
    const rawStart = automation.start_url || '';
    view.start_url = rawStart && baseUrl && !rawStart.includes('{{')
      ? ir.absolute_url(rawStart, baseUrl)
      : rawStart;
    const actionNames = ir.ACTION_NAMES as Record<string, string>;
    const stepView = (stageAutomation: AutomationStageLike) => [...(stageAutomation.actions || []), ...(stageAutomation.assertions || [])].map((s) => {
      const isCheck = 'assertion' in s;
      const text = s.name || ir.describe(s);
      const action = typeof s.action === 'string' ? s.action : '';
      const kind = isCheck ? 'check' : (['goto', 'reload', 'tab_new', 'tab_switch', 'tab_close', 'tab_sync'].includes(action) ? 'nav' : 'action');
      const label = isCheck ? '断言' : (actionNames[action] || action || '操作');
      const detail = !isCheck && text.startsWith(`${label} `) ? text.slice(label.length + 1) : text;
      const displayName = typeof s.display_name === 'string' && s.display_name.trim() ? s.display_name.trim() : '';
      return {
        text,
        check: isCheck,
        kind,
        label,
        detail,
        ...(displayName ? { display_name: displayName } : {}),
        locators: ir.locators(s).map((loc: unknown) => ir.describe_locator(loc)),
      };
    });
    view.steps = stepView(automation);
    if (anchorNodeId) {
      try {
        const chain = inventoryMod.collectAncestorEntryChain(projectId, anchorNodeId);
        if (chain.nodes.length) {
          view.shared_path_nodes = chain.nodes;
        }
      } catch {
        // Non-fatal: legacy or detached anchor_node_id falls back gracefully.
      }
    }
    // Setup stages (a shared navigation path, a data chain) replay first; the detail drawer lists them before the case's own steps.
    view.setup_cases = (Array.isArray(automation.setup_cases) ? automation.setup_cases : []).filter(asRecord).map((stage) => {
      const stageCaseId = typeof stage.case_id === 'string' ? stage.case_id : '';
      const found = stageCaseId ? (projects.findCase(projectId, stageCaseId) as CaseLike | null) : null;
      const stageAuto = asRecord(stage.automation) ? (stage.automation as AutomationStageLike) : {};
      return {
        case_id: stage.case_id,
        ...(found?.title ? { title: found.title } : {}),
        start_url: stageAuto.start_url || '',
        steps: stepView(stageAuto),
      };
    });
  } else {
    const reqObj: JsonRecord = {};
    for (const k of ['method', 'path', 'headers', 'params', 'json', 'form']) {
      if (caseObj[k] !== undefined && caseObj[k] !== null) reqObj[k] = caseObj[k];
    }
    view.request = reqObj;
    view.assertions = caseObj.assertions;
    view.extract = caseObj.extensions?.extract || {};
    view.traffic = caseObj.extensions?.traffic || 'business';
  }
  return view;
}

export function warmMetrics(): void {
  try {
    metrics.runs(new metrics.Scope());
    metrics.summary(new metrics.Scope());
  } catch (error: unknown) {
    runtimeLog.warn('app', 'metrics.warmup_failed', { exc: error as Error });
  }
}

export function httpOrigin(value: string | null | undefined): string | null {
  if (!value || /\s/.test(value)) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  const scheme = parsed.protocol.replace(/:$/, '');
  if (scheme !== 'http' && scheme !== 'https') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  // Ensure original URL had no explicit trailing path after authority.
  const withoutScheme = value.slice(scheme.length + 3);
  if (withoutScheme.includes('/') || withoutScheme.includes('?') || withoutScheme.includes('#')) return null;
  const hostname = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : (scheme === 'https' ? 443 : 80);
  return `${scheme}:${hostname}:${port}`;
}

export function originHost(originKey: string): string {
  return originKey.slice(originKey.indexOf(':') + 1, originKey.lastIndexOf(':'));
}

export function logHttp(
  method: string,
  path: string,
  status: number,
  started: number,
  { errorCode = null, errorMsg = null, exc = null }: { errorCode?: string | null; errorMsg?: string | null; exc?: unknown } = {},
): void {
  const ms = runtimeLog.elapsedMs(started);
  const req = `${method} ${path}`;
  if (exc !== null || status >= 500) {
    runtimeLog.error('http', 'http.5xx', { exc: exc as Error | null, req, status, ms, code: errorCode, err: errorMsg });
    return;
  }
  if (status >= 400 && status < 500) {
    if (status === 404 && !path.startsWith('/api/')) return;
    runtimeLog.warn('http', 'http.4xx', { req, status, ms, code: errorCode, err: errorMsg });
    return;
  }
  if (ms >= 2000 && path !== '/api/events' && !path.endsWith('/download')) {
    runtimeLog.warn('http', 'http.slow', { req, status, ms });
  }
}

export function evalResult(value: unknown): unknown {
  return asRecord(value) ? value.result : value;
}

export const MODAL_DISMISS_TEXT_RE = /^(?:知道了|我知道了|确定|确认|关闭|取消|跳过|暂不|以后再说|不再提示|好的|明白|ok|close|got\s*it|dismiss|skip)$/i;
export const MAX_SESSION_CACHE = 256;
export const MAX_BOUNCED_KEYS = 512;

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, max = MAX_SESSION_CACHE): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export const recentFrameContext = new Map<string, JsonRecord>();

export function extractRulesByKind(raw: unknown, kind: string): JsonRecord[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((item): item is JsonRecord => asRecord(item) && item.kind === kind);
  if (!asRecord(raw)) return [];
  const direct = raw[kind];
  if (Array.isArray(direct)) return direct.filter(asRecord);
  const plural = raw[`${kind}s`];
  if (Array.isArray(plural)) return plural.filter(asRecord);
  if (Array.isArray(raw.rules)) return raw.rules.filter((item): item is JsonRecord => asRecord(item) && item.kind === kind);
  return [];
}

export function callKnowledgeSync(name: string, projectId: string, args: JsonRecord | null | undefined, fallback: unknown = null): unknown {
  const ns = knowledgeSync as Record<string, unknown>;
  const fn = ns[name];
  if (!projectId || typeof fn !== 'function') return fallback;
  try {
    const res = (fn as (pid: string, a: JsonRecord | null | undefined) => unknown)(projectId, args);
    if (name === 'buildSiteKnowledgeDigest') {
      if (typeof res === 'string') return res.trim() || fallback;
      if (asRecord(res) && Object.keys(res).length) return res;
      return fallback;
    }
    if (name === 'queryErrorQuirks') {
      const list: unknown[] = Array.isArray(res)
        ? res
        : asRecord(res)
          ? (Array.isArray(res.items) ? res.items : (Array.isArray(res.matches) ? res.matches : (Array.isArray(res.quirks) ? res.quirks : [])))
          : [];
      const limit = typeof args?.limit === 'number' ? args.limit : 2;
      return list.filter(Boolean).slice(0, limit);
    }
    return res ?? fallback;
  } catch {
    return fallback;
  }
}

export function autoDistillDiagFindings(projectId: string, diagResult: unknown, draft: JsonRecord | null = null): number {
  if (!projectId || !asRecord(diagResult)) return 0;
  const seen = new Set<string>();
  const caseId = String(draft?.design_id || '').trim();
  const pushFinding = ({ url = '', httpStatus = 0, contentType = '', symptom = '' }: {
    url?: string;
    httpStatus?: number;
    contentType?: string;
    symptom?: string;
  }) => {
    const lastUrl = typeof draft?.last_url === 'string' ? draft.last_url : '';
    const route = url ? observedTestIds.routeKey(url) : (lastUrl ? observedTestIds.routeKey(lastUrl) : '');
    const key = `${route}|${httpStatus}|${contentType}|${symptom.slice(0, 40)}`;
    if (!route || seen.has(key) || seen.size >= 5) return;
    seen.add(key);
    callKnowledgeSync('distillDiagBug', projectId, { route, httpStatus, contentType, symptom, caseId }, null);
  };
  const anomalies = Array.isArray(diagResult.anomalies) ? diagResult.anomalies : [];
  for (const item of anomalies) {
    if (!asRecord(item)) continue;
    const status = Number(item.status ?? 0);
    const mime = (String(item.contentType || '').toLowerCase().split(';', 1)[0] ?? '').trim();
    const isZero = item.kind === 'zero_byte_document' || (item.contentLength !== null && textOrEmpty(item.contentLength).trim() === '0');
    const isOctet = mime === 'application/octet-stream' || item.kind === 'non_html_document';
    const itemUrl = typeof item.url === 'string' ? item.url : (typeof item.frameUrl === 'string' ? item.frameUrl : '');
    if (status >= 500 && status < 600) {
      pushFinding({ url: itemUrl, httpStatus: status, contentType: mime, symptom: `HTTP ${status} 服务端异常` });
    } else if (isOctet) {
      pushFinding({ url: itemUrl, httpStatus: status || 200, contentType: mime || 'application/octet-stream', symptom: 'iframe/文档返回非 HTML 下载流（application/octet-stream）' });
    } else if (isZero) {
      pushFinding({ url: itemUrl, httpStatus: status || 200, contentType: mime, symptom: '0 字节空白文档响应' });
    }
  }
  const downloads = Array.isArray(diagResult.downloads) ? diagResult.downloads : [];
  for (const dl of downloads) {
    if (!asRecord(dl)) continue;
    const dlUrl = typeof dl.url === 'string' ? dl.url : '';
    const suggested = typeof dl.suggestedFilename === 'string' ? dl.suggestedFilename : '';
    pushFinding({
      url: dlUrl,
      httpStatus: 200,
      contentType: 'application/octet-stream',
      symptom: `页面触发意外文件下载${suggested ? `（${suggested}）` : ''}`,
    });
  }
  return seen.size;
}

export function parseDiagRecentArg(args: unknown[]): number {
  let recent = 20;
  for (let i = 1; i < args.length; i += 1) {
    const tok = textOrEmpty(args[i]).trim();
    if (tok === '--recent' && i + 1 < args.length) {
      recent = Number.parseInt(String(args[++i]), 10) || 20;
    } else if (tok.startsWith('--recent=')) {
      recent = Number.parseInt(tok.slice('--recent='.length), 10) || 20;
    } else if (/^\d+$/.test(tok)) {
      recent = Number.parseInt(tok, 10) || 20;
    }
  }
  return Math.max(1, Math.min(100, recent));
}

export function buildSavedPrefixes(
  projectId: string,
  savedPaths: unknown,
  { url = '', route = '' }: { url?: string; route?: string } = {},
): JsonRecord[] {
  const prefixes: JsonRecord[] = [];
  const seen = new Set<string>();
  for (const p of Array.isArray(savedPaths) ? savedPaths : []) {
    if (!asRecord(p) || !p.route) continue;
    const key = `path:${String(p.route)}:${String(p.frame_key || '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    prefixes.push({
      source: 'path',
      case_id: p.case_id,
      route: p.route,
      ...(p.title ? { title: p.title } : {}),
      ...(p.via_frame ? { via_frame: true, ...(p.frame_key ? { frame_key: p.frame_key } : {}) } : {}),
    });
  }
  const rules = callKnowledgeSync('lookupRuntimeRules', projectId, { url, route }, null);
  for (const rule of extractRulesByKind(rules, 'nav_prefix')) {
    const rRoute = String(rule.route || '').trim();
    const frameSel = String(rule.frame_selector || rule.frameSelector || '').trim();
    const key = `kb:${rRoute}:${frameSel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const prefixList = rule.prefix_actions ?? rule.prefixActions;
    prefixes.push({
      source: 'kb',
      ...(rule.key ? { key: rule.key } : {}),
      ...(rule.module ? { module: rule.module } : {}),
      ...(rRoute ? { route: rRoute } : {}),
      ...(frameSel ? { frame_selector: frameSel } : {}),
      ...(rule.entry_url || rule.entryUrl ? { entry_url: rule.entry_url || rule.entryUrl } : {}),
      steps_count: Array.isArray(prefixList) ? prefixList.length : 0,
    });
  }
  return prefixes.slice(0, 12);
}

export function extractRecentNavFromDraft(draft: JsonRecord | null | undefined): {
  prefixActions: JsonRecord[];
  menuPath: string[];
} {
  const steps = Array.isArray(draft?.steps) ? draft.steps.filter(asRecord) : [];
  const prefixActions: JsonRecord[] = [];
  const menuPath: string[] = [];
  for (const step of steps) {
    const action = typeof step.action === 'string' ? step.action : '';
    if (Object.hasOwn(step, 'assertion') || !PATH_NAV_ACTIONS.has(action)) continue;
    if (Array.isArray(step.context) && step.context.some((seg) => asRecord(seg) && seg.kind === 'frame')) break;
    prefixActions.push(structuredClone(step));
    const locators = Array.isArray(step.locators) ? step.locators.filter(asRecord) : [];
    const label = String(
      locators.find((l) => Boolean(l.name) || l.by === 'text')?.name
      || locators.find((l) => l.by === 'text')?.value
      || '',
    );
    if (label && !menuPath.includes(label)) menuPath.push(label.slice(0, 40));
    if (prefixActions.length >= 6) break;
  }
  return { prefixActions, menuPath };
}

export function browserErrorResponse(
  error: unknown,
  { code = 'browser_error', projectId = '', route = '', target = '', diagnostics = null }: {
    code?: string;
    projectId?: string;
    route?: string;
    target?: string;
    diagnostics?: unknown;
  } = {},
): JSONResponse {
  const errObj = asRecord(error) ? error : null;
  let text = errMessage(error);
  let outCode = typeof errObj?.autoskillCode === 'string' ? errObj.autoskillCode : code;
  const autoskillHint = typeof errObj?.autoskillHint === 'string' ? errObj.autoskillHint : '';
  if (text.startsWith('Unknown command:')) {
    text += '；使用 open/navigate、snapshot、auto、discover、diag、click、fill、press、assert、wait、restart、eval、get url、tab list；不要猜命令。';
  } else if (text.includes('Unknown ref')) {
    outCode = 'stale_ref';
    text += '；先 ["snapshot"] 更新引用并检查弹窗，保持原会话，不关闭重开浏览器。';
  } else if (text === DIALOG_BLOCKED) {
    text = autoskillHint ? text.replace(/\s*Resolve it with.*$/s, '') + autoskillHint
      : text + '；浏览器确认框正挡着页面，先处理它：["dialog","accept"] 点确定，["dialog","dismiss"] 点取消。';
  } else if (text.includes('No dialog is showing')) {
    text = '现在没有浏览器确认框。页面里的弹窗是普通元素，直接点它上面的按钮；用 ["snapshot"] 看页面。';
  } else if (text.includes('covered by') || text.includes('intercepts pointer events')) {
    if (outCode === 'browser_error') outCode = 'target_occluded';
    text += autoskillHint || '；目标被遮罩或弹窗挡住：请先 ["snapshot"] 查看并关闭遮罩/弹窗后再操作目标元素，保持原会话，严禁盲猜改点其他元素。';
  } else if (autoskillHint) {
    text += autoskillHint;
  } else if (/Invalid selector '@e\d+'/.test(text)) {
    text += '；-s 后面写 CSS 选择器，不能写 @编号。iframe 里的内容已经在 ["snapshot"] 结果里：第二层 iframe 的控件单列在末尾，直接用那里的 @编号 操作。';
  } else if (text.includes('Illegal return statement')) {
    text += '；eval --stdin 传完整表达式，多语句使用 (() => { ... })()。';
  }
  if (outCode === 'browser_error' && (/did not match any element|未找到|not found/i.test(text))) {
    outCode = 'locator_not_found';
  }
  const mergedDiag = asRecord(diagnostics)
    ? diagnostics
    : (asRecord(errObj?.autoskillDiagnostics) ? errObj.autoskillDiagnostics : null);
  const rawQuirks = projectId && ['target_occluded', 'locator_not_found', 'stale_ref', 'assertion_failed'].includes(outCode)
    ? callKnowledgeSync('queryErrorQuirks', projectId, { route, errorCode: outCode, target, limit: 2 }, [])
    : [];
  const knownQuirks = Array.isArray(rawQuirks) ? rawQuirks : [];
  return new JSONResponse({
    ok: false,
    code: outCode,
    error: text,
    detail: text,
    ...(mergedDiag && Object.keys(mergedDiag).length ? { diagnostics: mergedDiag } : {}),
    ...(knownQuirks.length ? { known_quirks: knownQuirks } : {}),
  }, { status_code: 400 });
}

export function toAgentSelector(token: string): string {
  return normalizeAgentSelectorChain(token);
}

export function originOfParts(url: unknown): [string, string] {
  const raw = String(url || '').trim();
  if (!/^https?:\/\//i.test(raw)) return ['', ''];
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
    return [parsed.origin, host];
  } catch {
    return ['', ''];
  }
}

export function resolveBoundTaskSession(
  hostSessionId: string,
  taskSessionId = '',
  browserSession = '',
  projectId = '',
): string {
  if (taskSessionId) return taskSessionId;
  if (hostSessionId) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId) as {
        selection?: { binding_id?: string };
        bindings?: { items?: Array<{ id?: string; task_session_id?: string }> };
      };
      const selId = listed.selection?.binding_id;
      const bound = (listed.bindings?.items || []).find((b) => b.id === selId);
      if (bound?.task_session_id) return bound.task_session_id;
    } catch { /* ignore */ }
  }
  return browserSession || (projectId ? `task-${projectId}` : '');
}

// Actions whose result carries what they changed on the page.
export const PAGE_CHANGE_OPS = new Set(['drag', 'fill', 'type', 'select', 'check', 'uncheck', 'upload', 'click', 'dblclick', 'press', 'hover']);
// Characters of one page view, by the context tier of the DSH compaction switch; off keeps the small default.
export const PAGE_VIEW_CHARS: Record<string, number> = { '128k': 8000, '256k': 16000, '1m': 16000 };
// Per browser session: the page text last read (to diff against) and the text last handed to the model in full.
export const MAX_PAGE_VIEWS = 64;
export const pageViews = new Map<string, PageViewEntry>();

export function setPageView(key: string, value: PageViewEntry): void {
  if (pageViews.has(key)) pageViews.delete(key);
  pageViews.set(key, value);
  while (pageViews.size > MAX_PAGE_VIEWS) {
    const oldest = pageViews.keys().next().value;
    if (oldest === undefined) break;
    pageViews.delete(oldest);
  }
}
export const pause = (ms: number): Promise<void> => new Promise<void>((done) => { setTimeout(done, ms); });

export function pageViewBudget(): { view_chars?: number } {
  const choice = dataPreferences.read().dsh_compaction as { enabled?: boolean; tier?: string } | undefined;
  return choice?.enabled ? { view_chars: PAGE_VIEW_CHARS[choice.tier ?? '128k'] ?? PAGE_VIEW_CHARS['128k'] } : {};
}

export const REF_VALIDATED_WRITE_OPS = new Set([
  'click', 'dblclick', 'fill', 'type', 'select', 'check', 'uncheck', 'press', 'drag',
]);
export const PAGE_VIEW_INVALIDATING_OPS = new Set([
  'open', 'navigate', 'goto', 'reload', 'back', 'forward', 'tab', 'close', 'auth-transfer',
]);

export const recentNotices = new Map<string, string[]>();
export const NOTICE_RESET_OPS = new Set(['click', 'dblclick', 'press', 'fill', 'type', 'select', 'check', 'uncheck', 'upload']);

export const PATH_NAV_ACTIONS = new Set(['click', 'dblclick', 'press']);
export const PATH_INPUT_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'upload', 'captcha']);

export const replayRetries = new Map<string, number>();

/** A saved case as a setup stage for the cases that follow it; a stage whose own expectation failed keeps its actions only. */
export function chainStageAutomation(caseObj: CaseLike | null | undefined, dropFailedCheck: boolean): JsonRecord | null {
  const automation = caseObj ? structuredClone(caseObj.extensions?.automation ?? null) : null;
  if (!asRecord(automation)) return null;
  Reflect.deleteProperty(automation, 'setup_cases');
  if (dropFailedCheck) {
    if (Array.isArray(automation.assertions) && automation.assertions.length) automation.assertions = automation.assertions.slice(0, -1);
    else if (Array.isArray(automation.actions) && Object.hasOwn(automation.actions.at(-1) ?? {}, 'assertion')) automation.actions = automation.actions.slice(0, -1);
  }
  try { ir.validate_setup(automation); return automation; } catch { /* try once more with a neutral check */ }
  if (!dropFailedCheck) return null;
  // A stage needs one check of its own; the failed one is gone, so it only confirms the page is there.
  const prevAssertions = Array.isArray(automation.assertions) ? automation.assertions : [];
  automation.assertions = [...prevAssertions, { assertion: 'visible', locators: [{ by: 'css', value: 'body' }], oracle: { source: 'explicit' } }];
  try { ir.validate_setup(automation); return automation; } catch { return null; }
}

export let executeCaseSubmitHandler: ExecuteCaseSubmitFn | null = null;
export function setExecuteCaseSubmitHandler(fn: ExecuteCaseSubmitFn | null): void {
  executeCaseSubmitHandler = fn;
}
