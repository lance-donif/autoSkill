// Shared types, request identity extractors, knowledge envelope, and execution-summary helpers
// for coverage-driven HTTP routes.
import { textOrEmpty } from '../core/text.mts';
import * as database from '../database.mts';
import { isRecord } from '../files.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import { decodeIdentityHeader } from './http.mts';

export type JsonRecord = Record<string, unknown>;

export interface HeaderMapLike {
  get?(name: string): string | null | undefined;
}

export interface QueryParamsLike {
  get?(key: string, defaultValue?: string | null): string | null | undefined;
  getlist?(key: string): string[];
  has?(key: string): boolean;
}

export interface HttpRequestLike {
  headers?: HeaderMapLike | null;
  query_params?: QueryParamsLike | null;
  path_params?: Record<string, string>;
}

export interface RouteContext {
  request: HttpRequestLike;
  body?: unknown;
  summary_only?: boolean;
  compact_gaps?: boolean;
  brief?: boolean;
  compact?: boolean;
  full?: boolean;
}

export interface RouteOptions {
  body?: { required?: boolean; default?: unknown };
  query?: Record<string, { type: string; default?: unknown }>;
}

export type RouteHandler = (context: RouteContext) => unknown;

export interface CoverageRouteApp {
  get(path: string, handler: RouteHandler): unknown;
  get(path: string, options: RouteOptions, handler: RouteHandler): unknown;
  post(path: string, options: RouteOptions, handler: RouteHandler): unknown;
}

export interface KnowledgeRuleItem {
  route?: string;
  dismiss_text?: string;
  dismiss_selector?: string;
  frame_selector?: string;
  frame_url_pattern?: string;
  prefix_actions?: unknown[];
}

export interface RuntimeRules {
  modal_dismissals: KnowledgeRuleItem[];
  frame_maps: KnowledgeRuleItem[];
  nav_prefixes: KnowledgeRuleItem[];
}

export interface KnowledgeEnvelope {
  site_knowledge?: unknown;
  runtime_rules?: RuntimeRules;
}

export interface LatestExecutionRow {
  case_id: string;
  case_revision: unknown;
  case_content_hash: unknown;
  status: unknown;
  reason: unknown;
  actual: unknown;
  run_id: unknown;
  started_at: unknown;
  assertion_verified: boolean;
  cold_replay: boolean;
  replay: boolean;
  detail: JsonRecord;
}

export function isJsonRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

export function asRecord(value: unknown): JsonRecord {
  return isJsonRecord(value) ? value : {};
}

export function asRecordArray(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isJsonRecord);
}

type IdentityRequestArg = Parameters<typeof decodeIdentityHeader>[0];
type DbRowsFn = (sql: string, params?: unknown[]) => JsonRecord[];
const queryDbRows = database.rows as unknown as DbRowsFn;

function readIdentityHeader(
  request: HttpRequestLike | null | undefined,
  name: string,
): string {
  return decodeIdentityHeader(request as unknown as IdentityRequestArg, name);
}

export function isDshRequest(request: HttpRequestLike | null | undefined): boolean {
  return request?.headers?.get?.('x-autoskill-host') === 'dsh';
}

export function sessionFrom(
  request: HttpRequestLike | null | undefined,
  body: unknown = null,
): string {
  const rec = asRecord(body);
  const fromBody =
    rec.task_id
    || rec.taskId
    || rec.task_session_id
    || rec.session_id
    || rec.session
    || rec.host_session_id
    || '';
  const fromQuery =
    request?.query_params?.get?.('task_id', '')
    || request?.query_params?.get?.('session', '')
    || '';
  const fromHeader =
    readIdentityHeader(request, 'x-autoskill-session')
    || readIdentityHeader(request, 'x-autoskill-host-session');
  return String(fromBody || fromQuery || fromHeader || 'default').trim() || 'default';
}

export function hostSessionFrom(
  request: HttpRequestLike | null | undefined,
  body: unknown = null,
): string {
  const rec = asRecord(body);
  return String(
    rec.host_session_id || readIdentityHeader(request, 'x-autoskill-host-session') || '',
  ).trim();
}

export function agentClaimKeyFrom(
  request: HttpRequestLike | null | undefined,
  body: unknown = null,
): string {
  const rec = asRecord(body);
  const q = request?.query_params;
  const rawClaim = textOrEmpty(rec.claim ?? q?.get?.('claim', '')).trim().toLowerCase();
  if (rawClaim === '0' || rawClaim === 'false') return '';
  const agentId = String(
    rec.agent_id
      || q?.get?.('agent_id', '')
      || readIdentityHeader(request, 'x-autoskill-agent-id')
      || '',
  ).trim();
  const hostSess = hostSessionFrom(request, body);
  const taskSess = String(
    rec.task_id
      || rec.task_session_id
      || q?.get?.('task_id', '')
      || q?.get?.('session', '')
      || readIdentityHeader(request, 'x-autoskill-session')
      || '',
  ).trim();
  if (!agentId && !hostSess && (!taskSess || taskSess === 'default')) return '';
  return [hostSess || 'host', agentId || 'main', taskSess || 'default'].join('::');
}

export function unionStrTokens(...lists: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of lists) {
    const items = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    for (const entry of items) {
      const s = String(entry ?? '').trim();
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  return out;
}

export function latestExecutionsForProject(projectId: string): LatestExecutionRow[] {
  const resultRows = queryDbRows(
    `SELECT r.case_id, r.status, r.reason, r.actual, r.detail, r.run_id, r.started_at, r.case_revision, r.case_content_hash
     FROM results r
     INNER JOIN (
       SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? AND prerequisite = 0 GROUP BY case_id
     ) latest ON latest.max_id = r.id
     WHERE r.project_id = ?`,
    [projectId, projectId],
  );
  return resultRows.map((row): LatestExecutionRow => {
    let detail: JsonRecord = {};
    try {
      const rawDetail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
      detail = isJsonRecord(rawDetail) ? rawDetail : {};
    } catch {
      detail = {};
    }
    const assertionsTotal = Number(detail.assertions_total);
    const assertionVerified = Boolean(
      assertionsTotal > 0 && detail.assertions_passed === assertionsTotal,
    );
    const coldReplay = detail.cold_replay === true;
    return {
      case_id: textOrEmpty(row.case_id),
      case_revision: row.case_revision,
      case_content_hash: row.case_content_hash,
      status: row.status,
      reason: row.reason,
      actual: row.actual,
      run_id: row.run_id,
      started_at: row.started_at,
      assertion_verified: assertionVerified,
      cold_replay: coldReplay,
      replay: coldReplay,
      detail,
    };
  });
}

export function buildKnowledgeEnvelope(
  projectId: string,
  { url = '', route = '' }: { url?: string; route?: string } = {},
): KnowledgeEnvelope {
  try {
    const digest: unknown = knowledgeSync.buildSiteKnowledgeDigest(projectId, { url, route });
    const rawRules = knowledgeSync.lookupRuntimeRules(projectId, { url, route }) as RuntimeRules;
    const hasRules = Boolean(
      rawRules.modal_dismissals.length
      || rawRules.frame_maps.length
      || rawRules.nav_prefixes.length,
    );
    return {
      ...(digest ? { site_knowledge: digest } : {}),
      ...(hasRules ? { runtime_rules: rawRules } : {}),
    };
  } catch {
    return {};
  }
}
