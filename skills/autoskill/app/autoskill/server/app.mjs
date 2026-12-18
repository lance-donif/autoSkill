// HTTP API for the local dashboard and intranet execution center.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import * as bridge from '../bridge.mjs';
import * as browserConfig from '../browser-config.mjs';
import * as browserDraft from '../browser-draft.mjs';
import * as candidatePublication from '../candidate-publication.mjs';
import * as caseEditingMod from '../case-editing.mjs';
import * as caseSubmission from '../case-submission.mjs';
import * as caseDocument from '../case-document.mjs';
import * as contextServiceMod from '../context-service.mjs';
import { CRUD_LABELS, CRUD_OPS, crudCoverage, evaluatePlaybookCoverage, synthesizePlaybooks, untestedControls } from '../control-playbooks.mjs';
import * as pageScope from '../page-scope.mjs';
import { buildDiscoveryScript, MARK_CLICKABLES_JS, PAGE_PREP_JS } from '../recorder/dom-discover.mjs';
import { diffPageLines } from '../page-view.mjs';
import * as coverageMod from '../coverage.mjs';
import * as hostBindings from '../host-bindings.mjs';
import * as hostContextMod from '../host-context.mjs';
import * as planMod from '../plan.mjs';
import * as dataPreferences from '../data-preferences.mjs';
import * as dataStore from '../data-store.mjs';
import * as database from '../database.mjs';
import * as fileChanges from '../file-changes.mjs';
import * as deletion from '../deletion.mjs';
import * as demo from '../demo.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as failureContextMod from '../failure-context.mjs';
import { isFile, isRecord, readJson, writeJson } from '../files.mjs';
import * as inventoryMod from '../inventory/index.mjs';
import * as knowledgeMod from '../knowledge.mjs';
import * as knowledgeSync from '../knowledge-sync.mjs';
import * as observedTestIds from '../observed-testids.mjs';
import * as paths from '../paths.mjs';
import * as platformAccounts from '../platform-accounts.mjs';
import * as projects from '../projects.mjs';
import * as agent from '../recorder/agent.mjs';
import { DIALOG_BLOCKED } from '../recorder/transport.mjs';
import * as pageActions from '../recorder/page-actions.mjs';
import { recordTurn, turnCommand } from '../recorder/turn.mjs';
import { AttachedPage } from '../recorder/context.mjs';
import * as screenshots from '../recorder/screenshots.mjs';
import {
  createRecordingBuiltins,
  DOM_JS,
  evaluateAssertion,
  PageProbe,
  plainSecretRef,
  RecordError,
  resolveTarget,
  secretValue,
  sessionName as sessionNameFallback,
} from '../recorder/session.mjs';
import * as codegen from '../replay/codegen.mjs';
import * as ir from '../replay/ir.mjs';
import { closeWarmBrowserPool, setWarmBrowserPoolEnabled } from '../replay/playwright-driver.mjs';
import * as postman from '../replay/postman.mjs';
import * as reporting from '../reporting.mjs';
import * as requestReceipts from '../request-receipts.mjs';
import * as runner from '../runner.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as secrets from '../secrets.mjs';
import * as sessions from '../sessions.mjs';
import * as taskContext from '../task-context.mjs';
import * as taskReports from '../task-reports.mjs';
import * as testScope from '../test-scope.mjs';
import * as testingMod from '../testing/index.mjs';
import * as taskState from '../task-state.mjs';
import { checkStdinPipeAlive } from '../win32.mjs';
import { register as registerCaseEditing } from './case-editing.mjs';
import * as caseFolders from '../case-folders.mjs';
import { register as registerCaseFolders } from './case-folders.mjs';
import { register as registerCasePlans } from './case-plans.mjs';
import { register as registerCoverageRoutes } from './coverage-routes.mjs';
import { register as registerData } from './data.mjs';
import { register as registerDiagnostics } from './diagnostics.mjs';
import { register as registerExecutionRequests } from './execution-requests.mjs';
import { register as registerHostContext } from './host-context.mjs';
import { DashboardApp, FileResponse, HttpException, JSONResponse, Response } from './http.mjs';
import { etagMatches } from './http-cache.mjs';
import * as jobs from './jobs.mjs';
import { register as registerLoadTesting } from './load-testing.mjs';
import * as metrics from './metrics.mjs';
import * as metricsCache from './metrics-cache.mjs';
import { register as registerProjectMaterials } from './project-materials.mjs';
import { register as registerProjectSettings, sessionSummaryForProject } from './project-settings.mjs';
import { register as registerRuns } from './runs.mjs';
import * as scheduler from './scheduler.mjs';
import { register as registerStateEvents } from './state-events.mjs';
import { register as registerSync } from './sync.mjs';
import { mountUi } from './ui-assets.mjs';
import * as jev from '../jev.mjs';
import { navigationCommands } from '../recorder/navigation.mjs';
import * as jevExplore from '../jev-explore.mjs';

const THIS_DIR = fileURLToPath(new URL('.', import.meta.url));
const MAIN_MJS = resolve(THIS_DIR, '..', 'main.mjs');
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', ...(browserConfig.isManagedLoopbackBlocked() ? [browserConfig.LOOPBACK_IPV4_ALIAS, browserConfig.LOOPBACK_LOCALHOST_ALIAS] : [])]);

function readPackageVersion() {
  for (const candidate of [join(paths.SKILL, '..', 'package.json'), join(paths.SKILL, '..', '..', 'package.json'), join(paths.APP, 'package.json')]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version) return parsed.version;
    } catch {
      // Try next package manifest.
    }
  }
  return '3.4.11';
}

const __version__ = readPackageVersion();
const BASE64_URL = /^[+/_a-zA-Z0-9-]*={0,2}$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const RAW_DENIED = new Set([
  'install', 'upgrade', 'update', 'doctor', 'skills', 'connect', 'dashboard', 'auth', 'state', 'cookies',
  'storage', 'network', 'record', 'flow', 'mcp', 'chat', 'batch', 'pdf', 'har', 'download',
]);
const RAW_ALLOWED_COMMANDS = new Set([
  'open', 'navigate', 'goto', 'reload', 'back', 'forward',
  'snapshot', 'discover', 'diag', 'click', 'dblclick', 'hover', 'focus',
  'fill', 'type', 'select', 'check', 'uncheck', 'press',
  'upload', 'drag', 'wait', 'assert', 'dialog', 'captcha',
  'auth-transfer', 'tab', 'scroll', 'scrollintoview', 'mouse',
  'get', 'is', 'set', 'screenshot', 'diag', 'eval', 'draft',
  'shadow', 'frame', 'context', 'restart', 'auto', 'steps', 'run-cases', 'close',
]);
const RAW_DENIED_FLAGS = new Set([
  '--provider', '-p', '--proxy', '--cdp', '--auto-connect', '--config', '--executable-path', '--args',
  '--allowed-domains', '--state', '--profile', '--session', '--headers', '--extension', '--init-script',
  '--restore', '--capture', '--namespace', '--engine',
]);
const RAW_BARE_REF_RE = /^(?:f\d+)?e\d+$/i;
const RAW_TARGETED_NO_VAL = new Set(['click', 'dblclick', 'hover', 'focus', 'check', 'uncheck', 'scrollintoview']);
const RAW_TARGETED_WITH_VAL = new Set(['fill', 'type', 'select']);
const RAW_FIXED_THREE_ARG_OPS = new Set(['fill', 'type']);
const RAW_INTERACTIVE_OPS = new Set([
  'click', 'dblclick', 'hover', 'focus', 'check', 'uncheck', 'scrollintoview',
  'fill', 'type', 'select', 'upload', 'captcha', 'dialog', 'press', 'drag',
]);
const SUBMIT_ENVELOPE_KEYS = new Set([
  'project_id', 'from_browser_draft', 'browser_session', 'wait', 'wait_seconds',
  'plan', 'update', 'update_expected', 'headed', 'idempotency_key', 'request_id',
  'binding_id', 'binding_token', 'task_session_id', 'host', 'host_session_id', 'item', 'bug', 'defer_verify',
]);

export function deleteCasesPayload(items) {
  const deleted = [];
  const errors = [];
  const grouped = new Map();
  for (const item of items) {
    const pid = item?.project_id;
    const cid = item?.case_id;
    if (typeof pid !== 'string' || !pid || typeof cid !== 'string' || !cid) {
      errors.push({ project_id: pid ?? null, case_id: cid ?? null, message: '缺少 project_id 或 case_id' });
      continue;
    }
    if (!grouped.has(pid)) grouped.set(pid, []);
    grouped.get(pid).push(cid);
  }
  for (const [pid, caseIds] of grouped.entries()) {
    try {
      const res = deletion.deleteCases(pid, caseIds);
      for (const cid of res.deleted || []) deleted.push({ project_id: pid, case_id: cid });
      for (const cid of res.not_found || []) errors.push({ project_id: pid, case_id: cid, message: `用例 ${cid} 不存在` });
    } catch (error) {
      for (const cid of caseIds) errors.push({ project_id: pid, case_id: cid, message: error.message });
    }
  }
  return { deleted, errors };
}

export function deleteRunsPayload(runIds) {
  const deleted = [];
  const errors = [];
  const grouped = new Map();
  for (const rawId of runIds) {
    const runId = String(rawId || '').trim();
    if (!runId) continue;
    const row = database.one('SELECT id, project_id, status FROM runs WHERE id = ?', [runId]);
    if (!row) {
      errors.push({ run_id: runId, message: '运行不存在' });
      continue;
    }
    if (row.status === 'Queued' || row.status === 'Running') {
      try { jobs.cancel(runId); } catch { /* Proceed to deletion attempt even if cancel raced completion. */ }
    }
    if (!grouped.has(row.project_id)) grouped.set(row.project_id, []);
    grouped.get(row.project_id).push(runId);
  }
  for (const [pid, ids] of grouped.entries()) {
    try {
      const res = deletion.deleteRuns(pid, ids);
      for (const rid of res.deleted || []) deleted.push(rid);
    } catch (error) {
      for (const rid of ids) errors.push({ run_id: rid, message: error.message });
    }
  }
  return { deleted, errors };
}

export function scopeOf(request) {
  const q = request.query_params;
  const filters = {};
  for (const key of ['phase', 'outcome', 'business', 'performance', 'quality', 'evidence', 'report', 'delivery']) {
    const val = q.get(key);
    if (val) filters[key] = val;
  }
  return metrics.Scope.parse(q.get('projects'), q.get('start'), q.get('end'), {
    cycle: q.get('cycle', 'current'),
    ...filters,
  });
}

export function page(request, defaultLimit = 50) {
  const q = request.query_params;
  const limitRaw = q.get('limit');
  const offsetRaw = q.get('offset');
  const limit = limitRaw === null ? defaultLimit : Number.parseInt(limitRaw, 10);
  const offset = offsetRaw === null ? 0 : Number.parseInt(offsetRaw, 10);
  if (!Number.isInteger(limit) || !Number.isInteger(offset)) throw new Error('分页参数必须是整数');
  return [Math.max(1, Math.min(200, limit)), Math.max(0, offset)];
}

export function caseView(projectId, caseObj) {
  const view = {};
  for (const k of ['id', 'kind', 'title', 'module', 'priority', 'risk', 'revision', 'expected']) view[k] = caseObj[k];
  view.project_id = projectId;
  view.depends_on = projects.dependsOn(caseObj);
  view.replayable = ir.is_replayable(caseObj);
  view.category = caseObj.extensions?.category || '';
  view.sync = caseObj.extensions?.sync ?? null;

  const scope = new metrics.Scope([projectId]);
  const [latest, state] = metrics.snapshot(scope, (snap) => {
    const connection = snap.connection;
    const row = connection.prepare(
      'SELECT r.* FROM results r JOIN runs u ON u.id=r.run_id WHERE r.project_id=? AND r.case_id=? '
      + `AND r.prerequisite=0 AND u.trigger!='login' AND u.family!='load' AND ${metrics._cycle(scope, 'u')} `
      + 'ORDER BY r.id DESC LIMIT 1',
    ).get(projectId, caseObj.id);
    const latestRow = row ? { ...row } : null;
    const st = latestRow ? taskState.currentResult(projectId, caseObj, latestRow, { connection }) : null;
    return [latestRow, st];
  });
  const current = Boolean(state?.current);
  view.state = state;
  view.last_state = state;
  view.current = current;
  view.current_status = current ? metrics.historyStatus(state) : null;
  view.last_status = latest ? latest.status : null;

  if (caseObj.kind === 'ui') {
    const automation = caseObj.extensions?.automation || {};
    const projectInfo = projects.get(projectId);
    const activeEnv = projectInfo.environment || {};
    const baseUrl = activeEnv.base_url || projectInfo.base_url || '';
    const rawStart = automation.start_url || '';
    view.start_url = rawStart && baseUrl && !rawStart.includes('{{')
      ? ir.absolute_url(rawStart, baseUrl)
      : rawStart;
    const stepView = (stageAutomation) => [...(stageAutomation.actions || []), ...(stageAutomation.assertions || [])].map((s) => {
      const isCheck = 'assertion' in s;
      const text = s.name || ir.describe(s);
      const action = s.action;
      const kind = isCheck ? 'check' : (['goto', 'reload', 'tab_new', 'tab_switch', 'tab_close', 'tab_sync'].includes(action) ? 'nav' : 'action');
      const label = isCheck ? '断言' : (ir.ACTION_NAMES[action] || action || '操作');
      const detail = !isCheck && text.startsWith(`${label} `) ? text.slice(label.length + 1) : text;
      return { text, check: isCheck, kind, label, detail, locators: ir.locators(s).map((loc) => ir.describe_locator(loc)) };
    });
    view.steps = stepView(automation);
    // Setup stages (a shared navigation path, a data chain) replay first; the detail drawer lists them before the case's own steps.
    view.setup_cases = (Array.isArray(automation.setup_cases) ? automation.setup_cases : []).filter(isRecord).map((stage) => {
      const found = stage.case_id ? projects.findCase(projectId, stage.case_id) : null;
      return {
        case_id: stage.case_id,
        ...(found?.title ? { title: found.title } : {}),
        start_url: stage.automation?.start_url || '',
        steps: stepView(isRecord(stage.automation) ? stage.automation : {}),
      };
    });
  } else {
    view.request = {};
    for (const k of ['method', 'path', 'headers', 'params', 'json', 'form']) {
      if (caseObj[k] !== undefined && caseObj[k] !== null) view.request[k] = caseObj[k];
    }
    view.assertions = caseObj.assertions;
    view.extract = caseObj.extensions?.extract || {};
    view.traffic = caseObj.extensions?.traffic || 'business';
  }
  return view;
}

export async function demoSite(port = 8790) {
  let ticketDesk;
  try {
    ticketDesk = await import(pathToFileURL(join(paths.SKILL, 'examples', 'ticket-desk', 'server.mjs')).href);
  } catch (error) {
    runtimeLog.error('app', 'demo_site.import_failed', { exc: error });
    throw error;
  }
  try {
    return await ticketDesk.makeServer(port);
  } catch (error) {
    if (error?.code === 'EADDRINUSE' || error?.code === 'EACCES') {
      runtimeLog.warn('app', 'demo_site.port_busy', { port, err: error.message });
      return null;
    }
    runtimeLog.error('app', 'demo_site.start_failed', { port, exc: error });
    throw error;
  }
}

function warmMetrics() {
  try {
    metrics.runs(new metrics.Scope());
    metrics.summary(new metrics.Scope());
  } catch (error) {
    runtimeLog.warn('app', 'metrics.warmup_failed', { exc: error });
  }
}

function httpOrigin(value) {
  if (!value || /\s/.test(value)) return null;
  let parsed;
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

function originHost(originKey) {
  return originKey.slice(originKey.indexOf(':') + 1, originKey.lastIndexOf(':'));
}

function identityHeader(request, name) {
  const encoded = request.headers.get(`${name}-b64`);
  if (encoded === null || encoded === undefined) return request.headers.get(name);
  if (!BASE64_URL.test(encoded) || encoded.replace(/=+$/, '').length % 4 === 1) {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
  const buf = Buffer.from(encoded, 'base64');
  if (buf.toString('base64url') !== encoded.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')) {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
  try {
    return UTF8_DECODER.decode(buf);
  } catch {
    throw new Error('会话标识的 Base64 UTF-8 编码无效');
  }
}

function decodeIdentityHeader(request, name) {
  if (!request?.headers || typeof request.headers.get !== 'function') return '';
  try {
    return String(identityHeader(request, name) || '').trim();
  } catch {
    return String(request.headers.get(name) || '').trim();
  }
}

function logHttp(method, path, status, started, { errorCode = null, errorMsg = null, exc = null } = {}) {
  const ms = runtimeLog.elapsedMs(started);
  const req = `${method} ${path}`;
  if (exc !== null || status >= 500) {
    runtimeLog.error('http', 'http.5xx', { exc, req, status, ms, code: errorCode, err: errorMsg });
    return;
  }
  if (status >= 400 && status < 500) {
    if (status === 404 && !path.startsWith('/api/')) return;
    runtimeLog.warn('http', 'http.4xx', { req, status, ms, code: errorCode, err: errorMsg });
    return;
  }
  if (ms >= 2000 && path !== '/api/events' && path !== '/api/bridge' && path !== '/api/browser/raw' && !path.endsWith('/download')) {
    runtimeLog.warn('http', 'http.slow', { req, status, ms });
  }
}

const _workflowTableReady = new Set();

function ensureWorkflowRequestsTable() {
  const dbFile = database.databasePath();
  if (_workflowTableReady.has(dbFile) && isFile(dbFile)) return;
  const exists = database.withConnection((conn) => database.hasTable(conn, 'workflow_requests'));
  if (!exists) {
    database.withConnection((conn) => {
      conn.exec(requestReceipts.SCHEMA);
    });
    database.init();
  }
  _workflowTableReady.add(dbFile);
}

const WORKFLOW_DIRECT_ACTIONS = Object.freeze({
  '/api/plans/write': 'plan.write',
  '/api/plans/append': 'plan.append',
  '/api/scope/set': 'scope.set',
  '/api/cases/submit': 'case.submit',
  '/api/reports/build': 'report.build',
});

function matchWorkflowReceiptAction(method, trimmedPath) {
  if (method !== 'POST') return null;
  if (Object.hasOwn(WORKFLOW_DIRECT_ACTIONS, trimmedPath)) return WORKFLOW_DIRECT_ACTIONS[trimmedPath];
  const projMatch = /^\/api\/projects\/[^/]+\/(cases\/submit|inventory\/scan|design\/generate|design\/review|design\/append|regression\/prepare)$/.exec(trimmedPath);
  if (projMatch) {
    return projMatch[1] === 'cases/submit' ? 'case.submit' : projMatch[1].replace('/', '.');
  }
  if (/^\/api\/runs\/[^/]+\/cancel$/.test(trimmedPath)) return 'run.cancel';
  if (/^\/api\/task-reports\/[^/]+\/retry$/.test(trimmedPath)) return 'report.retry';
  return null;
}

async function beginWorkflowReceipt(request, trimmedPath, wfAction, hostSessionId, agentId) {
  let rawBuf = null;
  try {
    rawBuf = await request.body();
  } catch {
    return { track: null, earlyResponse: null };
  }
  if (!rawBuf?.length) return { track: null, earlyResponse: null };
  let parsedBody = null;
  try {
    parsedBody = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    return { track: null, earlyResponse: null };
  }
  const rawKey = isRecord(parsedBody) && typeof parsedBody.idempotency_key === 'string'
    ? parsedBody.idempotency_key.trim()
    : '';
  if (!rawKey) return { track: null, earlyResponse: null };

  const effectiveAgent = agentId && agentId !== 'main' ? agentId : '';
  const receiptScope = effectiveAgent
    ? JSON.stringify(['dsh', hostSessionId, effectiveAgent])
    : JSON.stringify(['dsh', hostSessionId]);
  const { idempotency_key: _dropKey, ...hashPayload } = parsedBody;
  const payloadForHash = { path: trimmedPath, body: hashPayload };
  ensureWorkflowRequestsTable();

  try {
    const existing = database.withConnection((conn) =>
      database.transaction(conn, () => {
        if (wfAction === 'report.build') {
          const fp = requestReceipts.digest({ action: wfAction, payload: payloadForHash });
          conn.prepare(
            'INSERT INTO workflow_requests(scope,request_key,payload_hash,action,state,created_at) VALUES(?,?,?,?,?,?) '
            + "ON CONFLICT(scope,request_key) DO UPDATE SET payload_hash=excluded.payload_hash,action=excluded.action,state='pending'",
          ).run(receiptScope, rawKey, fp, wfAction, 'pending', database.now());
          return null;
        }
        return requestReceipts.request(conn, receiptScope, rawKey, wfAction, payloadForHash);
      }),
    );
    if (existing && existing.state === 'completed') {
      return {
        track: null,
        earlyResponse: new JSONResponse(requestReceipts.replay(existing), {
          status_code: 200,
          headers: { 'Cache-Control': 'no-store' },
        }),
      };
    }
    return { track: { scope: receiptScope, key: rawKey }, earlyResponse: null };
  } catch (error) {
    if (error?.code === 'idempotency_conflict') {
      const msg = String(error.message || error);
      return {
        track: null,
        errorCode: 'idempotency_conflict',
        errorMsg: msg,
        earlyResponse: new JSONResponse(
          { detail: msg, error: msg, code: 'idempotency_conflict', details: error.details || {} },
          { status_code: 409, headers: { 'Cache-Control': 'no-store' } },
        ),
      };
    }
    throw error;
  }
}

function clearPendingWorkflowReceipt(track) {
  if (!track) return;
  try {
    database.execute(
      "DELETE FROM workflow_requests WHERE scope = ? AND request_key = ? AND state = 'pending'",
      [track.scope, track.key],
    );
  } catch {
    // Ignore cleanup errors on degraded handles.
  }
}

function finalizeWorkflowReceipt(track, response) {
  if (!track) return;
  const status = response?.status_code ?? 200;
  if (status >= 200 && status < 300 && response?.content?.length) {
    try {
      const parsedOut = JSON.parse(response.content.toString('utf8'));
      database.withConnection((conn) =>
        database.transaction(conn, () => requestReceipts.receipt(conn, track.scope, track.key, parsedOut)),
      );
      return;
    } catch {
      // Fall through if response payload is non-JSON.
    }
  }
  if (status >= 400) {
    clearPendingWorkflowReceipt(track);
  }
}

function makeRequestGuardMiddleware(dashboard, port) {
  return async (request, next) => {
    const started = performance.now();
    const authority = request.headers.get('host', '');
    const requestOrigin = httpOrigin(`${request.url.scheme}://${authority}`);
    if (requestOrigin === null) return new JSONResponse({ detail: '请求地址无效' }, { status_code: 400 });
    const role = dashboard.state.role;
    const reqHost = originHost(requestOrigin);
    const reqPath = request.url.path;
    if (role === 'dev' && !LOCAL_HOSTS.has(reqHost)) {
      return new JSONResponse({ detail: '仅允许本机访问' }, { status_code: 403 });
    }
    const trimmedPath = reqPath.replace(/\/+$/, '');
    if (role === 'center' && (trimmedPath === '/api/bridge' || trimmedPath === '/api/browser/raw')
        && (!LOCAL_HOSTS.has(reqHost) || !request.client || !LOCAL_HOSTS.has(request.client.host))) {
      return new JSONResponse({ detail: '代为执行功能仅允许本机调用' }, { status_code: 403 });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.get('origin');
      const allowed = role === 'center'
        ? new Set([requestOrigin])
        : new Set([...LOCAL_HOSTS].map((h) => `http:${h}:${port}`));
      if ((origin && !allowed.has(httpOrigin(origin))) || request.headers.get('sec-fetch-site') === 'cross-site') {
        return new JSONResponse({ detail: '拒绝跨站请求' }, { status_code: 403 });
      }
    }
    let sessionId;
    let guardHostSessionId = '';
    let guardAgentId = '';
    try {
      sessionId = identityHeader(request, 'x-autoskill-session');
      guardHostSessionId = identityHeader(request, 'x-autoskill-host-session') || '';
      guardAgentId = identityHeader(request, 'x-autoskill-agent-id') || '';
    } catch (error) {
      return new JSONResponse({ detail: error.message, code: 'validation_error' }, { status_code: 400 });
    }

    if (guardAgentId && (guardHostSessionId || sessionId) && reqPath.startsWith('/api/projects/')) {
      const bindingHdr = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
      const existingDraft =
        browserDraft.findDraftForHostSession(guardHostSessionId, {
          taskSessionId: sessionId || '',
          agentId: guardAgentId,
          ...(bindingHdr ? { bindingId: bindingHdr } : {}),
        })
        || (sessionId
          ? browserDraft.findDraftForHostSession(guardHostSessionId, { taskSessionId: sessionId })
          : null);
      if (existingDraft?.session && (!existingDraft.agent_id || existingDraft.agent_id === guardAgentId)) {
        if (typeof browserDraft.recordDraftMetadata === 'function') {
          browserDraft.recordDraftMetadata(existingDraft.session, {
            hostSessionId: guardHostSessionId,
            taskSessionId: sessionId || existingDraft.task_session_id || '',
            agentId: guardAgentId,
            ...(bindingHdr ? { bindingId: bindingHdr } : {}),
          });
        } else {
          browserDraft.updateSnapshot(existingDraft.session, {
            url: existingDraft.last_url || existingDraft.start_url || '',
            projectId: existingDraft.project_id || '',
            hostSessionId: guardHostSessionId,
            taskSessionId: sessionId || existingDraft.task_session_id || '',
            agentId: guardAgentId,
            agent_id: guardAgentId,
          });
        }
      }
    }

    let receiptTrack = null;
    const wfAction = guardHostSessionId ? matchWorkflowReceiptAction(request.method, trimmedPath) : null;
    if (wfAction) {
      const preflight = await beginWorkflowReceipt(request, trimmedPath, wfAction, guardHostSessionId, guardAgentId);
      if (preflight.earlyResponse) {
        logHttp(request.method, reqPath, preflight.earlyResponse.status_code, started, {
          errorCode: preflight.errorCode ?? null,
          errorMsg: preflight.errorMsg ?? null,
        });
        return preflight.earlyResponse;
      }
      receiptTrack = preflight.track;
    }

    let response;
    try {
      response = await taskContext.withSession(sessionId ?? null, () => next());
    } catch (error) {
      clearPendingWorkflowReceipt(receiptTrack);
      logHttp(request.method, reqPath, 500, started, {
        errorCode: request.state.error_code ?? null,
        errorMsg: request.state.error_msg ?? null,
        exc: error,
      });
      throw error;
    }

    finalizeWorkflowReceipt(receiptTrack, response);

    if (reqPath.startsWith('/api/') && response) {
      for (const existing of Object.keys(response.headers)) {
        if (existing.toLowerCase() === 'cache-control') delete response.headers[existing];
      }
      response.headers['Cache-Control'] = 'no-store';
    }

    logHttp(request.method, reqPath, response?.status_code ?? 200, started, {
      errorCode: request.state.error_code ?? null,
      errorMsg: request.state.error_msg ?? null,
    });
    return response;
  };
}

function rawBrowserLaunch(headed, insecureTls = false) {
  return { ...agent.launchArgs([], null, insecureTls), headed: headed ?? browserConfig.headed() };
}

const browserModeFile = (browserSession) => join(paths.browserControl(), `${browserSession}.mode.json`);

function readBrowserMode(browserSession) {
  try {
    const data = JSON.parse(readFileSync(browserModeFile(browserSession), 'utf8'));
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function clearBrowserMode(browserSession) {
  _discoveredPlaybooksCache.delete(browserSession);
  try { unlinkSync(browserModeFile(browserSession)); } catch { /* Ignore missing file. */ }
}

function writeBrowserMode(browserSession, pid, headed, insecureTls, viewport1080 = false) {
  if (pid === null || pid === undefined) {
    clearBrowserMode(browserSession);
    return;
  }
  try {
    mkdirSync(paths.browserControl(), { recursive: true });
    writeFileSync(
      browserModeFile(browserSession),
      JSON.stringify({ pid, headed: Boolean(headed), insecure_tls: Boolean(insecureTls), viewport_1080: Boolean(viewport1080) }),
      'utf8',
    );
  } catch {
    // Ignore mode persistence errors.
  }
}

const RAW_LAUNCH_COMMANDS = new Set(['open', 'navigate', 'goto', 'close', 'tab', 'connect']);
const rawBrowserQueues = new Map();

async function withRawBrowserQueue(browserSession, work) {
  const prev = rawBrowserQueues.get(browserSession) || Promise.resolve();
  let release;
  const next = new Promise((res) => { release = res; });
  const tail = prev.catch(() => { /* ignore previous error */ }).then(() => next);
  rawBrowserQueues.set(browserSession, tail);
  await prev.catch(() => { /* ignore previous error */ });
  try {
    return await work();
  } finally {
    release();
    if (rawBrowserQueues.get(browserSession) === tail) rawBrowserQueues.delete(browserSession);
  }
}

function needsBrowserRestart(existingPid, mode, insecureTls) {
  if (!existingPid) return false;
  if (!mode || mode.pid !== existingPid) return Boolean(insecureTls);
  return Boolean(insecureTls && !mode.insecure_tls);
}

function projectWantsInsecureTls(args, projectId) {
  if (projectId) {
    const config = projects.config(projectId);
    const target = ['open', 'navigate', 'goto'].includes(args[0]) && args.length > 1 ? args[1] : null;
    return ir.ignore_https_errors(projects.with_environment(config, projects.environment_of(config)), target);
  }
  if (!['open', 'navigate', 'goto'].includes(args[0]) || args.length < 2) return false;
  if (!/^https?:\/\//i.test(args[1])) return false;
  const origin = ir.origin_of(args[1]);
  for (const project of projects.listProjects()) {
    const allowed = [project.base_url, ...(project.allowed_origins || [])];
    if (allowed.includes(origin)) return ir.ignore_https_errors(projects.config(project.id), args[1]);
  }
  return ir.ignore_https_errors({}, args[1]);
}

function evalResult(value) {
  return isRecord(value) ? value.result : value;
}

const MODAL_DISMISS_TEXT_RE = /^(?:知道了|我知道了|确定|确认|关闭|取消|跳过|暂不|以后再说|不再提示|好的|明白|ok|close|got\s*it|dismiss|skip)$/i;
const recentFrameContext = new Map();

function extractRulesByKind(raw, kind) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((item) => isRecord(item) && item.kind === kind);
  if (!isRecord(raw)) return [];
  if (Array.isArray(raw[kind])) return raw[kind].filter(isRecord);
  if (Array.isArray(raw[`${kind}s`])) return raw[`${kind}s`].filter(isRecord);
  if (Array.isArray(raw.rules)) return raw.rules.filter((item) => isRecord(item) && item.kind === kind);
  return [];
}

function safeSiteKnowledgeDigest(projectId, { url = '', route = '', maxChars = 800 } = {}) {
  if (!projectId || typeof knowledgeSync.buildSiteKnowledgeDigest !== 'function') return null;
  try {
    const digest = knowledgeSync.buildSiteKnowledgeDigest(projectId, { url, route, maxChars });
    if (typeof digest === 'string') return digest.trim() || null;
    if (isRecord(digest) && Object.keys(digest).length) return digest;
  } catch { /* best-effort knowledge digest */ }
  return null;
}

function safeLookupRuntimeRules(projectId, { url = '', route = '', overlaySelector = '' } = {}) {
  if (!projectId || typeof knowledgeSync.lookupRuntimeRules !== 'function') return null;
  try {
    return knowledgeSync.lookupRuntimeRules(projectId, { url, route, overlaySelector }) ?? null;
  } catch {
    return null;
  }
}

function safeQueryErrorQuirks(projectId, { route = '', errorCode = '', target = '', limit = 2 } = {}) {
  if (!projectId || typeof knowledgeSync.queryErrorQuirks !== 'function') return [];
  try {
    const res = knowledgeSync.queryErrorQuirks(projectId, { route, errorCode, target, limit });
    const list = Array.isArray(res)
      ? res
      : (Array.isArray(res?.items) ? res.items : (Array.isArray(res?.matches) ? res.matches : (Array.isArray(res?.quirks) ? res.quirks : [])));
    return list.filter(Boolean).slice(0, limit);
  } catch {
    return [];
  }
}

function safeDistillModalDismissal(projectId, payload) {
  if (!projectId || typeof knowledgeSync.distillModalDismissal !== 'function') return null;
  try {
    return knowledgeSync.distillModalDismissal(projectId, payload) ?? null;
  } catch {
    return null;
  }
}

function safeDistillFrameMap(projectId, payload) {
  if (!projectId || typeof knowledgeSync.distillFrameMap !== 'function') return null;
  try {
    return knowledgeSync.distillFrameMap(projectId, payload) ?? null;
  } catch {
    return null;
  }
}

function safeDistillNavPrefix(projectId, payload) {
  if (!projectId || typeof knowledgeSync.distillNavPrefix !== 'function') return null;
  try {
    return knowledgeSync.distillNavPrefix(projectId, payload) ?? null;
  } catch {
    return null;
  }
}

function safeDistillDiagBug(projectId, payload) {
  if (!projectId || typeof knowledgeSync.distillDiagBug !== 'function') return null;
  try {
    return knowledgeSync.distillDiagBug(projectId, payload) ?? null;
  } catch {
    return null;
  }
}

function autoDistillDiagFindings(projectId, diagResult, draft = null) {
  if (!projectId || !isRecord(diagResult)) return 0;
  const seen = new Set();
  const caseId = String(draft?.design_id || '').trim();
  const pushFinding = ({ url = '', httpStatus = 0, contentType = '', symptom = '' }) => {
    const route = url ? observedTestIds.routeKey(url) : (draft?.last_url ? observedTestIds.routeKey(draft.last_url) : '');
    const key = `${route}|${httpStatus}|${contentType}|${symptom.slice(0, 40)}`;
    if (!route || seen.has(key) || seen.size >= 5) return;
    seen.add(key);
    safeDistillDiagBug(projectId, { route, httpStatus, contentType, symptom, caseId });
  };
  const anomalies = Array.isArray(diagResult.anomalies) ? diagResult.anomalies : [];
  for (const item of anomalies) {
    if (!isRecord(item)) continue;
    const status = Number(item.status ?? 0);
    const mime = String(item.contentType || '').toLowerCase().split(';', 1)[0].trim();
    const isZero = item.kind === 'zero_byte_document' || (item.contentLength !== null && String(item.contentLength ?? '').trim() === '0');
    const isOctet = mime === 'application/octet-stream' || item.kind === 'non_html_document';
    if (status >= 500 && status < 600) {
      pushFinding({ url: item.url || item.frameUrl, httpStatus: status, contentType: mime, symptom: `HTTP ${status} 服务端异常` });
    } else if (isOctet) {
      pushFinding({ url: item.url || item.frameUrl, httpStatus: status || 200, contentType: mime || 'application/octet-stream', symptom: 'iframe/文档返回非 HTML 下载流（application/octet-stream）' });
    } else if (isZero) {
      pushFinding({ url: item.url || item.frameUrl, httpStatus: status || 200, contentType: mime, symptom: '0 字节空白文档响应' });
    }
  }
  const downloads = Array.isArray(diagResult.downloads) ? diagResult.downloads : [];
  for (const dl of downloads) {
    if (!isRecord(dl)) continue;
    pushFinding({
      url: dl.url,
      httpStatus: 200,
      contentType: 'application/octet-stream',
      symptom: `页面触发意外文件下载${dl.suggestedFilename ? `（${dl.suggestedFilename}）` : ''}`,
    });
  }
  return seen.size;
}

function parseDiagRecentArg(args) {
  let recent = 20;
  for (let i = 1; i < args.length; i += 1) {
    const tok = String(args[i] ?? '').trim();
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

function buildSavedPrefixes(projectId, savedPaths, { url = '', route = '' } = {}) {
  const prefixes = [];
  const seen = new Set();
  for (const p of Array.isArray(savedPaths) ? savedPaths : []) {
    if (!isRecord(p) || !p.route) continue;
    const key = `path:${p.route}:${p.frame_key || ''}`;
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
  const rules = safeLookupRuntimeRules(projectId, { url, route });
  for (const rule of extractRulesByKind(rules, 'nav_prefix')) {
    const rRoute = String(rule.route || '').trim();
    const frameSel = String(rule.frame_selector || rule.frameSelector || '').trim();
    const key = `kb:${rRoute}:${frameSel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    prefixes.push({
      source: 'kb',
      ...(rule.key ? { key: rule.key } : {}),
      ...(rule.module ? { module: rule.module } : {}),
      ...(rRoute ? { route: rRoute } : {}),
      ...(frameSel ? { frame_selector: frameSel } : {}),
      ...(rule.entry_url || rule.entryUrl ? { entry_url: rule.entry_url || rule.entryUrl } : {}),
      steps_count: Array.isArray(rule.prefix_actions ?? rule.prefixActions)
        ? (rule.prefix_actions ?? rule.prefixActions).length
        : 0,
    });
  }
  return prefixes.slice(0, 12);
}

function extractRecentNavFromDraft(draft) {
  const steps = Array.isArray(draft?.steps) ? draft.steps.filter(isRecord) : [];
  const prefixActions = [];
  const menuPath = [];
  for (const step of steps) {
    if (Object.hasOwn(step, 'assertion') || !PATH_NAV_ACTIONS.has(step.action)) continue;
    if (Array.isArray(step.context) && step.context.some((seg) => seg?.kind === 'frame')) break;
    prefixActions.push(structuredClone(step));
    const label = step.locators?.find((l) => l?.name || l?.by === 'text')?.name
      || step.locators?.find((l) => l?.by === 'text')?.value
      || '';
    if (label && !menuPath.includes(label)) menuPath.push(String(label).slice(0, 40));
    if (prefixActions.length >= 6) break;
  }
  return { prefixActions, menuPath };
}

function browserErrorResponse(error, { code = 'browser_error', projectId = '', route = '', target = '', diagnostics = null } = {}) {
  let text = String(error?.message || error);
  let outCode = error?.autoskillCode || code;
  if (text.startsWith('Unknown command:')) {
    text += '；使用 open/navigate、snapshot、auto、discover、diag、click、fill、press、assert、wait、restart、eval、get url、tab list；不要猜命令。';
  } else if (text.includes('Unknown ref')) {
    outCode = 'stale_ref';
    text += '；先 ["snapshot"] 更新引用并检查弹窗，保持原会话，不关闭重开浏览器。';
  } else if (text === DIALOG_BLOCKED) {
    text = error?.autoskillHint ? text.replace(/\s*Resolve it with.*$/s, '') + error.autoskillHint
      : text + '；浏览器确认框正挡着页面，先处理它：["dialog","accept"] 点确定，["dialog","dismiss"] 点取消。';
  } else if (text.includes('No dialog is showing')) {
    text = '现在没有浏览器确认框。页面里的弹窗是普通元素，直接点它上面的按钮；用 ["snapshot"] 看页面。';
  } else if (text.includes('covered by') || text.includes('intercepts pointer events')) {
    if (outCode === 'browser_error') outCode = 'target_occluded';
    text += error?.autoskillHint ?? '；目标被遮罩或弹窗挡住：请先 ["snapshot"] 查看并关闭遮罩/弹窗后再操作目标元素，保持原会话，严禁盲猜改点其他元素。';
  } else if (error?.autoskillHint) {
    text += error.autoskillHint;
  } else if (/Invalid selector '@e\d+'/.test(text)) {
    text += '；-s 后面写 CSS 选择器，不能写 @编号。iframe 里的内容已经在 ["snapshot"] 结果里：第二层 iframe 的控件单列在末尾，直接用那里的 @编号 操作。';
  } else if (text.includes('Illegal return statement')) {
    text += '；eval --stdin 传完整表达式，多语句使用 (() => { ... })()。';
  }
  if (outCode === 'browser_error' && (/did not match any element|未找到|not found/i.test(text))) {
    outCode = 'locator_not_found';
  }
  const mergedDiag = isRecord(diagnostics)
    ? diagnostics
    : (isRecord(error?.autoskillDiagnostics) ? error.autoskillDiagnostics : null);
  const knownQuirks = projectId && ['target_occluded', 'locator_not_found', 'stale_ref', 'assertion_failed'].includes(outCode)
    ? safeQueryErrorQuirks(projectId, { route, errorCode: outCode, target, limit: 2 })
    : [];
  return new JSONResponse({
    ok: false,
    code: outCode,
    error: text,
    detail: text,
    ...(mergedDiag && Object.keys(mergedDiag).length ? { diagnostics: mergedDiag } : {}),
    ...(knownQuirks.length ? { known_quirks: knownQuirks } : {}),
  }, { status_code: 400 });
}

function solveCaptchaIsolated(pngBytes, timeout = 20.0) {
  const runTimeoutMs = Math.max(1000, Math.min(Number(timeout), 20.0) * 1000);
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'captcha-'));
  const tmpPng = join(folder, 'captcha.png');
  writeFileSync(tmpPng, pngBytes);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [MAIN_MJS, 'captcha', tmpPng], {
      env: paths.childEnv({ AUTOSKILL_BRIDGE: 'off' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, runTimeoutMs);
    timer.unref();
    child.once('error', (err) => {
      clearTimeout(timer);
      rmSync(folder, { recursive: true, force: true });
      rejectPromise(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      rmSync(folder, { recursive: true, force: true });
      if (timedOut) {
        rejectPromise(new Error('验证码识别超时'));
        return;
      }
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      let parsed = null;
      if (trimmedOut) {
        try { parsed = JSON.parse(trimmedOut); } catch { parsed = null; }
      }
      if (isRecord(parsed)) {
        if (code === 0 && typeof parsed.text === 'string' && parsed.text.trim()) {
          resolvePromise(parsed.text.trim());
          return;
        }
        if (parsed.error) {
          rejectPromise(new Error(String(parsed.error)));
          return;
        }
      }
      if (code === 0 && trimmedOut) {
        const line = trimmedOut.split(/\r?\n/).pop().trim();
        if (line) {
          resolvePromise(line);
          return;
        }
      }
      rejectPromise(new Error((trimmedErr || trimmedOut || `验证码识别失败（退出码 ${code}）`).slice(0, 300)));
    });
  });
}

function decodeDataUrlPng(value) {
  if (typeof value === 'string' && value.startsWith('data:image/') && value.includes(',')) {
    try { return Buffer.from(value.split(',', 2)[1], 'base64'); } catch { return Buffer.alloc(0); }
  }
  return Buffer.alloc(0);
}

function looksLikeCssSelector(target) {
  if (!target || target.startsWith('@')) return false;
  return /[#.[\]>:+~=\s]/.test(target) || target.toLowerCase() === 'img' || target.toLowerCase() === 'canvas';
}

async function screenshotCaptchaTarget(browserSession, target, timeout) {
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'captcha-shot-'));
  const tmpPng = join(folder, 'captcha.png');
  try {
    try {
      await agent.callAsync(browserSession, ['screenshot', target, tmpPng], { timeout });
    } catch (error) {
      if (!(error instanceof agent.AgentError)) throw error;
    }
    if (isFile(tmpPng)) return readFileSync(tmpPng);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return Buffer.alloc(0);
}

async function captureExplicitCssCaptcha(browserSession, selector, timeout) {
  const inspectJs = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return JSON.stringify({kind: 'missing'});
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA') return JSON.stringify({kind: 'input'});
    if (tag !== 'IMG' && tag !== 'CANVAS') return JSON.stringify({kind: 'other'});
    try {
      if (tag === 'CANVAS') return JSON.stringify({kind: 'image', dataUrl: el.toDataURL('image/png')});
      const w = el.naturalWidth || el.width || el.clientWidth;
      const h = el.naturalHeight || el.height || el.clientHeight;
      if (!w || !h) return JSON.stringify({kind: 'empty'});
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(el, 0, 0, w, h);
      return JSON.stringify({kind: 'image', dataUrl: c.toDataURL('image/png')});
    } catch (_e) { return JSON.stringify({kind: 'tainted'}); }
  })()`;
  let raw;
  try {
    raw = evalResult(await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: inspectJs, timeout }));
  } catch (error) {
    if (error instanceof agent.AgentError) return [Buffer.alloc(0), false];
    throw error;
  }
  if (typeof raw === 'string' && raw.startsWith('data:image/')) return [decodeDataUrlPng(raw), false];
  let info = {};
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) info = parsed;
    } catch { info = {}; }
  } else if (isRecord(raw)) {
    info = raw;
  }
  if (info.kind === 'input') return [Buffer.alloc(0), true];
  if (info.kind === 'image') {
    const png = decodeDataUrlPng(info.dataUrl);
    if (png.length) return [png, false];
  }
  if (info.kind === 'tainted') return [await screenshotCaptchaTarget(browserSession, selector, timeout), false];
  return [Buffer.alloc(0), false];
}

const CAPTCHA_DISCOVER_JS = `(() => {
  const kw = /captcha|验证码|code|verify|kaptcha|checkcode|vcode|yzm|authcode|imgcode/i;
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) { parts.unshift('#' + esc(cur.id)); break; }
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) { if (sib.tagName === cur.tagName) idx += 1; sib = sib.previousElementSibling; }
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    const sel = parts.join(' > ');
    try { return (sel && document.querySelector(sel) === el) ? sel : ''; } catch (_e) { return ''; }
  };
  const isVisible = (el, minW, minH, maxW, maxH) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < minW || r.height < minH || r.width > maxW || r.height > maxH) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth === 0)) return false;
    return true;
  };
  let captchaInput = null;
  for (const inp of document.querySelectorAll('input')) {
    const t = (inp.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file'].includes(t)) continue;
    if (!isVisible(inp, 30, 14, 600, 120)) continue;
    const labelText = inp.id ? ((document.querySelector('label[for="' + esc(inp.id) + '"]') || {}).textContent || '') : '';
    const text = [inp.placeholder, inp.name, inp.id, inp.className, inp.getAttribute('aria-label'), labelText].join(' ');
    if (kw.test(text)) { captchaInput = inp; break; }
  }
  const nearSet = new Set();
  if (captchaInput) {
    let box = captchaInput.parentElement;
    for (let depth = 0; box && depth < 4; depth += 1, box = box.parentElement) {
      for (const el of box.querySelectorAll('img, canvas')) nearSet.add(el);
      if (nearSet.size > 0) break;
    }
  }
  let best = null;
  let bestScore = 0;
  for (const el of document.querySelectorAll('img, canvas')) {
    if (!isVisible(el, 20, 12, 600, 250)) continue;
    const r = el.getBoundingClientRect();
    const src = el.tagName === 'IMG' ? (el.getAttribute('src') || '') : '';
    const hay = [el.alt, el.title, el.className, el.id, el.getAttribute('name'), el.getAttribute('aria-label'), src].join(' ');
    let score = 0;
    if (kw.test(hay)) score += 100;
    if (nearSet.has(el)) score += 80;
    if (el.tagName === 'CANVAS') score += 40;
    if (el.tagName === 'IMG' && /^(data:image\\/|blob:)/i.test(src)) score += 35;
    const ratio = r.width / Math.max(1, r.height);
    if (ratio >= 1.2 && ratio <= 6.0 && r.width <= 320 && r.height <= 120) score += 20;
    if (score > bestScore) { bestScore = score; best = el; }
  }
  const inputSelector = captchaInput ? cssPath(captchaInput) : '';
  if (!best || bestScore < 35) return JSON.stringify({found: false, inputSelector});
  let dataUrl = '';
  let tainted = false;
  try {
    if (best.tagName === 'CANVAS') {
      dataUrl = best.toDataURL('image/png');
    } else {
      const r = best.getBoundingClientRect();
      const w = best.naturalWidth || best.width || Math.round(r.width);
      const h = best.naturalHeight || best.height || Math.round(r.height);
      if (w > 0 && h > 0) {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(best, 0, 0, w, h);
        dataUrl = c.toDataURL('image/png');
      }
    }
  } catch (_e) {
    tainted = true;
  }
  return JSON.stringify({found: true, dataUrl, tainted, selector: cssPath(best), inputSelector});
})()`;

async function autoDiscoverCaptcha(browserSession, timeout) {
  const raw = evalResult(await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: CAPTCHA_DISCOVER_JS, timeout }));
  if (typeof raw === 'string' && raw.startsWith('data:image/')) return [decodeDataUrlPng(raw), '', ''];
  let info = {};
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) info = parsed;
    } catch { info = {}; }
  } else if (isRecord(raw)) {
    info = raw;
  }
  const inputSelector = String(info.inputSelector || '');
  const imgSelector = String(info.selector || '');
  if (!info.found) return [Buffer.alloc(0), inputSelector, ''];
  let pngBytes = decodeDataUrlPng(info.dataUrl);
  if (!pngBytes.length && imgSelector) {
    pngBytes = await screenshotCaptchaTarget(browserSession, imgSelector, timeout);
  }
  return [pngBytes, inputSelector, imgSelector];
}

async function captureCaptchaImage(browserSession, imgTarget, inputTarget, timeout) {
  const useAuto = !imgTarget || imgTarget.toLowerCase() === 'auto' || (Boolean(inputTarget) && imgTarget === inputTarget);
  let fallbackTarget = '';
  if (!useAuto) {
    if (imgTarget.startsWith('@')) fallbackTarget = imgTarget;
    else if (looksLikeCssSelector(imgTarget)) {
      const [pngBytes, isInput] = await captureExplicitCssCaptcha(browserSession, imgTarget, timeout);
      if (pngBytes.length) return [pngBytes, '', imgTarget];
      if (!isInput) fallbackTarget = imgTarget;
    }
  }
  let pngBytes = Buffer.alloc(0);
  let autoInput = '';
  let discoveredImg = '';
  try {
    [pngBytes, autoInput, discoveredImg] = await autoDiscoverCaptcha(browserSession, timeout);
  } catch (error) {
    if (!(error instanceof agent.AgentError) || !fallbackTarget) throw error;
  }
  if (!pngBytes.length && fallbackTarget) {
    pngBytes = await screenshotCaptchaTarget(browserSession, fallbackTarget, timeout);
    discoveredImg = fallbackTarget;
  }
  return [pngBytes, autoInput, discoveredImg];
}

function toAgentSelector(token) {
  if (token.startsWith('testid=')) return `[data-testid=${JSON.stringify(token.slice(7))}]`;
  if (token.startsWith('css=')) return token.slice(4);
  return token;
}

async function rawBrowserCaptcha(browserSession, args, timeout, { draft, preStartUrl = '', ...draftMeta } = {}) {
  if (![1, 2, 3].includes(args.length)) {
    throw new Error('captcha 命令格式：["captcha"]、["captcha", "<图片目标|auto>"] 或 ["captcha", "<图片目标|auto>", "<输入框目标>"]');
  }
  let imgTarget = (args.length >= 2 ? args[1].trim() : '').replace(/^e(\d+)$/, '@e$1');
  let inputTarget = (args.length === 3 ? args[2].trim() : '').replace(/^e(\d+)$/, '@e$1');
  if (args.length === 3 && imgTarget.toLowerCase() === 'auto' && inputTarget.startsWith('@')) {
    const refEntry = draft?.refs?.[inputTarget.slice(1)];
    if (String(refEntry?.role || '').toLowerCase() === 'img') {
      imgTarget = inputTarget;
      inputTarget = '';
    }
  }
  const stepTimeout = Math.min(timeout, 15.0);
  const recCtx = { project_id: draftMeta.projectId || draft?.project_id || 'default', refs: draft?.refs || {}, context: draft?.context || [] };
  let explicitImgLocs = null;
  let explicitInputLocs = null;
  try {
    if (imgTarget && imgTarget.toLowerCase() !== 'auto' && imgTarget !== inputTarget) {
      explicitImgLocs = (await resolveTarget(recCtx, imgTarget, true, { browserSession, useAsync: true })).locators;
    }
    if (inputTarget) {
      explicitInputLocs = (await resolveTarget(recCtx, inputTarget, true, { browserSession, useAsync: true })).locators;
    }
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse({ ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message }, { status_code: 400 });
    }
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  let pngBytes;
  let autoInput;
  let discoveredImg;
  try {
    [pngBytes, autoInput, discoveredImg] = await captureCaptchaImage(browserSession, imgTarget, inputTarget, stepTimeout);
  } catch (error) {
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  if (!pngBytes.length) {
    const message = `未能截取验证码图片：${imgTarget || 'auto'}`;
    browserDraft.recordBlocker(browserSession, { category: 'captcha_failed', reason: message }, draftMeta);
    return new JSONResponse({ ok: false, code: 'browser_error', error: message, detail: message }, { status_code: 400 });
  }
  let recognized;
  try {
    recognized = await solveCaptchaIsolated(pngBytes, timeout);
  } catch (error) {
    const message = String(error?.message || error);
    browserDraft.recordBlocker(browserSession, { category: 'captcha_failed', reason: message }, draftMeta);
    throw error;
  }
  const fillTarget = inputTarget || (args.length === 1 || imgTarget.toLowerCase() === 'auto' || args.length === 3 ? autoInput : '');
  if (fillTarget) {
    try {
      await agent.callAsync(browserSession, ['fill', toAgentSelector(fillTarget), recognized], { timeout: stepTimeout });
    } catch (error) {
      if (error instanceof agent.AgentError) return browserErrorResponse(error);
      throw error;
    }
    const inputLocs = explicitInputLocs
      ?? (await resolveTarget(recCtx, fillTarget, true, { browserSession, useAsync: true }).then((f) => f.locators).catch(() => [{ by: 'css', value: fillTarget }]));
    const imageLocs = explicitImgLocs
      ?? (discoveredImg
        ? await resolveTarget(recCtx, discoveredImg, true, { browserSession, useAsync: true }).then((f) => f.locators).catch(() => [{ by: 'css', value: discoveredImg }])
        : null);
    if (inputLocs?.length && imageLocs?.length) {
      browserDraft.recordRawStep(browserSession, ['captcha'], {
        locators: inputLocs,
        imageLocators: imageLocs,
        startUrl: preStartUrl,
        ...draftMeta,
      });
    }
  }
  const updated = browserDraft.readDraft(browserSession);
  const gateInfo = browserDraft.gateOfDraft(updated);
  const data = { text: recognized, ...(fillTarget ? { filled: fillTarget } : {}) };
  return updated.write_ops > 0 && updated.steps.length > 0
    ? { ok: true, data, draft_steps: updated.steps.length, gate: gateInfo.gate, can_stop: gateInfo.can_stop }
    : { ok: true, data };
}

function originOfParts(url) {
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

async function captureOriginState(browserSession, timeout) {
  const rawUrl = await agent.callAsync(browserSession, ['get', 'url'], { timeout });
  const fromUrl = isRecord(rawUrl) ? (rawUrl.url || '') : (typeof rawUrl === 'string' ? rawUrl : '');
  const [fromOrigin] = originOfParts(fromUrl);
  const storageExpr = 'JSON.stringify({local: Object.fromEntries(Object.entries(localStorage)), session: Object.fromEntries(Object.entries(sessionStorage))})';
  const rawStorage = evalResult(await agent.callAsync(browserSession, ['eval', storageExpr], { timeout }));
  const parsedStorage = typeof rawStorage === 'string' && rawStorage ? JSON.parse(rawStorage) : {};
  const localA = isRecord(parsedStorage?.local) ? parsedStorage.local : {};
  const sessionA = isRecord(parsedStorage?.session) ? parsedStorage.session : {};
  let rawState = { cookies: [], origins: [] };
  mkdirSync(paths.localPath(), { recursive: true });
  const folder = mkdtempSync(join(paths.localPath(), 'auth-state-'));
  try {
    const tmpState = join(folder, 'state.json');
    await agent.callAsync(browserSession, ['state', 'save', tmpState], { timeout });
    if (isFile(tmpState)) {
      const loaded = JSON.parse(readFileSync(tmpState, 'utf8'));
      if (isRecord(loaded)) rawState = loaded;
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  if (fromOrigin && Object.keys(localA).length) {
    if (!Array.isArray(rawState.origins)) rawState.origins = [];
    const existingA = rawState.origins.find((o) => isRecord(o) && o.origin === fromOrigin);
    if (!existingA) {
      rawState.origins.push({
        origin: fromOrigin,
        localStorage: Object.entries(localA).map(([k, v]) => ({ name: String(k), value: String(v) })),
      });
    } else {
      if (!Array.isArray(existingA.localStorage)) existingA.localStorage = [];
      const seen = new Set(existingA.localStorage.filter(isRecord).map((i) => i.name));
      for (const [k, v] of Object.entries(localA)) {
        if (!seen.has(String(k))) existingA.localStorage.push({ name: String(k), value: String(v) });
      }
    }
  }
  return [fromOrigin, rawState, sessionA];
}

async function injectCdpCookies(browserSession, cookies, timeout) {
  if (!cookies.length) return;
  const cdpInfo = (await agent.callAsync(browserSession, ['get', 'cdp-url'], { timeout })) || {};
  const cdpUrl = isRecord(cdpInfo) ? cdpInfo.cdpUrl : null;
  if (!cdpUrl) return;
  const browser = await chromium.connectOverCDP(cdpUrl);
  try {
    const contexts = browser.contexts();
    if (contexts.length > 0) await contexts[0].addCookies(cookies);
  } finally {
    await browser.close();
  }
}

function originLocalStorage(state, origin) {
  const result = {};
  for (const entry of state.origins || []) {
    if (isRecord(entry) && entry.origin === origin) {
      for (const item of entry.localStorage || []) {
        if (isRecord(item) && typeof item.name === 'string') result[item.name] = String(item.value ?? '');
      }
    }
  }
  return result;
}

async function rawBrowserAuthTransfer(browserSession, args, timeout, { projectId = null, ...draftMeta } = {}) {
  if (args.length !== 2) throw new Error('auth-transfer 命令格式：["auth-transfer", "<目标地址B>"]');
  const targetUrl = args[1].trim();
  const [targetOrigin, targetHost] = originOfParts(targetUrl);
  if (!targetOrigin) throw new Error('auth-transfer 目标地址必须以 http:// 或 https:// 开头');
  let fromOrigin;
  let targetCookies;
  let targetLocal;
  let targetSession;
  let finalUrl;
  let finalTitle;
  try {
    let rawState;
    let sessionA;
    [fromOrigin, rawState, sessionA] = await captureOriginState(browserSession, timeout);
    const clonedState = sessions.cloneStateForOrigin(rawState, targetUrl, { sessionStorage: sessionA });
    targetCookies = (clonedState.cookies || []).filter(
      (c) => isRecord(c) && String(c.domain || '').replace(/^\./, '').toLowerCase() === targetHost.toLowerCase(),
    );
    await injectCdpCookies(browserSession, targetCookies, timeout);
    await agent.callAsync(browserSession, ['open', targetUrl], { timeout });
    targetLocal = originLocalStorage(clonedState, targetOrigin);
    targetSession = clonedState._session_storage?.[targetOrigin] || {};
    if (Object.keys(targetLocal).length || Object.keys(targetSession).length) {
      const injectScript = `(() => {
        const ls = ${JSON.stringify(targetLocal)};
        const ss = ${JSON.stringify(targetSession)};
        for (const [k, v] of Object.entries(ls)) window.localStorage.setItem(k, String(v));
        for (const [k, v] of Object.entries(ss)) window.sessionStorage.setItem(k, String(v));
        return true;
      })()`;
      await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: injectScript, timeout });
    }
    await agent.callAsync(browserSession, ['reload'], { timeout });
    const finalUrlRaw = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 15 });
    const finalTitleRaw = await agent.callAsync(browserSession, ['get', 'title'], { check: false, timeout: 15 });
    finalUrl = isRecord(finalUrlRaw) ? (finalUrlRaw.url || targetUrl) : (typeof finalUrlRaw === 'string' && finalUrlRaw ? finalUrlRaw : targetUrl);
    finalTitle = isRecord(finalTitleRaw) ? (finalTitleRaw.title || '') : (typeof finalTitleRaw === 'string' ? finalTitleRaw : '');
    if (projectId) {
      let scopeOpts = {};
      try {
        const info = projects.getProject(projectId);
        const env = info.environment || {};
        const acc = info.account || {};
        const platformId = String(acc.platform_id || env.platform_id || '');
        const envId = String(env.id || '');
        const accId = String(acc.id || '');
        if (platformId || envId || accId) {
          scopeOpts = { platformId, environmentId: envId, accountId: accId };
        }
      } catch {
        // Fall back to project-level session scope when project metadata is unavailable.
      }
      sessions.save(projectId, clonedState, null, scopeOpts);
    }
    browserDraft.recordRawStep(browserSession, ['goto', finalUrl || targetUrl], { projectId: projectId || '', ...draftMeta });
  } catch (error) {
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }
  return {
    ok: true,
    data: {
      from_origin: fromOrigin,
      to_origin: targetOrigin,
      url: finalUrl,
      requested_url: targetUrl,
      target_reached: finalUrl.replace(/\/+$/, '') === targetUrl.replace(/\/+$/, ''),
      next: '用 snapshot -c 核对目标业务页和权限；注入完成不代表登录成功，不反复注入或重开浏览器。',
      title: finalTitle,
      cookies_copied: targetCookies.length,
      local_storage_keys: Object.keys(targetLocal).sort(),
      session_storage_keys: Object.keys(targetSession).sort(),
    },
  };
}

function rawScreenshotArgs(args) {
  if (args[0] !== 'screenshot') return args;
  if (args.length > 2 && args.slice(1, 3).every((item) => /^-?\d+(?:\.\d+)?$/.test(item))) {
    throw new Error('screenshot 不接受坐标裁剪；看页面用 ["snapshot"]，验证码用 ["captcha", "auto", "<输入框@ref>"]，截图留证用 ["screenshot", "<路径>"]');
  }
  const [opts, pos] = screenshots.arguments(args.slice(1));
  const [sel] = screenshots.target(pos);
  if (sel && opts.some((o) => o === '--full' || o === '-f')) throw new Error('整页截图不能同时指定元素选择器');
  if (sel && opts.includes('--annotate')) throw new Error('元素截图不支持同时使用 --annotate；标注截图请省略元素选择器');
  if (sel?.startsWith('css=')) {
    const stripped = sel.slice(4).trim();
    if (!stripped) throw new Error('截图需要非空元素选择器');
    if (pos.length === 1 && screenshots.target([stripped])[0] === null) {
      throw new Error('此选择器类似文件名，请显式提供截图输出路径');
    }
    const idx = args.indexOf(sel);
    return [...args.slice(0, idx), stripped, ...args.slice(idx + 1)];
  }
  return args;
}

function parseBrowserRawRequest(body, request) {
  const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
  if (!isTrusted || request.headers.get('origin')) {
    throw new HttpException(403, '只接受本地受信任宿主或命令行的请求');
  }
  if (!isRecord(body)) throw new Error('请求体必须是 JSON 对象');
  let args = body.args;
  if (!Array.isArray(args) || !args.length || !args.every((a) => typeof a === 'string') || !args[0]) {
    throw new Error('args 必须是非空字符串数组');
  }
  args = rawScreenshotArgs(args);
  const rawInsecure = body.insecure_tls ?? false;
  if (typeof rawInsecure !== 'boolean') throw new Error('insecure_tls 必须是布尔值');
  let insecureTls = rawInsecure;
  if (args.includes('--ignore-https-errors')) {
    insecureTls = true;
    args = args.filter((a) => a !== '--ignore-https-errors');
    if (!args.length || !args[0]) throw new Error('args 必须是非空字符串数组');
  }
  if (RAW_DENIED.has(args[0]) || args.some((a) => RAW_DENIED_FLAGS.has(a.split('=', 1)[0]))) {
    throw new RecordError(`不允许通过 raw 接口执行 ${args[0]} 或受限参数`, { code: 'validation_error' });
  }
  if (!RAW_ALLOWED_COMMANDS.has(args[0])) {
    throw new RecordError(`不支持的浏览器命令：${args[0]}`, { code: 'validation_error' });
  }
  if (isInlineAssertCommand(args)) {
    parseInlineAssertArgs(args);
  } else {
    validateInteractiveActionArgs(args);
  }
  const rawSession = body.session;
  let browserSession;
  if (rawSession === null || rawSession === undefined) browserSession = sessionNameFallback();
  else if (typeof rawSession === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rawSession)) browserSession = rawSession;
  else throw new Error('session 名称无效');
  const stdinText = body.stdin ?? null;
  if (stdinText !== null && typeof stdinText !== 'string') throw new Error('stdin 必须是字符串');
  if (args[0] === 'eval' && args.length === 1 && typeof stdinText === 'string' && stdinText.trim()) {
    args = ['eval', '--stdin'];
  }
  const headed = body.headed ?? null;
  if (headed !== null && typeof headed !== 'boolean') throw new Error('headed 必须是布尔值');
  const rawProjectId = body.project_id ?? null;
  if (rawProjectId !== null && (typeof rawProjectId !== 'string' || !rawProjectId.trim())) {
    throw new Error('project_id 必须是非空字符串');
  }
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : null;
  const rawTimeout = body.timeout ?? 60.0;
  if (typeof rawTimeout === 'boolean' || typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    throw new Error('timeout 必须是正数');
  }
  return [args, browserSession, stdinText, headed, insecureTls, projectId, Math.min(120.0, rawTimeout)];
}

async function validateRawScreenshotTarget(browserSession, args, { launch, timeout }) {
  if (args[0] !== 'screenshot') return;
  const [, positional] = screenshots.arguments(args.slice(1));
  const [selector] = screenshots.target(positional);
  if (!selector || selector.startsWith('@')) return;
  const match = await agent.callAsync(browserSession, ['get', 'count', selector], { launch, timeout });
  const count = isRecord(match) ? match.count : null;
  if (count === 0) throw new agent.AgentError('截图目标不存在，请重新定位');
  if (count !== 1) throw new agent.AgentError('截图目标需唯一匹配，请缩小选择范围');
}

async function readCurrentBrowserUrl(browserSession) {
  try {
    const cur = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 5 });
    const raw = isRecord(cur) ? cur.url : cur;
    const url = typeof raw === 'string' ? raw.trim() : '';
    return url && url !== 'about:blank' && !url.startsWith('chrome-error:') ? url : '';
  } catch {
    return '';
  }
}

function resolveBoundTaskSession(hostSessionId, taskSessionId = '', browserSession = '', projectId = '') {
  if (taskSessionId) return taskSessionId;
  if (hostSessionId) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId);
      const selId = listed.selection?.binding_id;
      const bound = (listed.bindings?.items || []).find((b) => b.id === selId);
      if (bound?.task_session_id) return bound.task_session_id;
    } catch { /* ignore */ }
  }
  return browserSession || (projectId ? `task-${projectId}` : '');
}

async function collectRawObserved(browserSession, projectId, result, draftMeta = {}) {
  if (!projectId || !isRecord(result)) return;
  try {
    let pageUrl = typeof result.url === 'string' && result.url ? result.url : '';
    if (!pageUrl) pageUrl = (await readCurrentBrowserUrl(browserSession)) || '/';
    const obsSession = resolveBoundTaskSession(
      draftMeta?.hostSessionId || '',
      draftMeta?.taskSessionId || '',
      browserSession,
      projectId,
    );
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], {
      stdinText: observedTestIds.COLLECT_TESTIDS_JS,
      check: false,
      timeout: 2,
    }).catch(() => null);
    const { testids, globalNavNames, sameOriginLinks } = observedTestIds.parseObservedEvalResult(out?.result);
    if (sameOriginLinks.length) {
      const cleanSelf = /^https?:\/\//i.test(pageUrl) ? [pageUrl] : [];
      inventoryMod.recordDiscoveredEntries(projectId, [...cleanSelf, ...sameOriginLinks]);
    }
    if (isRecord(result.refs)) {
      const taggedRefs = observedTestIds.tagGlobalNavRefs(result.refs, globalNavNames);
      observedTestIds.recordObservedControls(projectId, pageUrl, taggedRefs, {
        ...(obsSession ? { session: obsSession } : {}),
      });
    }
    if (testids.length) {
      observedTestIds.recordObservedTestIds(projectId, pageUrl, testids, {
        ...(obsSession ? { session: obsSession } : {}),
      });
    }
  } catch {
    // Passive DOM control/testid collection must never fail browser raw commands.
  }
}

function handleDraftCommand(browserSession, args) {
  const sub = String(args[1] || 'show').trim().toLowerCase();
  if (sub === 'clear' || sub === 'reset') {
    browserDraft.clearDraft(browserSession, { keepContext: true });
    return { ok: true, data: { cleared: true, session: browserSession }, draft_steps: 0 };
  }
  if (sub === 'show') {
    const draft = browserDraft.readDraft(browserSession);
    return {
      ok: true,
      data: {
        session: browserSession,
        start_url: draft.start_url,
        last_url: draft.last_url,
        project_id: draft.project_id,
        actions: draft.actions,
        step_count: draft.step_count,
      },
      ...(draft.step_count > 0 ? { draft_steps: draft.step_count } : {}),
    };
  }
  throw new Error('draft 命令仅支持 ["draft", "clear"] 或 ["draft", "show"]');
}

function isCheckboxTargetToken(token) {
  const trimmed = String(token ?? '').trim();
  if (!trimmed) return true;
  return (
    /^@?(?:f\d+)?e\d+$/i.test(trimmed)
    || /^(?:css|xpath|text|testid|label|placeholder|id|role)=/i.test(trimmed)
    || /^[#.[]/.test(trimmed)
  );
}

function isInlineAssertCommand(args) {
  if (args[0] === 'assert') return true;
  if (args[0] !== 'check') return false;
  if (Object.hasOwn(ir.ASSERTIONS, args[1] ?? '')) return true;
  if (args.length < 2 || isCheckboxTargetToken(args[1])) return false;
  return args.length !== 2;
}

function assertValidRawTarget(op, rawTarget) {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!trimmed) {
    throw new RecordError(`${op} 命令的目标不能为空；请传入快照中的 @编号 或选择器`, { code: 'validation_error' });
  }
  if (RAW_BARE_REF_RE.test(trimmed)) {
    throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`, { code: 'validation_error' });
  }
  return trimmed;
}

function validateInteractiveActionArgs(args) {
  const op = args[0];
  if (RAW_TARGETED_NO_VAL.has(op)) {
    if (args.length < 2) throw new RecordError(`${op} 命令需要目标选择器或 @编号`, { code: 'validation_error' });
    assertValidRawTarget(op, args[1]);
    if (args.length > 2) {
      throw new RecordError(
        `${op} 命令不支持额外参数（收到 ${JSON.stringify(args.slice(2))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (RAW_FIXED_THREE_ARG_OPS.has(op)) {
    if (args.length < 3) throw new RecordError(`${op} 命令需要目标与输入内容`, { code: 'validation_error' });
    assertValidRawTarget(op, args[1]);
    if (args.length > 3) {
      throw new RecordError(
        `${op} 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'select' || op === 'upload') {
    if (args.length < 3) {
      throw new RecordError(
        op === 'upload' ? 'upload 命令需要目标与文件路径' : 'select 命令需要目标与选项值',
        { code: 'validation_error' },
      );
    }
    assertValidRawTarget(op, args[1]);
    return;
  }
  if (op === 'drag') {
    if (args.length < 3) throw new RecordError('drag 命令需要源目标与终点目标', { code: 'validation_error' });
    assertValidRawTarget('drag', args[1]);
    assertValidRawTarget('drag', args[2]);
    if (args.length > 3) {
      throw new RecordError(
        `drag 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'press') {
    if (args.length < 2) throw new RecordError('press 命令需要按键名，例如 Enter', { code: 'validation_error' });
    if (args.length > 3) {
      throw new RecordError(
        `press 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    if (args.length === 3) {
      assertValidRawTarget('press', args[1]);
      if (!args[2].trim()) throw new RecordError('press 命令需要非空按键名，例如 Enter', { code: 'validation_error' });
      return;
    }
    const key = args[1].trim();
    if (!key) throw new RecordError('press 命令需要非空按键名，例如 Enter', { code: 'validation_error' });
    if (key.startsWith('@') || RAW_BARE_REF_RE.test(key)) {
      throw new RecordError(
        'press 命令缺少按键名，格式为 ["press", "Enter"] 或 ["press", "@e12", "Enter"]',
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'dialog') {
    const response = String(args[1] || '').toLowerCase();
    if (!['accept', 'dismiss', 'status'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字]、dismiss 或 status', { code: 'validation_error' });
    }
    return;
  }
  if (op === 'wait' && args.length >= 2 && args[1] !== 'ai' && !['--load', '--url', '--text'].includes(args[1]) && !/^\d+$/.test(args[1])) {
    assertValidRawTarget('wait', args[1]);
    return;
  }
  if ((op === 'get' || op === 'is') && args.length >= 3 && !['url', 'title', 'cdp-url'].includes(args[1])) {
    const trimmed = args[2].trim();
    if (trimmed && RAW_BARE_REF_RE.test(trimmed)) {
      throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`, { code: 'validation_error' });
    }
  }
}

function parsePositiveSeconds(raw, flagName, allowZero = false) {
  const trimmed = String(raw ?? '').trim();
  const num = Number(trimmed);
  const valid = trimmed.length > 0 && Number.isFinite(num) && (allowZero ? num >= 0 : num > 0);
  if (!valid) throw new RecordError(`${flagName} 参数必须是${allowZero ? '非负' : '大于 0 的'}秒数`);
  return num;
}

function parseInlineAssertArgs(args) {
  const kind = String(args[1] || '').trim();
  const rest = args.slice(2);
  let [attribute, optTimeout, optStable, optMode] = [null, null, null, null];
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === '--attribute' || tok === '--attr') {
      if (i + 1 >= rest.length) throw new RecordError('--attribute 需要提供属性名');
      attribute = rest[++i];
    } else if (tok.startsWith('--attribute=')) {
      attribute = tok.slice('--attribute='.length);
    } else if (tok === '--timeout') {
      optTimeout = parsePositiveSeconds(rest[++i], '--timeout', false);
    } else if (tok.startsWith('--timeout=')) {
      optTimeout = parsePositiveSeconds(tok.slice('--timeout='.length), '--timeout', false);
    } else if (tok === '--stable-for') {
      optStable = parsePositiveSeconds(rest[++i], '--stable-for', true);
    } else if (tok.startsWith('--stable-for=')) {
      optStable = parsePositiveSeconds(tok.slice('--stable-for='.length), '--stable-for', true);
    } else if (tok === '--mode') {
      if (i + 1 >= rest.length) throw new RecordError('--mode 需要提供断言模式');
      optMode = rest[++i];
    } else if (tok.startsWith('--mode=')) {
      optMode = tok.slice('--mode='.length);
    } else {
      positional.push(tok);
    }
  }
  let [tgt, expected] = [positional[0] ?? null, positional.length > 1 ? positional[1] : null];
  if (kind === 'attribute' && attribute === null && positional.length >= 3) {
    [tgt, attribute, expected] = [positional[0], positional[1], positional[2]];
  }
  const assertDef = Object.hasOwn(ir.ASSERTIONS, kind) ? ir.ASSERTIONS[kind] : null;
  const optionalTargetKinds = new Set(['appears', 'disappears', 'persisted', 'transition', 'task_completed']);
  if (assertDef && typeof tgt === 'string' && RAW_BARE_REF_RE.test(tgt.trim())) {
    const [needsTarget] = assertDef;
    if (needsTarget || (optionalTargetKinds.has(kind) && tgt.trim())) {
      const bare = tgt.trim();
      throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${bare}" 改为 "@${bare}"`, { code: 'validation_error' });
    }
  }
  return { kind, attribute, tgt, expected, optTimeout, optStable, optMode };
}

// Live values of the builtin tokens a text uses, so recorded literals can be stored back as tokens.
function builtinTokenValues(text, builtins) {
  if (!builtins || typeof text !== 'string' || !text.includes('{{')) return null;
  ir.set_variables(builtins);
  const found = {};
  for (const match of text.matchAll(ir.VARIABLE)) {
    const live = ir.expand(match[0]);
    if (live !== match[0]) found[match[0]] = live;
  }
  return Object.keys(found).length ? found : null;
}

async function executeRawInlineAssertion(browserSession, args, timeout, draftMeta, { recordFailure = false } = {}) {
  let parsed;
  try {
    parsed = parseInlineAssertArgs(args);
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse(
        { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
        { status_code: 400 },
      );
    }
    throw error;
  }
  let { kind, attribute, tgt, expected, optTimeout, optStable, optMode } = parsed;
  const draft = browserDraft.readDraft(browserSession);
  // A whole iframe has no text of its own: look for the text inside it, which records the frame context and replays through frame_enter.
  let iframeNote = '';
  const refId = typeof tgt === 'string' ? tgt.trim().replace(/^@/, '') : '';
  if (kind === 'contains' && /^e\d+$/.test(refId) && typeof expected === 'string' && expected
    && String(draft.refs?.[refId]?.role ?? '').toLowerCase() === 'iframe') {
    iframeNote = `@${refId} 是整块 iframe，已改为在其中查找文字「${expected}」`;
    kind = 'visible';
    tgt = `text=${expected}`;
    expected = null;
  }
  const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
  let projTimeout = 20;
  if (draftMeta.projectId) {
    try { projTimeout = Number(projects.config(draftMeta.projectId).timeout_seconds ?? 20); } catch { projTimeout = 20; }
  }
  const assertTimeout = Math.max(0.2, Math.min(timeout, projTimeout, 5));

  let step;
  let outcome;
  try {
    ({ step, outcome } = await evaluateAssertion(
      {
        project_id: draftMeta.projectId || draft.project_id || 'default', refs: draft.refs, context: draft.context,
        builtins: browserDraft.ensureBuiltins(browserSession, createRecordingBuiltins),
        deep: true,
      },
      kind,
      tgt,
      expected,
      attribute,
      {
        browserSession,
        useAsync: true,
        defaultTimeout: optTimeout ?? assertTimeout,
        ...(optTimeout !== null ? { timeoutSeconds: optTimeout } : {}),
        ...(optStable !== null ? { stableForSeconds: optStable } : {}),
        ...(optMode ? { mode: optMode } : {}),
      },
    ));
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse(
        { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
        { status_code: 400 },
      );
    }
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }

  if (outcome.passed) {
    const cleanStep = {
      ...step,
      oracle: { source: 'explicit' },
      recording_result: { passed: true, actual: outcome.actual },
    };
    const updated = browserDraft.appendStep(browserSession, cleanStep, {
      startUrl: preStartUrl,
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins),
      ...draftMeta,
    });
    const gateInfo = browserDraft.gateOfDraft(updated);
    const activeFrame = updated.active_frames?.at(-1) || step?.context?.findLast?.((seg) => seg?.kind === 'frame') || null;
    const recentFrame = recentFrameContext.get(browserSession) || null;
    const effectivePid = draftMeta.projectId || updated.project_id || '';
    if (effectivePid && (activeFrame || recentFrame)) {
      const curRoute = observedTestIds.routeKey(updated.last_url || updated.start_url || '');
      const frameSelector = String(activeFrame?.locators?.[0]?.value || recentFrame?.frameSelector || '').trim();
      const frameUrlPattern = String(activeFrame?.frame_url || recentFrame?.frameUrlPattern || '').trim();
      const { prefixActions, menuPath } = extractRecentNavFromDraft(updated);
      const anchorText = typeof expected === 'string' && expected.trim() ? [expected.trim().slice(0, 60)] : [];
      safeDistillFrameMap(effectivePid, {
        route: curRoute,
        menuPath: menuPath.length ? menuPath : (recentFrame?.menuPath || []),
        frameSelector,
        frameUrlPattern,
        verifiedAnchors: anchorText,
      });
      const navActions = prefixActions.length ? prefixActions : (recentFrame?.prefixActions || []);
      if (navActions.length) {
        safeDistillNavPrefix(effectivePid, {
          route: curRoute,
          module: '',
          prefixActions: navActions,
          frameSelector,
          entryUrl: recentFrame?.entryUrl || updated.start_url || '',
        });
      }
    }
    return {
      ok: true,
      data: { passed: true, actual: outcome.actual },
      draft_steps: updated.steps.length,
      ...(iframeNote ? { note: iframeNote } : {}),
      ...(gateInfo.can_stop === false || gateInfo.gate === 'BLOCKED' ? { gate: gateInfo.gate, can_stop: gateInfo.can_stop } : {}),
    };
  }

  const lenient = recordFailure && kind === 'contains' ? await pageLevelContains(browserSession, outcome) : null;
  if (lenient && !lenient.failed) {
    const { context: _frame, ...unscoped } = step;
    const updated = browserDraft.appendStep(browserSession, {
      ...unscoped,
      locators: [{ by: 'css', value: 'body' }],
      oracle: { source: 'explicit' },
      recording_result: { passed: true, actual: lenient.actual },
    }, {
      startUrl: preStartUrl,
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins),
      ...draftMeta,
    });
    return { ok: true, data: { passed: true, actual: lenient.actual, note: lenient.note }, draft_steps: updated.steps.length };
  }
  let errMsg = `断言未通过（${ir.describe(step)}）：实际为 ${JSON.stringify(outcome.actual)}，期望 ${JSON.stringify(outcome.expected)}`;
  let draftSteps = draft.steps.length;
  // The model found a defect: keep the expectation so the case can be submitted as a failing one and reach the bug list.
  if (recordFailure && draft.steps.some((item) => isRecord(item) && typeof item.action === 'string')) {
    const updated = browserDraft.appendStep(browserSession, {
      ...step,
      oracle: { source: 'explicit' },
      recording_result: { passed: false, actual: outcome.actual },
    }, {
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins),
      ...draftMeta,
    });
    draftSteps = updated.steps.length;
    errMsg += lenient?.elsewhere
      ? `。页面上别处有「${outcome.expected}」：用 ["snapshot"] 找到那个元素的 @编号 重新断言（会替换本条）。`
      : '。先用 ["snapshot"] 看页面实际显示了什么，按原需求校正定位后重新断言（会替换本条）；确认是产品缺陷（页面行为确实不符合需求）时，调 case.submit 并在 payload 里加 "bug":"实际现象"，本条会进入 Bug 清单。';
  }
  const failRoute = observedTestIds.routeKey(draft.last_url || draft.start_url || '');
  const failPid = draftMeta.projectId || draft.project_id || '';
  const activeFrameUrl = String(
    draft.active_frames?.at(-1)?.frame_url
    || step?.context?.findLast?.((seg) => seg?.kind === 'frame')?.frame_url
    || recentFrameContext.get(browserSession)?.frameUrlPattern
    || '',
  ).trim();
  const actualText = outcome.actual === null || outcome.actual === undefined ? '' : String(outcome.actual).slice(0, 240);
  const knownQuirks = failPid
    ? safeQueryErrorQuirks(failPid, { route: failRoute, errorCode: 'assertion_failed', target: String(tgt || expected || ''), limit: 2 })
    : [];
  return {
    ok: false,
    code: 'assertion_failed',
    error: errMsg,
    detail: errMsg,
    data: {
      passed: false,
      actual: outcome.actual,
      expected: outcome.expected,
    },
    diagnostics: {
      ...(activeFrameUrl ? { active_frame_url: activeFrameUrl } : {}),
      actual_text: actualText,
    },
    ...(knownQuirks.length ? { known_quirks: knownQuirks } : {}),
    ...(draftSteps > 0 ? { draft_steps: draftSteps } : {}),
    ...(iframeNote ? { note: iframeNote } : {}),
  };
}

async function prepareInteractiveAction(browserSession, args, draft, draftMeta) {
  validateInteractiveActionArgs(args);
  const op = args[0];
  const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
  const recCtx = {
    project_id: draftMeta.projectId || draft.project_id || 'default',
    refs: draft.refs,
    context: draft.context,
    secrets: [...(draft.secrets || [])],
    builtins: browserDraft.ensureBuiltins(browserSession, createRecordingBuiltins),
    deep: true,
  };
  let framePoint = '';
  let frameAct = false;
  let execArgs = [...args];
  let draftArgs = [...args];
  let found = null;
  let foundDest = null;
  let recordedValue = null;
  let focusHint = null;
  let tokenValues = null;

  const hasTarget = RAW_TARGETED_NO_VAL.has(op)
    || RAW_TARGETED_WITH_VAL.has(op)
    || op === 'upload'
    || (op === 'press' && args.length >= 3);
  if (hasTarget) {
    if (RAW_TARGETED_WITH_VAL.has(op) && args.length < 3) throw new Error(`${op} 命令需要目标与输入内容`);
    if (op === 'upload' && args.length < 3) throw new Error('upload 命令需要目标与文件路径');
    if (args.length < 2) throw new Error(`${op} 命令需要目标选择器或 @编号`);
    if (op === 'upload') {
      const resolvedFiles = args.slice(2).map((filePath) => {
        if (!ir.is_safe_upload_path(filePath)) throw new Error(`禁止上传敏感路径：${filePath}`);
        const abs = resolve(filePath);
        if (!existsSync(abs)) throw new Error(`上传文件不存在：${abs}`);
        return abs;
      });
      execArgs = ['upload', toAgentSelector(args[1]), ...resolvedFiles];
      draftArgs = ['upload', args[1], ...resolvedFiles];
    } else {
      execArgs[1] = toAgentSelector(args[1]);
    }
    found = await resolveTarget(recCtx, args[1], true, { browserSession, useAsync: true, preferTop: true });
    // A ref read out of a nested iframe is ours, not Playwright's: it cannot be handed over as it is.
    const nestedRef = String(args[1]).startsWith('@') && Object.hasOwn(draft.refs?.[String(args[1]).slice(1)] ?? {}, 'locators');
    if (nestedRef || !String(args[1]).startsWith('@')) {
      const depth = found?.context?.length ?? 0;
      const refused = () => new Error('这个元素在 iframe 里：先 ["snapshot"]，再用快照里它的 @编号 操作');
      // Native selectors only search the top document; inside an iframe a pointer action goes to the element's coordinates.
      if (depth === 1 && !nestedRef) {
        if (!(found.mark && ['click', 'hover'].includes(op))) throw refused();
        framePoint = found.mark;
      } else if (depth > 0) {
        // Two iframes down nothing native reaches: the action goes through the attached page along the recorded frame path.
        if (!found.locators?.length || !found.context.every((segment) => segment?.kind === 'frame')) throw refused();
        frameAct = true;
      } else {
        execArgs[1] = hitCss(found) || locatorCss(found?.locators) || execArgs[1];
      }
    }
    if (op === 'select' && args.length > 3) {
      const values = args.slice(2);
      const options = values.map((value) => secretValue(recCtx, plainSecretRef(value), false));
      execArgs.splice(2, options.length, ...options.map(([live]) => live));
      recordedValue = options.map(([, recorded]) => recorded);
      tokenValues = Object.assign({}, ...values.map((value) => builtinTokenValues(String(value), recCtx.builtins)));
    } else if (RAW_TARGETED_WITH_VAL.has(op)) {
      const [liveVal, recVal] = secretValue(recCtx, plainSecretRef(args[2]), false);
      execArgs[2] = liveVal;
      recordedValue = recVal;
      tokenValues = builtinTokenValues(String(args[2]), recCtx.builtins);
    }
  } else if (op === 'dialog') {
    const response = String(args[1] || '').toLowerCase();
    if (!['accept', 'dismiss', 'status'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字] 或 dismiss', { code: 'validation_error' });
    }
    if (response === 'accept' && args.length > 2) {
      const [livePrompt, recPrompt] = secretValue(recCtx, plainSecretRef(args.slice(2).join(' ')), false);
      execArgs = ['dialog', args[1], livePrompt];
      recordedValue = recPrompt;
      tokenValues = builtinTokenValues(args.slice(2).join(' '), recCtx.builtins);
    }
  } else if (op === 'drag') {
    browserDraft.assertFormalBrowserWriteAllowed(args, { ...draftMeta, draft, session: browserSession });
    found = await resolveTarget(recCtx, args[1], true, { browserSession, useAsync: true, preferTop: true });
    foundDest = await resolveTarget(recCtx, args[2], true, { browserSession, useAsync: true, preferTop: true });
    browserDraft.dragStep(draft, args, {
      locators: found?.locators ?? null,
      destinationLocators: foundDest?.locators ?? null,
    });
    const dragExecToken = (rawTok, resolved) => {
      const s = String(rawTok || '').trim();
      const nested = s.startsWith('@') && Object.hasOwn(draft.refs?.[s.slice(1)] ?? {}, 'locators');
      if (s.startsWith('@') && !nested) return toAgentSelector(s);
      if (/^(?:css|text|testid|xpath|label|placeholder|id|role)=/i.test(s)) return toAgentSelector(s);
      return locatorCss(resolved?.locators) || hitCss(resolved) || toAgentSelector(s);
    };
    execArgs = [
      'drag',
      dragExecToken(args[1], found),
      dragExecToken(args[2], foundDest),
    ];
  } else if (op === 'press') {
    if (args.length < 2) throw new Error('press 命令需要按键名，例如 Enter');
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], {
      stdinText: `(${DOM_JS})().focusHint()`,
      check: false,
      timeout: 2,
    }).catch(() => null);
    focusHint = out?.result ?? null;
  }

  return { execArgs, draftArgs, found, foundDest, framePoint, frameAct, recordedValue, focusHint, preStartUrl, tokenValues, secretsList: recCtx.secrets };
}


// Actions whose result carries what they changed on the page.
const PAGE_CHANGE_OPS = new Set(['drag', 'fill', 'type', 'select', 'check', 'uncheck', 'upload', 'click', 'dblclick', 'press', 'hover']);
// Characters of one page view, by the context tier of the DSH compaction switch; off keeps the small default.
const PAGE_VIEW_CHARS = { '128k': 8000, '256k': 16000, '1m': 16000 };
// Per browser session: the page text last read (to diff against) and the text last handed to the model in full.
const pageViews = new Map();
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

function pageViewBudget() {
  const choice = dataPreferences.read().dsh_compaction;
  return choice?.enabled ? { view_chars: PAGE_VIEW_CHARS[choice.tier] ?? PAGE_VIEW_CHARS['128k'] } : {};
}

const REF_VALIDATED_WRITE_OPS = new Set([
  'click', 'dblclick', 'fill', 'type', 'select', 'check', 'uncheck', 'press', 'drag',
]);
const PAGE_VIEW_INVALIDATING_OPS = new Set([
  'open', 'navigate', 'goto', 'reload', 'back', 'forward', 'tab', 'close', 'auth-transfer',
]);

function sameSnapshotViewUrl(urlA, urlB) {
  const norm = (u) => browserConfig.fromBrowserLoopbackUrl(String(u || '').trim()).replace(/\/+$/, '');
  return norm(urlA) === norm(urlB);
}

function parseRawSnapshotQuery(args) {
  let full = false;
  let hasSelector = false;
  let interactive = false;
  let delta = false;
  let hasDepth = false;
  let grep = null;
  let context = 0;
  let offset = null;
  let limit = null;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === '--full') {
      full = true;
    } else if (tok === '-s' || tok === '--selector' || tok.startsWith('--selector=')) {
      hasSelector = true;
      if (tok === '-s' || tok === '--selector') i += 1;
    } else if (tok === '-i' || tok === '--interactive') {
      interactive = true;
    } else if (tok === '--delta') {
      delta = true;
    } else if (tok === '-d' || tok === '--depth' || tok.startsWith('--depth=')) {
      hasDepth = true;
      if (tok === '-d' || tok === '--depth') i += 1;
    } else if (tok === '--grep') {
      if (i + 1 >= rest.length) throw new Error('--grep 需要提供匹配词');
      grep = String(rest[++i]);
      if (!grep.trim()) throw new Error('--grep 匹配词不能为空');
    } else if (tok.startsWith('--grep=')) {
      grep = tok.slice('--grep='.length);
      if (!grep.trim()) throw new Error('--grep 匹配词不能为空');
    } else if (tok === '--context' || tok === '-C') {
      if (i + 1 >= rest.length) throw new Error(`${tok} 需要提供非负整数行数`);
      const n = Number.parseInt(rest[++i], 10);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${tok} 参数必须是非负整数`);
      context = n;
    } else if (tok.startsWith('--context=')) {
      const n = Number.parseInt(tok.slice('--context='.length), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--context 参数必须是非负整数');
      context = n;
    } else if (tok === '--offset') {
      if (i + 1 >= rest.length) throw new Error('--offset 需要提供非负整数偏移');
      const n = Number.parseInt(rest[++i], 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--offset 参数必须是非负整数');
      offset = n;
    } else if (tok.startsWith('--offset=')) {
      const n = Number.parseInt(tok.slice('--offset='.length), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--offset 参数必须是非负整数');
      offset = n;
    } else if (tok === '--limit') {
      if (i + 1 >= rest.length) throw new Error('--limit 需要提供正整数行数');
      const n = Number.parseInt(rest[++i], 10);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit 参数必须是正整数');
      limit = n;
    } else if (tok.startsWith('--limit=')) {
      const n = Number.parseInt(tok.slice('--limit='.length), 10);
      if (!Number.isInteger(n) || n < 1) throw new Error('--limit 参数必须是正整数');
      limit = n;
    }
  }
  const hasSliceOrGrep = grep !== null || offset !== null || limit !== null;
  const isPartialSlice = !hasSelector && !interactive && !hasDepth && hasSliceOrGrep;
  return { full, hasSelector, interactive, delta, hasDepth, grep, context, offset, limit, isPartialSlice };
}

function fallbackFilterSnapshotText(fullText, { grep = null, context = 0, offset = null, limit = null } = {}) {
  const text = typeof fullText === 'string' ? fullText : '';
  const allLines = text.length > 0 ? text.split('\n') : [];
  const rawGrep = typeof grep === 'string' ? grep.trim() : '';
  const hasGrep = rawGrep.length > 0;
  const hasSlice = (offset !== null && offset !== undefined) || (limit !== null && limit !== undefined);
  let working = allLines;
  const meta = { partial: true, full: false, total_lines: allLines.length };
  if (hasGrep) {
    const terms = rawGrep.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = [];
    for (let i = 0; i < allLines.length; i += 1) {
      const lower = allLines[i].toLowerCase();
      if (terms.every((t) => lower.includes(t))) hits.push(i);
    }
    const ctx = Math.max(0, Number.parseInt(String(context ?? 0), 10) || 0);
    const mask = new Uint8Array(allLines.length);
    for (const hit of hits) {
      const lo = Math.max(0, hit - ctx);
      const hi = Math.min(allLines.length - 1, hit + ctx);
      for (let k = lo; k <= hi; k += 1) mask[k] = 1;
    }
    working = allLines.filter((_, idx) => mask[idx] === 1);
    meta.matched_count = hits.length;
    meta.grep = rawGrep;
  }
  if (hasSlice) {
    const total = working.length;
    const start = Math.max(0, Number(offset) || 0);
    const count = Number(limit) > 0 ? Number(limit) : 50;
    working = working.slice(start, start + count);
    const hasMore = start + count < total;
    meta.offset = start;
    meta.limit = count;
    meta.has_more = hasMore;
    meta.next_offset = hasMore ? start + count : null;
  }
  return { snapshot: working.join('\n'), ...meta };
}

function sliceSnapshotInMemory(fullText, snapQuery) {
  const opts = {
    grep: snapQuery.grep,
    context: snapQuery.context,
    offset: snapQuery.offset,
    limit: snapQuery.limit,
  };
  if (typeof pageActions.filterSnapshotLines === 'function') {
    const out = pageActions.filterSnapshotLines(fullText, opts);
    if (isRecord(out) && typeof out.snapshot === 'string') {
      return { ...out, partial: true, full: false };
    }
  }
  return fallbackFilterSnapshotText(fullText, opts);
}

/** The selector of the element a deep target resolved to, wherever its recorded paths point. */
function hitCss(found) {
  return found?.mark ? `[data-autoskill-hit="${found.mark}"]` : '';
}

/** Hover or click an element marked inside a same-origin iframe with the real mouse, at its place in the top viewport. */
async function pointInFrame(browserSession, mark, op) {
  const script = `JSON.stringify((() => {
    const frame = document.querySelector('[data-autoskill-frame="${mark}"]');
    const el = frame?.contentDocument?.querySelector('[data-autoskill-hit="${mark}"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const outer = frame.getBoundingClientRect();
    const inner = el.getBoundingClientRect();
    return { x: outer.left + frame.clientLeft + inner.left + inner.width / 2, y: outer.top + frame.clientTop + inner.top + inner.height / 2 };
  })())`;
  const raw = (await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: script, timeout: 10 }))?.result;
  const point = typeof raw === 'string' && raw !== 'null' ? JSON.parse(raw) : null;
  if (!point) throw new agent.AgentError('iframe 里的这个元素已经不在页面上：先 ["snapshot"] 再操作');
  await agent.callAsync(browserSession, ['mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y))], { timeout: 10 });
  if (op === 'hover') return { hovered: true };
  await agent.callAsync(browserSession, ['mouse', 'down'], { timeout: 10 });
  await agent.callAsync(browserSession, ['mouse', 'up'], { timeout: 10 });
  return { clicked: true };
}

const FRAME_ACT_DONE = {
  click: 'clicked', dblclick: 'clicked', hover: 'hovered', focus: 'focused', scrollintoview: 'scrolled',
  fill: 'filled', type: 'typed', select: 'selected', check: 'checked', uncheck: 'unchecked',
  press: 'pressed', upload: 'uploaded',
};

/**
 * Act on an element two iframes down, where neither a native selector nor a native ref reaches. A click or hover goes to
 * the element's place in the top viewport with the real mouse, as a user's would; other input goes through the attached page.
 */
async function actInFrame(browserSession, prepared, op) {
  const { found, execArgs } = prepared;
  const rec = { context: found.context };
  const locator = found.locators[0];
  try {
    if (op === 'click' || op === 'hover') {
      const point = await AttachedPage.open(browserSession, rec, (attached) => attached.point(locator), { useAsync: true });
      if (!point) throw new agent.AgentError('iframe 里的这个元素现在不可见，点不到');
      await agent.callAsync(browserSession, ['mouse', 'move', String(Math.round(point.x)), String(Math.round(point.y))], { timeout: 10 });
      if (op === 'click') {
        await agent.callAsync(browserSession, ['mouse', 'down'], { timeout: 10 });
        await agent.callAsync(browserSession, ['mouse', 'up'], { timeout: 10 });
      }
    } else {
      const takesList = op === 'upload' || (op === 'select' && execArgs.length > 3);
      const value = takesList ? execArgs.slice(2) : (execArgs.length > 2 ? execArgs[2] : null);
      const actOp = op === 'scrollintoview' ? 'scrollIntoViewIfNeeded' : op;
      await AttachedPage.open(browserSession, rec, (attached) => attached.act(locator, actOp, value), { useAsync: true });
    }
  } catch (error) {
    if (error instanceof agent.AgentError) throw error;
    const failure = new agent.AgentError(`iframe 里的这一步没有做成：${String(error?.message ?? error).split(/\r?\n/)[0]}`);
    failure.autoskillHint = '；先 ["snapshot"] 看这个 iframe 现在的内容，再用里面的 @编号 操作，保持原会话，不关闭重开浏览器。';
    throw failure;
  }
  return { [FRAME_ACT_DONE[op] ?? 'done']: execArgs[1] };
}

/** The selector Playwright can use for a described element. */
function locatorCss(locators) {
  const direct = Array.isArray(locators) ? locators.find((item) => item?.by === 'testid' || item?.by === 'id' || item?.by === 'css') : null;
  if (!direct) return '';
  if (direct.by === 'testid') return `[data-testid=${JSON.stringify(direct.value)}]`;
  return direct.by === 'id' ? `#${direct.value}` : direct.value;
}

async function evalPageJson(browserSession, expression) {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: `JSON.stringify(${expression})`, check: false, timeout: 8 }).catch(() => null);
  try { return typeof out?.result === 'string' ? JSON.parse(out.result) : null; } catch { return null; }
}

function readOpenLayer(browserSession) {
  return evalPageJson(browserSession, `(() => { const top = (${DOM_JS})().layer(); return top && { title: top.title, selector: top.selector }; })()`);
}

/** Why a click was refused as covered, and what a user's click would have hit instead. */
function probeCoveredTarget(browserSession, locators) {
  const mark = `c${Date.now().toString(36)}`;
  return evalPageJson(browserSession, `(() => { const dom = (${DOM_JS})(); for (const locator of ${JSON.stringify(locators)}) {
    if (dom.find(locator)[locator.nth ?? 0]) return dom.cover({ locator, xpathOnly: true, mark: ${JSON.stringify(mark)} }); } return null; })()`);
}

// Per browser session: the notices the page showed since the last action that could have raised them.
const recentNotices = new Map();
const NOTICE_RESET_OPS = new Set(['click', 'dblclick', 'press', 'fill', 'type', 'select', 'check', 'uncheck', 'upload']);

async function drainPageFeed(browserSession) {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: PAGE_PREP_JS, check: false, timeout: 5 }).catch(() => null);
  const notices = Array.isArray(out?.result) ? out.result.filter((item) => typeof item === 'string') : [];
  if (notices.length) recentNotices.set(browserSession, [...(recentNotices.get(browserSession) ?? []), ...notices].slice(-20));
  return notices;
}

/**
 * A text the model expects but could not pin to an element: a toast that is already gone, or text that sits elsewhere
 * on the page. Both are checked the way replay reads a whole page, so the recorded expectation replays as it was judged.
 */
async function pageLevelContains(browserSession, outcome) {
  const expected = String(outcome.expected ?? '');
  if (!expected.trim()) return null;
  await drainPageFeed(browserSession);
  const notice = (recentNotices.get(browserSession) ?? []).find((text) => text.includes(expected));
  if (notice) return { actual: notice, note: '这条提示已经消失，按动作完成时页面出现过的提示判定通过' };
  const actual = outcome.actual === null || outcome.actual === undefined ? '' : String(outcome.actual);
  const pageText = await new PageProbe({ deep: true }, null, { browserSession, useAsync: true }).read({ by: 'css', value: 'body' }, 'text').catch(() => null);
  const onPage = typeof pageText === 'string' && pageText.includes(expected);
  if (onPage && (!actual.trim() || /^(未找到元素|读取失败)/.test(actual))) {
    return { actual: expected, note: '指定的元素已不在页面上，这段文字在页面其他位置，已按整页判断通过' };
  }
  return { failed: true, elsewhere: onPage };
}

/**
 * Playwright's snapshot opens one level of iframes. A dialog that hosts its form in a second iframe (a Layui type-2 layer
 * inside a tab page that is itself an iframe) shows up as a bare "Iframe" line: nothing in it can be seen, and nothing in it
 * has a ref. Those frames are read from the page here and appended to the snapshot, each control with a ref of its own that
 * carries its frame path, so the model can act on it and the step is recorded with frame_enter steps for both levels.
 */
const NESTED_FRAMES_JS = String.raw`JSON.stringify((() => {
  const make = ${DOM_JS};
  const shown = (el) => el.getClientRects().length > 0;
  const tidy = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const SKIP = /^(HTML|HEAD|BODY|SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|OPTION)$/;
  const CONTROL = /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/;
  const ownText = (el) => Array.from(el.childNodes).some((node) => node.nodeType === 3 && node.nodeValue.trim());
  const read = (doc) => {
    const dom = make(doc);
    const rows = [];
    let examined = 0;
    let lastControl = null;
    for (const el of doc.body.querySelectorAll('*')) {
      if (rows.length >= 60 || examined >= 400) break;
      if (SKIP.test(el.tagName) || !shown(el)) continue;
      const control = CONTROL.test(el.tagName) || el.hasAttribute('role') || el.isContentEditable;
      if (!control && !ownText(el)) continue;
      // The caption inside a button or link is that control, not a second line.
      if (!control && lastControl && lastControl.contains(el)) continue;
      examined += 1;
      let item = null;
      try { item = dom.describe(el); } catch { item = null; }
      if (!item) continue;
      const name = tidy(item.name || el.textContent, 60);
      const active = item.editable || item.checkable || el.tagName === 'SELECT' || /^(button|link|combobox|slider|tab|switch|menuitem|option)$/.test(item.role || '');
      if (!active && (!name || /^[*:：·•|/-]+$/.test(name))) continue;
      let locators = [];
      try { locators = dom.xpathLocators(el); } catch { locators = []; }
      if (!locators.length) continue;
      if (active) lastControl = el;
      const row = { role: item.role || (item.editable ? 'textbox' : 'text'), name, locators };
      if (item.checkable) row.checked = Boolean(dom.checkedState(el));
      if (el.tagName === 'SELECT') row.value = tidy(el.selectedOptions[0] ? el.selectedOptions[0].textContent : '', 60);
      else if (item.editable && !item.secret && typeof el.value === 'string') row.value = tidy(el.value, 60);
      rows.push(row);
    }
    return rows;
  };
  const out = [];
  let loading = false;
  // A frame element that names a document starts out on an empty one that already reports itself complete.
  const unfinished = (frame, doc) => {
    const src = (frame.getAttribute('src') || '').trim();
    return !doc.body || doc.readyState !== 'complete' || (doc.location.href === 'about:blank' && Boolean(src) && !/^(about:|javascript:)/i.test(src));
  };
  const isFramesetTop = Boolean(document.querySelector('frameset'));
  for (const outer of document.querySelectorAll('iframe,frame')) {
    if (!shown(outer)) continue;
    let mid = null;
    try { mid = outer.contentDocument; } catch { mid = null; }
    if (!mid) continue;
    if (unfinished(outer, mid)) { loading = true; continue; }
    if (!mid.body) continue;
    let outerPath = null;
    const innerFrames = Array.from(mid.querySelectorAll('iframe,frame'));
    if (isFramesetTop && innerFrames.length === 0) {
      outerPath = make(document).xpathLocators(outer);
      if (outerPath.length) {
        const outerRows = read(mid);
        if (outerRows.length) {
          const src = tidy((outer.getAttribute('src') || '').split(/[?#]/)[0] || outer.getAttribute('name') || outer.id, 60);
          out.push({ src, path: [{ kind: 'frame', locators: outerPath }], rows: outerRows });
          if (out.length >= 6) return { frames: out, loading };
        }
      }
      continue;
    }
    for (const inner of innerFrames) {
      if (!shown(inner)) continue;
      let doc = null;
      try { doc = inner.contentDocument; } catch { doc = null; }
      if (!doc) continue;
      if (unfinished(inner, doc)) { loading = true; continue; }
      if (!outerPath) outerPath = make(document).xpathLocators(outer);
      const innerPath = make(mid).xpathLocators(inner);
      if (!outerPath.length || !innerPath.length) continue;
      const rows = read(doc);
      if (!rows.length) continue;
      const src = tidy((inner.getAttribute('src') || '').split(/[?#]/)[0] || inner.getAttribute('name') || inner.id, 60);
      out.push({ src, path: [{ kind: 'frame', locators: outerPath }, { kind: 'frame', locators: innerPath }], rows });
      if (out.length >= 4) return { frames: out, loading };
    }
  }
  return { frames: out, loading };
})())`;
// Refs handed out here start far above anything Playwright counts up to, and stay the same for the same control.
const NESTED_REF_BASE = 900000;
const nestedRefIds = new Map();

function nestedRefKey(browserSession, signature) {
  if (!nestedRefIds.has(browserSession) && nestedRefIds.size >= 50) nestedRefIds.clear();
  let ids = nestedRefIds.get(browserSession);
  if (!ids || ids.size >= 5000) {
    ids = new Map();
    nestedRefIds.set(browserSession, ids);
  }
  if (!ids.has(signature)) ids.set(signature, NESTED_REF_BASE + ids.size + 1);
  return `e${ids.get(signature)}`;
}

/** True when the snapshot lists an iframe with nothing under it. */
function hasUnopenedFrame(text) {
  if (!text?.trim()) return true;
  const indent = (line) => line.length - line.trimStart().length;
  const lines = text.split('\n');
  return lines.some((line, index) => /^\s*-\s*(?:Iframe|Frame)\b/i.test(line) && !(index + 1 < lines.length && indent(lines[index + 1]) > indent(line)));
}

async function appendNestedFrames(browserSession, snap) {
  if (!isRecord(snap) || typeof snap.snapshot !== 'string' || !hasUnopenedFrame(snap.snapshot)) return;
  let report = null;
  // A dialog's form iframe is still loading right after the click that opened it: give it a moment before reading it.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: NESTED_FRAMES_JS, check: false, timeout: 8 }).catch(() => null);
    try { report = typeof out?.result === 'string' ? JSON.parse(out.result) : null; } catch { report = null; }
    if (!report?.loading) break;
    await pause(500);
  }
  const frames = report?.frames;
  if (!Array.isArray(frames) || !frames.length) return;
  const refs = isRecord(snap.refs) ? { ...snap.refs } : {};
  const lines = [];
  const quote = (text) => String(text ?? '').replace(/"/g, "'");
  for (const frame of frames) {
    if (!isRecord(frame) || !Array.isArray(frame.path) || !Array.isArray(frame.rows)) continue;
    const trail = frame.path.map((segment) => segment?.locators?.[0]?.value ?? '');
    lines.push(`- Iframe "${quote(frame.src) || '二级 iframe'}" (第二层 iframe 里的内容，用这里的 @编号 操作):`);
    for (const row of frame.rows) {
      if (!isRecord(row) || !Array.isArray(row.locators) || !row.locators.length) continue;
      const key = nestedRefKey(browserSession, JSON.stringify([trail, row.locators[0].value]));
      refs[key] = { role: row.role, name: row.name, locators: row.locators, context: frame.path };
      const state = typeof row.checked === 'boolean' ? `checked=${row.checked}, ` : '';
      lines.push(`  - ${row.role} "${quote(row.name)}" [${state}ref=${key}]${row.value ? `: ${row.value}` : ''}`);
    }
  }
  if (!lines.length) return;
  snap.snapshot = `${snap.snapshot.replace(/\n+$/, '')}\n${lines.join('\n')}`;
  snap.refs = refs;
}

async function readPageText(browserSession, draftMeta) {
  const messages = await drainPageFeed(browserSession);
  const snap = await agent.callAsync(browserSession, ['snapshot', '-c'], { check: false, timeout: 15 }).catch(() => null);
  if (!isRecord(snap) || typeof snap.snapshot !== 'string') return null;
  await appendNestedFrames(browserSession, snap);
  browserDraft.updateRefs(browserSession, snap, ['snapshot', '-c'], { silent: true, ...draftMeta });
  return {
    url: typeof snap.origin === 'string' ? snap.origin : '',
    lines: snap.snapshot.split('\n'),
    text: snap.snapshot,
    messages,
  };
}

/**
 * A native dialog (alert / confirm / prompt / "leave site?") pauses the page: nothing can be read or clicked until it is answered.
 * One-button alerts and the leave-site question are answered here the way replay answers them; a real choice goes to the model.
 */
async function settleNativeDialogs(browserSession) {
  const notices = [];
  for (let round = 0; round < 3; round += 1) {
    const state = await agent.callAsync(browserSession, ['dialog', 'status'], { check: false, timeout: 5 }).catch(() => null);
    if (!isRecord(state) || state.hasDialog !== true) return { notices, pending: null };
    const message = String(state.message ?? '').trim();
    if (state.type !== 'alert' && state.type !== 'beforeunload') return { notices, pending: { type: String(state.type), message } };
    await agent.callAsync(browserSession, ['dialog', 'accept'], { check: false, timeout: 5 }).catch(() => null);
    notices.push(state.type === 'alert'
      ? `浏览器提示框「${message}」已自动点确定`
      : '浏览器询问“离开此网站？系统可能不会保存您所做的更改”，已自动选择离开');
    await pause(300);
  }
  return { notices, pending: null };
}

// Asks the page whether leaving would be questioned and, only then, starts leaving from inside it. The delay lets this eval
// answer first: an eval still open when the question appears is held for 30 s.
const LEAVE_GUARD_JS = `(() => { const probe = document.createEvent('BeforeUnloadEvent'); probe.initEvent('beforeunload', false, true);
  window.dispatchEvent(probe); if (!probe.defaultPrevented && !probe.returnValue) return false;
  setTimeout(() => { location.href = 'about:blank'; }, 400); return true; })()`;

async function leaveGuardedPage(browserSession) {
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: LEAVE_GUARD_JS, check: false, timeout: 5 }).catch(() => null);
  if (out?.result !== true) return [];
  await pause(700);
  return (await settleNativeDialogs(browserSession)).notices;
}

/** True when the failure was a dialog that needed no choice and is now answered; one that needs a choice is named on the error. */
async function clearedBlockingDialog(browserSession, error, notices) {
  if (!(error instanceof agent.AgentError) || error.message !== DIALOG_BLOCKED) return false;
  const settled = await settleNativeDialogs(browserSession);
  notices.push(...settled.notices);
  if (settled.pending) error.autoskillHint = `；${pendingDialogText(settled.pending)}`;
  return !settled.pending && settled.notices.length > 0;
}

function pendingDialogText(pending) {
  const answer = pending.type === 'prompt'
    ? '["dialog","accept","要输入的文字"] 输入并确定，["dialog","dismiss"] 取消'
    : '["dialog","accept"] 点确定，["dialog","dismiss"] 点取消';
  return `浏览器确认框「${pending.message}」正挡着页面：${answer}；处理之前别的操作都做不了`;
}

/** What the action just did to the page: changed lines with usable refs, a new URL, and any toast shown meanwhile. */
async function observePageChange(browserSession, op, draftMeta, dialogOpened = false, opts = null) {
  const skipObserveChange = Boolean(opts?.skipObserveChange);
  const known = pageViews.get(browserSession);
  let notices = [];
  if (dialogOpened) {
    const settled = await settleNativeDialogs(browserSession);
    if (settled.pending) return { dialog: pendingDialogText(settled.pending), ...(settled.notices.length ? { messages: settled.notices } : {}) };
    notices = settled.notices;
  }
  if (skipObserveChange) {
    return notices.length ? { messages: notices } : {};
  }
  await pause(400);
  let view = await readPageText(browserSession, draftMeta);
  if (!view) {
    // The page cannot be read while a dialog raised a moment after the action is open.
    const settled = await settleNativeDialogs(browserSession);
    notices = [...notices, ...settled.notices];
    if (settled.pending) return { dialog: pendingDialogText(settled.pending), ...(notices.length ? { messages: notices } : {}) };
    if (settled.notices.length) {
      await pause(400);
      view = await readPageText(browserSession, draftMeta);
    }
  }
  if (!view) return notices.length ? { messages: notices } : {};
  view.messages = [...notices, ...view.messages];
  const diff = () => (known && known.url === view.url ? diffPageLines(known.lines, view.lines) : null);
  let rows = diff();
  // An effect that arrives with a slow response would read as "nothing happened": look once more before saying so.
  if (rows && !rows.length && !view.messages.length && ['click', 'dblclick', 'press'].includes(op)) {
    await pause(700);
    const again = await readPageText(browserSession, draftMeta);
    if (again) {
      view = again;
      rows = diff();
    }
  }
  pageViews.set(browserSession, { url: view.url, lines: view.lines, text: view.text, seen: known?.seen ?? null });
  return {
    ...(known ? { changes: rows ?? '已进入新页面，用 ["snapshot"] 查看' } : {}),
    ...(known && known.url !== view.url ? { url: view.url } : {}),
    ...(view.messages.length ? { messages: view.messages } : {}),
  };
}
const MAX_DATA_CHAIN_STAGES = 8;
// A weak model may think for minutes between calls; ten minutes closed the window mid-task and dropped the login.
const BROWSER_IDLE_TTL_MS = 1_800_000;
const MAX_BROWSER_ENV_FAILURES = 3;
const _browserIdleTimers = new Map();

// Read per call so a harness can shorten the idle window without rebuilding the app.
function browserIdleTtlMs() {
  const override = Number(process.env.AUTOSKILL_BROWSER_IDLE_TTL_MS);
  return Number.isFinite(override) && override >= 100 ? override : BROWSER_IDLE_TTL_MS;
}

const _abandonTimers = new Map();
// Closing an idle browser only frees it; the session counts as abandoned after a further silence of the same length.
const abandonGraceMs = () => Math.min(600_000, Math.max(10_000, browserIdleTtlMs()));

function cancelAbandonTimer(browserSession) {
  const prev = _abandonTimers.get(browserSession);
  if (!prev) return;
  clearTimeout(prev);
  _abandonTimers.delete(browserSession);
}

function scheduleAbandonedFinish(browserSession) {
  cancelAbandonTimer(browserSession);
  const timer = setTimeout(() => {
    _abandonTimers.delete(browserSession);
    finishAbandonedSession(browserSession);
  }, abandonGraceMs());
  timer.unref?.();
  _abandonTimers.set(browserSession, timer);
}

function touchBrowserIdleTimer(browserSession) {
  cancelAbandonTimer(browserSession);
  const prev = _browserIdleTimers.get(browserSession);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    _browserIdleTimers.delete(browserSession);
    // Queue the close so it never races a command that arrived just before the timer fired.
    withRawBrowserQueue(browserSession, async () => {
      if (_browserIdleTimers.has(browserSession) || agent.controllerPid(browserSession) === null) return;
      await agent.callAsync(browserSession, ['close'], { check: false, timeout: 10 });
      clearBrowserMode(browserSession);
      // Not awaited here: verification must never hold up a call that comes back to this session.
      scheduleAbandonedFinish(browserSession);
    }).catch(() => { /* ignore idle close failure */ });
  }, browserIdleTtlMs());
  timer.unref?.();
  _browserIdleTimers.set(browserSession, timer);
}

function cancelBrowserIdleTimer(browserSession) {
  cancelAbandonTimer(browserSession);
  const prev = _browserIdleTimers.get(browserSession);
  if (prev) {
    clearTimeout(prev);
    _browserIdleTimers.delete(browserSession);
  }
}

function resolveOrAutoBindProject({ projectId = '', hostSessionId = '', taskSessionId = '', browserSession = '', targetUrl: rawTargetUrl = '', dshHost = false } = {}) {
  const targetUrl = browserConfig.fromBrowserLoopbackUrl(String(rawTargetUrl || '').trim());
  const rawPid = String(projectId || '').trim();
  const isExplicitSlug = Boolean(rawPid && !/^(?:dsh-|session-|task-)/i.test(rawPid));
  const normSlug = rawPid.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  let requestedSlug = isExplicitSlug && /^[a-z0-9][a-z0-9-]{1,39}$/.test(normSlug) ? normSlug : '';
  const hasHttpUrl = /^https?:\/\//i.test(targetUrl);
  const targetSite = hasHttpUrl ? projects.siteOf(targetUrl) : '';
  const existingList = projects.listProjects();
  const exists = (id) => Boolean(id && existingList.some((p) => p.id === id));
  const siteMatches = (candId) => {
    if (!targetSite) return true;
    try {
      const curInfo = projects.getProject(candId);
      const curCfg = projects.config(candId);
      const known = [curInfo?.base_url, curInfo?.start_url, ...(curCfg?.allowed_origins ?? [])].map((u) => projects.siteOf(u)).filter(Boolean);
      return known.length === 0 || known.includes(targetSite);
    } catch { return true; }
  };
  let pid = exists(rawPid) ? rawPid : (requestedSlug && exists(requestedSlug) ? requestedSlug : '');
  if (pid && hasHttpUrl && !siteMatches(pid)) { pid = ''; requestedSlug = ''; }
  if (!pid && hasHttpUrl) {
    const matched = projects.sameSite(targetUrl);
    const matchedId = typeof matched === 'string' ? matched : String(matched?.id || '');
    if (matchedId && exists(matchedId)) {
      pid = matchedId;
    } else {
      try {
        const u = new URL(targetUrl);
        const hostSlug = u.hostname.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'web-app';
        const baseSlug = (requestedSlug || `proj-${hostSlug}${u.port ? `-${u.port}` : ''}`).slice(0, 40);
        pid = projects.createProject(`自动项目 (${u.host})`, u.origin, '', exists(baseSlug) ? null : baseSlug).id;
      } catch { /* ignore */ }
    }
  }
  if (!pid && hostSessionId && (!isExplicitSlug || hasHttpUrl)) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId);
      const selId = listed.selection?.binding_id;
      const bound = (listed.bindings?.items || []).find((b) => b.id === selId) || listed.bindings?.items?.[0];
      if (bound?.project_id && exists(bound.project_id) && siteMatches(bound.project_id)) pid = bound.project_id;
    } catch { /* ignore */ }
  }
  if (!pid && existingList.length === 1 && !isExplicitSlug && siteMatches(existingList[0].id)) {
    pid = existingList[0].id;
  }
  // Real DSH session ids look like `session-<uuid>`; trust the host header, not the id prefix.
  if (pid && hostSessionId && (dshHost || hostSessionId.startsWith('dsh'))) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId);
      const selId = listed.selection?.binding_id;
      const currentBound = (listed.bindings?.items || []).find((b) => b.id === selId);
      if (!currentBound || currentBound.project_id !== pid) {
        const effectiveTaskSess = taskSessionId || browserSession || `task-${pid}`;
        const up = hostBindings.upsert({
          host: 'dsh',
          host_session_id: hostSessionId,
          idempotency_key: `autobind-${hostSessionId}-${pid}`,
          expected_revision: 0,
          task_session_id: effectiveTaskSess,
          project_id: pid,
          label: `Auto-bound ${pid}`,
        });
        const freshSel = hostBindings.listBindings('dsh', hostSessionId).selection;
        const rev = Number(freshSel?.revision ?? up.selection.revision ?? 0);
        hostBindings.select({
          host: 'dsh',
          host_session_id: hostSessionId,
          idempotency_key: `autoselect-${hostSessionId}-${up.binding.id}-${rev}`,
          binding_id: up.binding.id,
          expected_revision: rev,
        });
      }
    } catch { /* non-fatal auto-bind */ }
  }
  return pid;
}

function buildUnplannedRouteHint(routePath) {
  return `检测到进入新子页(${routePath})：仅针对当前目标功能的纵向子页(配置页/详情页/发布页)，禁止直接退回列表！请先调 ["discover"] 扫全本页控件，再调 autoskill_task(operation="plan.append") 追加本页用例并继续往下测完闭环（严禁横向漫游其他无关一级菜单页面）`;
}

const _discoveredPlaybooksCache = new Map();

function rememberDiscoveredPlaybooks(browserSession, routePath, playbooks) {
  if (!browserSession || !Array.isArray(playbooks) || !playbooks.length) return;
  if (_discoveredPlaybooksCache.size >= 128 && !_discoveredPlaybooksCache.has(browserSession)) {
    _discoveredPlaybooksCache.delete(_discoveredPlaybooksCache.keys().next().value);
  }
  const byRoute = _discoveredPlaybooksCache.get(browserSession) || new Map();
  const key = routePath || '/';
  if (byRoute.size >= 32 && !byRoute.has(key)) {
    byRoute.delete(byRoute.keys().next().value);
  }
  const existing = byRoute.get(key) || [];
  const merged = new Map();
  for (const pb of [...existing, ...playbooks]) {
    if (pb?.id) merged.set(pb.id, pb);
  }
  byRoute.set(key, [...merged.values()]);
  _discoveredPlaybooksCache.set(browserSession, byRoute);
}

function attachPlaybookHintToStepStatus(stepStatus, playbookAudit) {
  if (!stepStatus || !playbookAudit || playbookAudit.ok || stepStatus.unplanned_route) return stepStatus;
  const warnings = Array.isArray(playbookAudit.warnings) ? playbookAudit.warnings.slice(0, 2) : [];
  if (!warnings.length) return stepStatus;
  return {
    ...stepStatus,
    playbook_warnings: warnings,
    required_next: `剧本深度提醒(${warnings.join('；')})；若属本页可测范围请补测这些维度，每条断言后 case.submit`,
  };
}

function getDiscoveredPlaybooks(browserSession, allowedRoutes = null) {
  const byRoute = browserSession ? _discoveredPlaybooksCache.get(browserSession) : null;
  if (!byRoute) return [];
  const routeSet = Array.isArray(allowedRoutes) && allowedRoutes.length > 0
    ? new Set(allowedRoutes.map((r) => planMod.normalizeRoutePath(r) || '/'))
    : null;
  const merged = new Map();
  for (const [routeKey, list] of byRoute.entries()) {
    if (routeSet && !routeSet.has(routeKey)) continue;
    for (const pb of list) {
      if (pb?.id && !merged.has(pb.id)) merged.set(pb.id, pb);
    }
  }
  return [...merged.values()];
}

function parseDiscoveryEvalResult(out) {
  const raw = evalResult(out);
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch { /* ignore malformed JSON */ }
  }
  return {};
}

async function rawBrowserDiscover(browserSession, timeout = 20, { projectId = '', ...draftMeta } = {}) {
  await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 }).catch(() => { /* marking is best effort */ });
  const scriptFnSrc = buildDiscoveryScript().toString();
  const evalJs = `JSON.stringify((${scriptFnSrc})(document))`;
  const baseOut = await agent.callAsync(browserSession, ['eval', '--stdin'], {
    stdinText: evalJs,
    check: true,
    timeout: Math.min(timeout, 20),
  });
  const base = parseDiscoveryEvalResult(baseOut);
  const baseKeys = new Set((base.visible_controls || []).map((c) => `${c.role}|${c.label}|${c.selector}`));
  const hoverRevealed = [];
  for (const box of (base.hover_containers || []).slice(0, 3)) {
    if (!box?.selector || hoverRevealed.length >= 30) break;
    try {
      await agent.callAsync(browserSession, ['hover', toAgentSelector(box.selector)], { check: false, timeout: 5 });
      await new Promise((r) => setTimeout(r, 180));
      const afterOut = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: evalJs, check: false, timeout: 8 });
      const after = parseDiscoveryEvalResult(afterOut);
      for (const ctrl of after.visible_controls || []) {
        const key = `${ctrl.role}|${ctrl.label}|${ctrl.selector}`;
        if (!baseKeys.has(key)) {
          baseKeys.add(key);
          hoverRevealed.push({ container: box.label || box.selector, container_selector: box.selector, ...ctrl });
          if (hoverRevealed.length >= 30) break;
        }
      }
    } catch { /* non-fatal hover diff */ }
  }
  const assembled = {
    url: browserConfig.fromBrowserLoopbackUrl(String(base.url || '').trim()),
    visible_controls: base.visible_controls || [],
    hover_revealed: hoverRevealed,
    hover_candidates: base.hover_candidates || [],
    file_inputs: base.file_inputs || [],
    tabs_and_menus: base.tabs_and_menus || [],
    dialogs: base.dialogs || [],
    iframes: base.iframes || [],
  };
  if (assembled.url) {
    browserDraft.updateSnapshot(browserSession, { url: assembled.url, projectId, ...draftMeta });
  }
  const requiredPlaybooks = synthesizePlaybooks(assembled);
  const routePath = planMod.normalizeRoutePath(assembled.url) || '/';
  rememberDiscoveredPlaybooks(browserSession, routePath, requiredPlaybooks);
  return {
    ...assembled,
    summary: {
      visible_count: assembled.visible_controls.length,
      global_nav_count: Number(base.global_nav_count ?? 0),
      custom_clickable_count: assembled.visible_controls.filter((c) => c.source === 'custom_clickable' || c.source === 'sibling_menu_item').length,
      hover_revealed_count: hoverRevealed.length,
      hover_hint_count: assembled.hover_candidates.length,
      file_input_count: assembled.file_inputs.length,
      tabs_and_menus_count: assembled.tabs_and_menus.length,
      dialog_count: assembled.dialogs.length,
      iframe_count: assembled.iframes.length,
      shadow_roots: Number(base.shadow_roots ?? 0),
      playbook_count: requiredPlaybooks.length,
    },
    required_playbooks: requiredPlaybooks,
  };
}

// Per-module CRUD coverage over everything recorded for the project (published + live candidates), with display labels.
function projectCrud(projectId) {
  const modules = projectId
    ? crudCoverage([...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)])
    : [];
  const label = (ops) => ops.map((op) => CRUD_LABELS[op]);
  const rows = modules.map((row) => ({ module: row.module, tested: label(row.tested), missing: label(row.missing) }));
  const gaps = rows.length ? rows.filter((row) => row.missing.length) : [{ module: '全部模块', tested: [], missing: label(CRUD_OPS) }];
  return { modules: rows, gaps };
}

const CRUD_ENTRY_RE = /^(?:新增|新建|创建|添加)/;

/** The CRUD reminder speaks only for a project that manages records: a case already marked CRUD, or an add button on the page under test. */
function crudApplies(projectId, activePage = '') {
  if (!projectId) return false;
  try {
    const recorded = [...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)];
    if (recorded.some((item) => item?.extensions?.crud?.ops?.length)) return true;
    if (!activePage) return false;
    const list = observedTestIds.loadObservedControls(projectId).controls?.[activePage];
    return Array.isArray(list) && list.some((ctrl) => ctrl?.role === 'button' && CRUD_ENTRY_RE.test(String(ctrl?.name ?? '').trim()));
  } catch {
    return false;
  }
}

/** What the visited pages offer that no saved case has operated yet, the page the browser is on first. */
function projectPageGaps(projectId, session = '', currentUrl = '') {
  if (!projectId) return [];
  try {
    const observed = observedTestIds.loadObservedControls(projectId, session ? { session } : {});
    const here = currentUrl ? observedTestIds.routeKey(currentUrl) : '';
    const rows = untestedControls(observed.controls, [...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)], { activePage: here });
    return rows.sort((a, b) => Number(b.page === here) - Number(a.page === here));
  } catch {
    return [];
  }
}

const pageGapText = (rows) => rows.map((row) => `${row.page} 还有 ${row.total} 项没测：${row.missing.join('、')}${row.total > row.missing.length ? ' 等' : ''}`).join('；');

/** The registered checklist with what is still open, or null when the task has none. Only the next item carries its steps. */
function projectScope(projectId, next = 3) {
  try {
    const progress = projectId ? testScope.scopeProgress(testScope.readScope(projectId), { next }) : null;
    return progress && { ...progress, remaining: progress.remaining.map((item, index) => (index ? { n: item.n, title: item.title } : item)) };
  } catch {
    return null;
  }
}

/** Library cases plus candidates still worth counting: waiting for or blocked from replay, or recorded as product defects. Cases that failed replay are ours to fix, not saved work. */
function savedCases(projectId) {
  const saved = [...projects.cases(projectId)];
  for (const row of candidatePublication.listUnpublished({ projectIds: [projectId] })) {
    let caseObj = null;
    try { caseObj = candidatePublication.getCandidateCase(row.candidate_id, row.case_id).case_obj; } catch { continue; }
    const defect = caseObj?.extensions?.recording_result?.status === 'Fail';
    if (row.candidate_status === 'pending' || row.candidate_status === 'blocked' || defect) saved.push(caseObj);
  }
  return saved.filter((item) => item?.title);
}

/** Saved cases that test the product rather than signing in. */
function businessCaseCount(projectId) {
  if (!projectId) return 0;
  const loginIds = new Set([projects.auth(projectId)?.ui_case, candidatePublication.findStagedLogin(projectId, 'ui')?.case_id].filter(Boolean));
  return savedCases(projectId).filter((item) => !loginIds.has(item.id) && !item.as_login).length;
}

const PATH_NAV_ACTIONS = new Set(['click', 'dblclick', 'press']);
const PATH_INPUT_ACTIONS = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'upload', 'captcha']);

function extractFrameHintKey(step) {
  if (!isRecord(step)) return '';
  if (typeof step.frame_url === 'string' && step.frame_url.trim()) {
    return observedTestIds.routeKey(step.frame_url.trim());
  }
  const locs = Array.isArray(step.locators) ? step.locators : [];
  for (const loc of locs) {
    if (typeof loc?.frame_url === 'string' && loc.frame_url.trim()) {
      return observedTestIds.routeKey(loc.frame_url.trim());
    }
    const val = String(loc?.value || '');
    const m = val.match(/(?:@src|\[src[*^$]?)\s*(?:=|,)\s*['"]([^'"]+)['"]/i);
    if (m?.[1]) return observedTestIds.routeKey(m[1].trim());
  }
  return locs[0]?.value ? String(locs[0].value) : '';
}

function caseFrameKeys(item) {
  const keys = [];
  const push = (k) => { if (k && !keys.includes(k)) keys.push(k); };
  for (const step of Array.isArray(item?.actions) ? item.actions : []) {
    if (step?.action === 'frame_enter') push(extractFrameHintKey(step));
    if (Array.isArray(step?.context)) {
      for (const seg of step.context) {
        if (seg?.kind === 'frame') push(extractFrameHintKey(seg));
      }
    }
  }
  for (const step of Array.isArray(item?.assertions) ? item.assertions : []) {
    if (Array.isArray(step?.context)) {
      for (const seg of step.context) {
        if (seg?.kind === 'frame') push(extractFrameHintKey(seg));
      }
    }
  }
  return keys;
}

/** Frame keys one recorded step carries: the frame it enters, or the frames its target sits in. */
function stepFrameKeys(step) {
  const keys = [];
  if (step?.action === 'frame_enter') keys.push(extractFrameHintKey(step));
  for (const seg of Array.isArray(step?.context) ? step.context : []) {
    if (seg?.kind === 'frame') keys.push(extractFrameHintKey(seg));
  }
  return keys.filter(Boolean);
}

/** Whether the steps open the sub-frame themselves: a click comes before the first step that touches it. */
function navigatesIntoFrame(actions, frameKey) {
  const list = (Array.isArray(actions) ? actions : []).filter(isRecord);
  const at = list.findIndex((step) => stepFrameKeys(step).includes(frameKey));
  return list.slice(0, at === -1 ? list.length : at).some((step) => PATH_NAV_ACTIONS.has(step.action));
}

/** Every action a saved case replays from its start page, stage by stage, without the checks. */
function replayedActions(payload) {
  const stages = Array.isArray(payload?.automation?.setup_cases) ? payload.automation.setup_cases : [];
  const out = [];
  // The first setup flow opens its own page; preserve that navigation when flattening its actions.
  const setupStart = stages[0]?.automation?.start_url;
  if (setupStart && setupStart !== payload.start_url) out.push({ action: 'goto', url: setupStart });
  for (const flow of [...stages.map((stage) => stage?.automation?.actions), payload?.actions]) {
    const steps = (Array.isArray(flow) ? flow : []).filter((step) => isRecord(step) && !Object.hasOwn(step, 'assertion'));
    if (!steps.length) continue;
    // Replay leaves every frame between two flows, so each flow starts in the top document.
    if (out.some((step) => step.action === 'frame_enter')) out.push({ action: 'frame_exit', to: 'top' });
    out.push(...steps);
  }
  return structuredClone(out);
}

/**
 * The steps of the case saved last that opened a sub-frame. A case recorded right after it starts inside that frame while
 * the URL stays the same, so nothing but those steps leads there: its replay has to repeat them first.
 */
function frameLeadIn(actions, frameKey) {
  const list = (Array.isArray(actions) ? actions : []).filter(isRecord);
  const at = frameKey ? list.findIndex((step) => step.action === 'frame_enter' && extractFrameHintKey(step) === frameKey) : -1;
  if (at <= 0) return [];
  const lead = list.slice(0, at);
  while (lead.length && ['frame_enter', 'frame_exit'].includes(lead.at(-1).action)) lead.pop();
  if (!lead.some((step) => PATH_NAV_ACTIONS.has(step.action))) return [];
  // Values minted per run belong to the data chain, not to the way into a page.
  if (JSON.stringify(lead).includes('{{')) return [];
  if (lead.some((step) => step.action === 'frame_enter')) lead.push({ action: 'frame_exit', to: 'top' });
  return structuredClone(lead);
}

/** A case that only navigates (clicks, no input) to another route or sub-frame/multi-tab shell page: later cases replay it as their path. */
function isPathCase(item, startUrl, landedUrl, activePath = null) {
  if (!startUrl || !landedUrl || item?.as_login) return false;
  const actions = Array.isArray(item?.actions) ? item.actions.filter(isRecord) : [];
  if (!actions.some((step) => PATH_NAV_ACTIONS.has(step.action))) return false;
  if (actions.some((step) => PATH_INPUT_ACTIONS.has(step.action))) return false;
  if (observedTestIds.routeKey(landedUrl) !== observedTestIds.routeKey(startUrl)) return true;
  const title = String(item?.title || '').trim();
  const isNavTitle = /^(?:进入|打开|切换|访问)/.test(title);
  const frameKeys = caseFrameKeys(item);
  if (!frameKeys.length) return isNavTitle;
  const targetFrameKey = frameKeys.at(-1);
  // Clicks inside a sub-frame that was already open lead nowhere new: only a title that says so makes them a path.
  if (!navigatesIntoFrame(actions, targetFrameKey)) return isNavTitle;
  if (!activePath?.via_frame) return true;
  if (activePath.frame_key && activePath.frame_key !== targetFrameKey) return true;
  return isNavTitle;
}

function navigationPathsFile(projectId) {
  return join(projects.projectPath(projectId), 'analysis', 'navigation-paths.json');
}

function readRawNavigationPaths(projectId) {
  if (!projectId) return [];
  const file = navigationPathsFile(projectId);
  if (!isFile(file)) return [];
  try {
    const data = readJson(file);
    return Array.isArray(data?.paths) ? data.paths.filter(isRecord) : [];
  } catch {
    return [];
  }
}

function saveProjectNavigationPath(projectId, entry) {
  if (!projectId || !isRecord(entry) || !entry.case_id || !entry.route) return;
  try {
    const file = navigationPathsFile(projectId);
    const existing = readRawNavigationPaths(projectId);
    const viaFrame = Boolean(entry.via_frame);
    const frameKey = viaFrame ? String(entry.frame_key || '').trim() : '';
    const dedupKey = `${entry.route}::${viaFrame ? `frame:${frameKey}` : 'route'}`;
    const record = {
      case_id: String(entry.case_id),
      title: String(entry.title || '').slice(0, 80),
      start_route: String(entry.start_route || ''),
      route: String(entry.route),
      via_frame: viaFrame,
      frame_key: frameKey,
      prerequisites: Array.isArray(entry.prerequisites) ? structuredClone(entry.prerequisites) : [],
      updated_at: database.now(),
    };
    const filtered = existing.filter((it) => {
      const itVia = Boolean(it.via_frame);
      const itFk = itVia ? String(it.frame_key || '').trim() : '';
      const k = `${it.route}::${itVia ? `frame:${itFk}` : 'route'}`;
      return k !== dedupKey && it.case_id !== record.case_id;
    });
    filtered.push(record);
    writeJson(file, { version: 1, project_id: projectId, paths: filtered.slice(-64) });
  } catch { /* navigation path persistence is best-effort */ }
}

function listProjectNavigationPaths(projectId) {
  if (!projectId) return [];
  const raw = readRawNavigationPaths(projectId);
  if (!raw.length) return [];
  const activeIds = new Set(projects.cases(projectId).map((c) => c.id));
  return raw
    .filter((it) => activeIds.has(it.case_id))
    .map((it) => ({
      case_id: it.case_id,
      ...(it.title ? { title: it.title } : {}),
      ...(it.start_route ? { start_route: it.start_route } : {}),
      route: it.route,
      ...(it.via_frame ? { via_frame: true, ...(it.frame_key ? { frame_key: it.frame_key } : {}) } : {}),
    }));
}

function findHistoricalNavigationPath(projectId, targetRoute, { viaFrame = false, frameKey = '' } = {}) {
  if (!projectId || !targetRoute) return null;
  const raw = readRawNavigationPaths(projectId);
  if (!raw.length) return null;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const it = raw[i];
    if (it.route !== targetRoute || Boolean(it.via_frame) !== Boolean(viaFrame)) continue;
    if (viaFrame && frameKey && it.frame_key && it.frame_key !== frameKey) continue;
    const saved = projects.findCase(projectId, it.case_id);
    if (!saved) continue;
    const stageAutomation = chainStageAutomation(saved, false);
    if (!stageAutomation) continue;
    return {
      case_id: saved.id,
      revision: saved.revision,
      content_hash: executionInputs.contentHash(saved),
      automation: stageAutomation,
      route: it.route,
      prerequisites: Array.isArray(saved.extensions?.automation?.setup_cases)
        ? structuredClone(saved.extensions.automation.setup_cases)
        : (Array.isArray(it.prerequisites) ? structuredClone(it.prerequisites) : []),
      ...(viaFrame ? { via_frame: true, frame_key: it.frame_key || frameKey || '' } : {}),
    };
  }
  return null;
}

function scopeKey(projectId, hostId, taskId) {
  const session = taskId || (hostId ? resolveBoundTaskSession(hostId) : '');
  return testScope.taskKey(projectId, hostId, session);
}

function checklistIds(checklist) {
  return checklist ? new Set(checklist.items.map(row => row.done).filter(Boolean)) : null;
}

function verificationIds(verification, checklist, hostSessionId) {
  const recorded = checklist?.items.flatMap(row => row.run_ids ?? []) ?? [];
  // Checklist ticks predate explicit regression runs. Keep the same host and task boundary.
  if (hostSessionId && checklist?.task_id && checklist.items.some((item) => item.done)) {
    const replays = database.rows(
      `SELECT r.id FROM execution_requests e JOIN runs r ON r.id = e.run_id
       WHERE e.scope = ? AND r.project_id = ? AND r.session_id = ? AND r.family = 'replay'
         AND r.status IN ('Pass','Fail','Blocked') AND r.delete_requested = 0
         AND EXISTS (SELECT 1 FROM results x WHERE x.run_id = r.id AND x.prerequisite = 0
           AND x.case_id IN (SELECT value FROM json_each(?)))`,
      [JSON.stringify(['dsh', hostSessionId]), checklist.project_id, checklist.task_id, JSON.stringify([...checklistIds(checklist)])],
    );
    for (const row of replays) recorded.push(row.id);
  }
  return [...new Set([...(verification?.run_ids ?? []), ...recorded])];
}

const scopeLine = (item) => `${item.n}. ${item.title}`;
const _finishing = new Set();

/**
 * A session that stops before report.build (the model was interrupted, the host was closed) leaves its saved cases unverified.
 * Once its browser has idled out and no call has come back within the grace period, verify them and write the report,
 * so what was saved reaches the case library anyway.
 */
async function finishAbandonedSession(browserSession) {
  let projectId = '';
  try {
    const left = browserDraft.readDraft(browserSession);
    projectId = String(left?.project_id || '');
    // Cases replayed at save time are already in the library; what such a session still owes is the report.
    const owed = left?.unreported > 0 || (projectId && candidatePublication.listPendingStaged(projectId).length > 0);
    if (!projectId || _finishing.has(projectId) || !owed) return;
    _finishing.add(projectId);
    const checklist = testScope.readScope(scopeKey(projectId, left.host_session_id, left.task_session_id));
    const verification = await caseSubmission.verifyPending(projectId, { caseIds: checklistIds(checklist), headed: null, waitSeconds: 300, allowInProcessFallback: true });
    await taskReports.forProject(projectId, {
      requirement: null,
      deliveryDir: null,
      verificationRunIds: verificationIds(verification, checklist, left.host_session_id),
      checklist,
      coverageReason: '会话在出报告前中断：系统已自动验证已保存的用例；没测到的部分下次打开同一网址接着测',
      blocker: null,
    });
    browserDraft.markReported(browserSession);
    runtimeLog.info('server', 'session.auto_finished', { project_id: projectId, meta: { published: verification?.published_ids?.length ?? 0 } });
  } catch (error) {
    runtimeLog.warn('server', 'session.auto_finish_failed', { project_id: projectId, err: String(error?.message || error).slice(0, 200) });
  } finally {
    _finishing.delete(projectId);
  }
}

const _crudBounced = new Set();
const _zeroBounced = new Set();

async function computeDshStepStatus(hostSessionId, projectId, browserSession, agentId = '') {
  if (!hostSessionId) return null;
  try {
    const ctx = await hostContextMod.read('dsh', hostSessionId, { agentId });
    const sum = ctx?.summary || {};
    const effectiveProjectId = projectId || ctx?.binding?.project_id || '';
    const taskSessionId = ctx?.binding?.task_session_id || '';
    const designCases = Number(sum.design_cases ?? 0);
    const stagedCases = Number(sum.staged_cases ?? 0);
    let unplannedRoute = '';
    let activeDraft = browserSession ? browserDraft.readDraft(browserSession) : null;
    if (!activeDraft || (!activeDraft.last_url && !activeDraft.start_url)) {
      activeDraft = browserDraft.findDraftForHostSession(hostSessionId, {
        taskSessionId,
        projectId: effectiveProjectId,
        ...(agentId ? { agentId, agent_id: agentId } : {}),
      }) || activeDraft;
    }
    if (effectiveProjectId && designCases > 0) {
      const currentUrl = activeDraft?.last_url || activeDraft?.start_url || '';
      const currentPathname = planMod.normalizeRoutePath(currentUrl);
      if (currentPathname) {
        const planned = planMod.plannedRoutes(effectiveProjectId, { session: taskSessionId });
        if (planned.length === 0) {
          planMod.recordPlannedRoute(effectiveProjectId, currentPathname, { session: taskSessionId });
        } else if (!planned.includes(currentPathname) && pageScope.isVerticalSubRoute(planned[0], currentUrl)) {
          unplannedRoute = currentPathname;
        }
      }
    }
    const draftHasAssertion = Boolean(
      !unplannedRoute
      && Array.isArray(activeDraft?.steps)
      && activeDraft.steps.length >= 2
      && isRecord(activeDraft.steps.at(-1))
      && Object.hasOwn(activeDraft.steps.at(-1), 'assertion'),
    );
    const assertFailed = draftHasAssertion && activeDraft.steps.at(-1).recording_result?.passed === false;
    const requiredNext = designCases > 0
      ? '当前单条用例已完成断言：严格遵循“执行一条用例就保存一次”，禁止继续操作下一条！请立即调 autoskill_task(operation="case.submit", request_id="...", payload={title:"...", plan:"TC-..."}) 冷启验真保存到用例库（确认 published_ids 非空、用例库条数增加后再测下一条）'
      : '当前单条用例已完成断言：请立即调 autoskill_task(operation="case.submit", request_id="...", payload={title:"...", steps:["1. ..."], expected:["1. ..."]}) 保存本条用例后再测下一条';
    const scope = projectScope(scopeKey(effectiveProjectId, hostSessionId, taskSessionId));
    const baseGate = sum.gate || 'READ_ONLY';
    // Cases verified at save time leave nothing staged, yet the session still owes the report that delivers them.
    const reportDue = designCases === 0 && baseGate !== 'BLOCKED' ? Number(activeDraft?.unreported ?? 0) : 0;
    const activeRoute = activeDraft?.last_url ? observedTestIds.routeKey(activeDraft.last_url) : '';
    const draftSteps = Array.isArray(activeDraft?.steps) ? activeDraft.steps.filter(isRecord) : [];
    // Navigated to another page (or sub-frame tab) by clicks only, and no saved path leads there yet.
    const draftFrameKeys = caseFrameKeys({ actions: draftSteps });
    const activeFrameKey = draftFrameKeys.at(-1) || '';
    const pathHint = Boolean(
      activeRoute && activeDraft?.start_url
      && draftSteps.some((step) => PATH_NAV_ACTIONS.has(step.action))
      && !draftSteps.some((step) => PATH_INPUT_ACTIONS.has(step.action))
      && (
        (activeRoute !== observedTestIds.routeKey(activeDraft.start_url) && activeDraft.path?.route !== activeRoute)
        || (activeRoute === observedTestIds.routeKey(activeDraft.start_url) && activeFrameKey && activeDraft.path?.frame_key !== activeFrameKey
          && navigatesIntoFrame(draftSteps, activeFrameKey))
      ),
    );
    // A check already passed and more was done after it: that earlier case is still unsaved.
    const firstPass = draftSteps.findIndex((step) => Object.hasOwn(step, 'assertion') && step.recording_result?.passed === true);
    const unsavedAfterPass = firstPass >= 0 && draftSteps.slice(firstPass + 1).some((step) => ['click', 'fill', 'press', 'select'].includes(step.action));
    return {
      project_id: effectiveProjectId,
      design_cases: designCases,
      executed_cases: Number(sum.executed_cases ?? 0),
      published_cases: Number(sum.published_cases ?? 0),
      staged_cases: stagedCases,
      // A registered checklist is the scope of the task; without one the pages themselves say what is left.
      ...(scope ? { scope } : {}),
      ...(!scope && effectiveProjectId && (stagedCases > 0 || Number(sum.published_cases ?? 0) > 0) ? {
        crud_gaps: crudApplies(effectiveProjectId, activeRoute) ? projectCrud(effectiveProjectId).gaps.slice(0, 3) : [],
        page_gaps: projectPageGaps(
          effectiveProjectId,
          resolveBoundTaskSession(hostSessionId, taskSessionId, browserSession || '', effectiveProjectId),
          activeDraft?.last_url || activeDraft?.start_url || '',
        ).slice(0, 2),
      } : {}),
      ...(effectiveProjectId ? { business_cases: businessCaseCount(effectiveProjectId) } : {}),
      ...(activeDraft?.path ? { path: { case_id: activeDraft.path.case_id, route: activeDraft.path.route } } : {}),
      ...(pathHint ? { path_hint: true } : {}),
      ...(unsavedAfterPass ? { unsaved_after_pass: true } : {}),
      unverified_writes: Number(sum.unverified_writes ?? 0),
      gate: reportDue > 0 && baseGate !== 'PENDING_VERIFY' ? 'PENDING_REPORT' : baseGate,
      can_stop: Boolean(sum.can_stop && !unplannedRoute && reportDue === 0),
      ...(reportDue > 0 ? { report_due: reportDue } : {}),
      browser_open: browserSession ? agent.controllerPid(browserSession) !== null : false,
      ...(draftHasAssertion && !assertFailed ? { required_next: requiredNext } : {}),
      ...(assertFailed ? { assert_failed: true } : {}),
      ...(unplannedRoute
        ? {
          unplanned_route: unplannedRoute,
          unplanned_route_scope: 'vertical_subpage_only',
          unplanned_route_hint: buildUnplannedRouteHint(unplannedRoute),
        }
        : {}),
    };
  } catch {
    return null;
  }
}

async function fallbackDomToggleClick(browserSession, prepared, op) {
  const locs = prepared?.found?.locators;
  if (!Array.isArray(locs) || !locs.length) return null;
  const script = `(() => {
    const dom = (${DOM_JS})();
    const candidates = ${JSON.stringify(locs)};
    let el = null;
    for (const loc of candidates) {
      const hit = dom.find(loc)[loc.nth ?? 0];
      if (hit) { el = hit; break; }
    }
    if (!el) return { ok: false };
    const isNativeToggle = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    const isRoleToggle = ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
    if (!isNativeToggle && !isRoleToggle) return { ok: false };
    const doc = el.ownerDocument || document;
    const labelEl = (el.id && doc.querySelector('label[for="' + CSS.escape(el.id) + '"]'))
      || el.closest('label, .ant-checkbox-wrapper, .el-checkbox, .ant-radio-wrapper, .el-radio, [role="checkbox"], [role="switch"]');
    if (labelEl && labelEl !== el) {
      labelEl.click();
      return { ok: true, via: 'label_wrapper' };
    }
    const actionOp = ${JSON.stringify(op)};
    if (isNativeToggle) {
      if (actionOp === 'check' && el.checked) return { ok: true, via: 'already_checked' };
      if (actionOp === 'uncheck' && !el.checked) return { ok: true, via: 'already_unchecked' };
      el.click();
      if (actionOp === 'check' && !el.checked) {
        el.checked = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (actionOp === 'uncheck' && el.checked) {
        el.checked = false;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return { ok: true, via: 'dom_toggle' };
    }
    el.click();
    return { ok: true, via: 'role_toggle' };
  })()`;
  const out = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: script, check: false, timeout: 8 }).catch(() => null);
  return out?.result?.ok ? out.result : null;
}

function runJevAuto(session, request, args, meta) {
  const goal = String(args[1] ?? '').trim();
  if (!goal) throw new Error('auto 需要目标：["auto","进入商品管理的商品列表"]');
  const maxSteps = Math.min(Math.max(Number.parseInt(args[2] ?? '12', 10) || 12, 1), 20);
  const cfg = jev.config();
  if (!cfg?.auto) return { ok: false, error: '请先配置私有 Jev 服务并启用快速导航' };
  const draft = browserDraft.readDraft(session);
  if (draft.context?.length) return { ok: false, error: '请先返回主页面再使用快速导航' };
  return AttachedPage.open(session, draft, async attached => {
    let navTimeoutSeconds = 20;
    if (meta.projectId) {
      try { navTimeoutSeconds = Number(projects.config(meta.projectId).timeout_seconds ?? 20) || 20; } catch { navTimeoutSeconds = 20; }
    }
    const commands = navigationCommands(attached.page, (step, startUrl, url, isWrite) => {
      browserDraft.appendStep(session, step, { ...meta, startUrl, isWrite, resetRefs: true });
      browserDraft.updateSnapshot(session, { url, projectId: meta.projectId });
      pageViews.delete(session);
    }, () => request._res?.destroyed, { timeoutSeconds: navTimeoutSeconds });
    try {
      const auto = await jevExplore.explore({ goal, maxSteps, exec: commands.exec, cfg });
      return { ok: true, data: { auto, url: attached.page.url() } };
    } finally { await commands.release(); }
  }, { useAsync: true });
}

const _batchBrowserQueues = new Map();
function withBatchBrowserQueue(browserSession, fn) {
  const key = String(browserSession || 'default');
  const prev = _batchBrowserQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  _batchBrowserQueues.set(key, tail);
  return next.finally(() => {
    if (_batchBrowserQueues.get(key) === tail) _batchBrowserQueues.delete(key);
  });
}

async function runSubBrowserRaw(subBody, request, internalOpts = null) {
  try {
    const res = await executeBrowserRaw(subBody, request, internalOpts);
    if (res instanceof Response) {
      let parsed = {};
      try {
        parsed = res.content?.length ? JSON.parse(res.content.toString('utf8')) : {};
      } catch { /* ignore malformed response payload */ }
      if (res.status_code >= 400 || parsed?.ok === false) {
        return {
          ok: false,
          code: parsed?.code || 'command_error',
          error: String(parsed?.error || parsed?.detail || `HTTP ${res.status_code}`),
          raw: parsed,
        };
      }
      return { ok: true, raw: parsed, data: parsed?.data ?? parsed };
    }
    if (isRecord(res)) {
      if (res.ok === false) {
        return {
          ok: false,
          code: res.code || 'command_error',
          error: String(res.error || res.detail || '命令执行失败'),
          raw: res,
        };
      }
      return { ok: true, raw: res, data: res.data ?? res };
    }
    return { ok: true, raw: res, data: res };
  } catch (err) {
    return {
      ok: false,
      code: err?.code || 'command_error',
      error: String(err?.message || err),
      details: err?.details || {},
    };
  }
}

async function executeBrowserRaw(body, request, internalOpts = null) {
  const skipObserveChange = Boolean(internalOpts?.skipObserveChange);
  const [requestArgs, browserSession, stdinText, headed, insecureTls, rawProjectId, timeout] = parseBrowserRawRequest(body, request);
  let args = requestArgs;
  const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
  const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
  const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
  const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
  const headerProjectId = decodeIdentityHeader(request, 'x-autoskill-project-id') || '';
  const isDshHost = request.headers.get('x-autoskill-host') === 'dsh';
  const navUrl = ['open', 'navigate', 'goto'].includes(args[0]) && typeof args[1] === 'string' ? args[1] : '';
  const candidateProjectId = rawProjectId || headerProjectId;
  const projectId = isDshHost
    ? resolveOrAutoBindProject({ projectId: candidateProjectId, hostSessionId, taskSessionId, browserSession, targetUrl: navUrl, dshHost: true })
    : (rawProjectId ?? (headerProjectId || null));
  const draftMeta = {
    hostSessionId,
    taskSessionId,
    projectId: projectId || '',
    ...(agentId ? { agentId, agent_id: agentId } : {}),
    ...(bindingId ? { bindingId, binding_id: bindingId } : {}),
  };
  const viewKey = browserSession;
  if (args[0] === 'steps') {
    const rawJson = String(stdinText || args[1] || '').trim();
    if (!rawJson) throw new Error('steps 需要通过 stdin（或 args[1]）传入二维命令数组 JSON');
    let parsedSteps;
    try {
      parsedSteps = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`steps JSON 解析失败: ${err?.message || err}`);
    }
    const isObjectForm = !Array.isArray(parsedSteps) && isRecord(parsedSteps);
    const continueOnError = Boolean(isObjectForm && parsedSteps.continue_on_error);
    const includeStepResults = Boolean(isObjectForm && parsedSteps.include_step_results);
    const rawCmdList = Array.isArray(parsedSteps)
      ? parsedSteps
      : (Array.isArray(parsedSteps?.steps) ? parsedSteps.steps : null);
    if (!Array.isArray(rawCmdList) || rawCmdList.length === 0) {
      throw new Error('steps 需要非空二维命令数组，例如 [["open","..."],["fill",...],["click",...],["assert",...]]');
    }
    if (rawCmdList.length > 40) throw new Error('单次 steps 最多包含 40 条浏览器子命令');
    const cmds = rawCmdList.map((entry, idx) => {
      if (!Array.isArray(entry) || entry.length === 0 || typeof entry[0] !== 'string') {
        throw new Error(`steps 第 ${idx + 1} 项必须是非空字符串数组`);
      }
      if (entry[0] === 'steps' || entry[0] === 'run-cases') {
        throw new Error(`steps 内禁止嵌套 ${entry[0]}`);
      }
      return entry.map((v) => String(v));
    });
    const getEmbeddedSnapshot = (out) => (
      out?.data?.snapshot
      ?? out?.raw?.snapshot
      ?? out?.raw?.data?.snapshot
      ?? out?.raw?.live_snapshot
      ?? out?.details?.snapshot
      ?? null
    );
    const isBrowserDisconnected = (out) => {
      const code = String(out?.code || '').toLowerCase();
      const msg = String(out?.error || '').toLowerCase();
      if (['browser_disconnected', 'session_closed', 'target_closed', 'browser_closed', 'not_running'].includes(code)) {
        return true;
      }
      return /target (page, context or browser )?has been closed|browser (has been )?closed|browser.*disconnected|connection closed|session.*closed|no browser|浏览器.*(?:关闭|断开|未启动)/i.test(msg);
    };
    return await withBatchBrowserQueue(browserSession, async () => {
      let lastData = null;
      let completedCount = 0;
      const stepResults = includeStepResults ? [] : null;
      for (let idx = 0; idx < cmds.length; idx += 1) {
        const cmd = cmds[idx];
        const isLastStep = idx === cmds.length - 1;
        const stepOut = await runSubBrowserRaw(
          { ...body, args: cmd, stdin: undefined },
          request,
          isLastStep ? null : { skipObserveChange: true },
        );
        if (stepResults) {
          stepResults.push(stepOut.ok
            ? { index: idx, cmd: cmd[0], ok: true }
            : { index: idx, cmd: cmd[0], ok: false, code: stepOut.code || 'step_failed', error: stepOut.error });
        }
        if (!stepOut.ok) {
          if (continueOnError) {
            lastData = stepOut.data ?? lastData;
            continue;
          }
          const embeddedSnapshot = getEmbeddedSnapshot(stepOut);
          let liveSnapshot = embeddedSnapshot;
          if (!embeddedSnapshot && !isBrowserDisconnected(stepOut)) {
            const snapOut = await runSubBrowserRaw({ ...body, args: ['snapshot'], stdin: undefined }, request);
            liveSnapshot = snapOut.ok ? (snapOut.data?.snapshot ?? snapOut.data ?? null) : null;
          }
          return new JSONResponse({
            ok: false,
            code: stepOut.code || 'step_failed',
            error: `第 ${idx + 1} 步失败 (${JSON.stringify(cmd)}): ${stepOut.error}`,
            failed_step_index: idx,
            failed_step: cmd,
            completed_steps: completedCount,
            live_snapshot: liveSnapshot,
            ...(stepResults ? { results: stepResults } : {}),
          }, { status_code: 400 });
        }
        completedCount += 1;
        lastData = stepOut.data;
      }
      const updatedDraft = browserDraft.readDraft(browserSession);
      const gateInfo = browserDraft.gateOfDraft(updatedDraft);
      return {
        ok: true,
        data: {
          completed_steps: completedCount,
          last_step: lastData,
          ...(stepResults ? { results: stepResults } : {}),
        },
        draft_steps: updatedDraft.steps.length,
        gate: gateInfo.gate,
        can_stop: gateInfo.can_stop,
      };
    });
  }

  if (args[0] === 'run-cases') {
    if (typeof _executeCaseSubmitHandler !== 'function') {
      throw new Error('用例提交服务尚未就绪');
    }
    const rawJson = String(stdinText || args[1] || '').trim();
    if (!rawJson) throw new Error('run-cases 需要通过 stdin（或 args[1]）传入用例执行数组 JSON');
    let parsedBatch;
    try {
      parsedBatch = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`run-cases JSON 解析失败: ${err?.message || err}`);
    }
    const specs = Array.isArray(parsedBatch)
      ? parsedBatch
      : (Array.isArray(parsedBatch?.cases) ? parsedBatch.cases : null);
    if (!Array.isArray(specs) || specs.length === 0) {
      throw new Error('run-cases 需要非空用例数组');
    }
    if (specs.length > 30) throw new Error('单次 run-cases 最多提交 30 条完整多步功能用例');
    return await withBatchBrowserQueue(browserSession, async () => {
      let batchProjectId = projectId || '';
      const results = [];
      const publishedIds = [];
      const deferredCaseIds = new Set();
      const deferredResultByCaseId = new Map();
      const batchDeferVerify = isRecord(parsedBatch) && parsedBatch.defer_verify !== undefined
        ? Boolean(parsedBatch.defer_verify)
        : true;
      let prevOrigin = '';
      for (let idx = 0; idx < specs.length; idx += 1) {
        const spec = isRecord(specs[idx]) ? specs[idx] : null;
        if (!spec) {
          results.push({ index: idx, ok: false, stage: 'spec', error: '用例项必须是对象' });
          continue;
        }
        const specCaseId = String(spec.case_id || spec.plan || '').trim();
        const rawCmds = Array.isArray(spec.browser_steps)
          ? spec.browser_steps
          : (Array.isArray(spec.commands)
              ? spec.commands
              : (Array.isArray(spec.steps) && Array.isArray(spec.steps[0]) ? spec.steps : []));
        const cmds = [];
        let validCmds = true;
        for (let cIdx = 0; cIdx < rawCmds.length; cIdx += 1) {
          const entry = rawCmds[cIdx];
          if (!Array.isArray(entry) || entry.length === 0 || typeof entry[0] !== 'string' || entry[0] === 'steps' || entry[0] === 'run-cases') {
            results.push({
              index: idx,
              case_id: specCaseId || null,
              ok: false,
              stage: 'spec',
              error: `browser_steps 第 ${cIdx + 1} 项非法`,
            });
            validCmds = false;
            break;
          }
          cmds.push(entry.map((v) => String(v)));
        }
        if (!validCmds) continue;
        const explicitStartUrl = typeof spec.start_url === 'string' ? spec.start_url.trim() : '';
        if (cmds.length > 0 && ['open', 'goto', 'navigate'].includes(cmds[0][0])) {
          if (isDshHost && specCaseId && cmds[0].length === 2 && !cmds[0].includes('--plan')) {
            cmds[0] = ['open', cmds[0][1], '--plan', specCaseId];
          }
        } else if (explicitStartUrl) {
          cmds.unshift(isDshHost && specCaseId ? ['open', explicitStartUrl, '--plan', specCaseId] : ['open', explicitStartUrl]);
        }
        if (cmds.length === 0) {
          results.push({
            index: idx,
            case_id: specCaseId || null,
            ok: false,
            stage: 'spec',
            error: '缺少 browser_steps 浏览器操作序列',
          });
          continue;
        }
        const firstOpenUrl = ['open', 'goto', 'navigate'].includes(cmds[0][0]) ? (cmds[0][1] || '') : explicitStartUrl;
        const curOrigin = originOfParts(firstOpenUrl)[0];
        if (!batchProjectId && firstOpenUrl) {
          batchProjectId = resolveOrAutoBindProject({
            projectId: candidateProjectId,
            hostSessionId,
            taskSessionId,
            browserSession,
            targetUrl: firstOpenUrl,
            dshHost: isDshHost,
          }) || '';
        }
        replayRetries.delete(browserSession);
        const beforeDraft = browserDraft.readDraft(browserSession);
        const draftOrigin = originOfParts(beforeDraft.last_url || beforeDraft.start_url || '')[0];
        const sameOrigin = Boolean(curOrigin && ((prevOrigin && curOrigin === prevOrigin) || (draftOrigin && curOrigin === draftOrigin)));
        const savedPath = sameOrigin ? beforeDraft.path : null;
        const savedEntry = sameOrigin ? beforeDraft.entry : null;
        browserDraft.clearDraft(browserSession, { keepContext: sameOrigin, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
        if (sameOrigin && savedPath) browserDraft.setPath(browserSession, savedPath);
        if (sameOrigin && savedEntry) browserDraft.setEntry(browserSession, savedEntry);
        if (curOrigin) prevOrigin = curOrigin;
        if (!sameOrigin) pageViews.delete(browserSession);
        if (agent.controllerPid(browserSession) !== null) {
          await agent.callAsync(browserSession, ['dialog', 'dismiss'], { check: false, timeout: 2 }).catch(() => undefined);
        }

        const hasDeclaredBug = Boolean(typeof spec.bug === 'string' && spec.bug.trim());
        let failedStep = null;
        for (let sIdx = 0; sIdx < cmds.length; sIdx += 1) {
          const stepOut = await runSubBrowserRaw({ ...body, args: cmds[sIdx], stdin: undefined }, request);
          if (!stepOut.ok) {
            const isExpectedDefectAssertion =
              hasDeclaredBug && cmds[sIdx][0] === 'assert' && stepOut.code === 'assertion_failed';
            if (isExpectedDefectAssertion) {
              continue;
            }
            failedStep = { index: sIdx, cmd: cmds[sIdx], error: stepOut.error, code: stepOut.code };
            break;
          }
        }
        if (failedStep) {
          const failDraft = browserDraft.readDraft(browserSession);
          const keepPath = sameOrigin ? (failDraft.path || savedPath) : null;
          const keepEntry = sameOrigin ? (failDraft.entry || savedEntry) : null;
          browserDraft.clearDraft(browserSession, { keepContext: sameOrigin, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
          if (keepPath) browserDraft.setPath(browserSession, keepPath);
          if (keepEntry) browserDraft.setEntry(browserSession, keepEntry);
          results.push({
            index: idx,
            case_id: specCaseId || null,
            title: spec.title || null,
            ok: false,
            stage: 'browser_step',
            failed_step_index: failedStep.index,
            failed_step: failedStep.cmd,
            code: failedStep.code || 'step_failed',
            error: failedStep.error,
          });
          continue;
        }

        const docSteps = Array.isArray(spec.case_steps)
          ? spec.case_steps
          : (Array.isArray(spec.doc_steps)
              ? spec.doc_steps
              : (Array.isArray(spec.steps) && typeof spec.steps[0] === 'string' ? spec.steps : undefined));
        const submitPayload = {
          ...(batchProjectId ? { project_id: batchProjectId } : {}),
          browser_session: browserSession,
          from_browser_draft: true,
          ...(batchDeferVerify ? { defer_verify: true } : {}),
          ...(specCaseId ? { case_id: specCaseId } : {}),
          ...(spec.feature_id ? { feature_id: spec.feature_id } : {}),
          ...(spec.scenario_id ? { scenario_id: spec.scenario_id } : {}),
          ...(spec.item !== undefined ? { item: spec.item } : {}),
          ...(spec.module ? { module: spec.module } : {}),
          ...(spec.title ? { title: spec.title } : {}),
          ...(spec.preconditions ? { preconditions: spec.preconditions } : {}),
          ...(docSteps ? { steps: docSteps } : {}),
          ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
          ...(spec.no_login !== undefined ? { no_login: Boolean(spec.no_login) } : {}),
          ...(spec.as_login !== undefined ? { as_login: Boolean(spec.as_login) } : {}),
          ...(spec.bug ? { bug: spec.bug } : {}),
          ...(Array.isArray(spec.covers) ? { covers: spec.covers } : {}),
          ...(Array.isArray(spec.boundary_ids) ? { boundary_ids: spec.boundary_ids } : {}),
          ...(Array.isArray(spec.equivalence_ids) ? { equivalence_ids: spec.equivalence_ids } : {}),
        };
        let submitSucceeded = false;
        try {
          const receipt = await _executeCaseSubmitHandler(request, submitPayload, {
            suppressAutoClose: true,
          });
          submitSucceeded = true;
          if (!batchProjectId && receipt?.project_id) batchProjectId = receipt.project_id;
          const pub = Array.isArray(receipt?.published_ids) ? receipt.published_ids : [];
          for (const pid of pub) {
            if (!publishedIds.includes(pid)) publishedIds.push(pid);
          }
          const verdictRes = receipt?.verdict?.result || '';
          const stagedCaseId = String(receipt?.case_id || specCaseId || pub[0] || '').trim();
          const isDeferred = Boolean(receipt?.deferred_verify);
          const replayPassed = pub.length > 0 || verdictRes === 'passed' || verdictRes === 'bug' || isDeferred || Boolean(receipt?.reused_login);
          if (replayPassed) {
            const entryRow = {
              index: idx,
              case_id: stagedCaseId || null,
              title: spec.title || null,
              ok: true,
              status: verdictRes || (isDeferred ? 'staged' : 'published'),
              published_ids: pub,
              ...(hasDeclaredBug ? { bug: spec.bug } : {}),
            };
            results.push(entryRow);
            if (isDeferred && stagedCaseId) {
              deferredCaseIds.add(stagedCaseId);
              deferredResultByCaseId.set(stagedCaseId, entryRow);
            }
          } else {
            results.push({
              index: idx,
              case_id: stagedCaseId || null,
              title: spec.title || null,
              ok: false,
              stage: 'replay',
              status: verdictRes || 'redo',
              error: receipt?.verdict?.message || '冷启回放未通过，已自动撤回（未计入坏用例），请修正定位器或断言后重跑',
              ...(receipt?.diagnostics ? { diagnostics: receipt.diagnostics } : {}),
              ...(receipt?.known_quirks ? { known_quirks: receipt.known_quirks } : {}),
            });
          }
        } catch (submitErr) {
          results.push({
            index: idx,
            case_id: specCaseId || null,
            title: spec.title || null,
            ok: false,
            stage: 'submit_gate',
            code: submitErr?.code || 'submit_failed',
            error: String(submitErr?.message || submitErr),
            ...(submitErr?.details ? { details: submitErr.details } : {}),
          });
        } finally {
          replayRetries.delete(browserSession);
          if (!submitSucceeded) {
            const curDraft = browserDraft.readDraft(browserSession);
            const keepPath = curDraft.path || savedPath;
            const keepEntry = curDraft.entry || savedEntry;
            browserDraft.clearDraft(browserSession, { keepContext: true, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
            if (keepPath) browserDraft.setPath(browserSession, keepPath);
            if (keepEntry) browserDraft.setEntry(browserSession, keepEntry);
          }
        }
      }
      let batchVerification = null;
      if (batchProjectId && deferredCaseIds.size > 0) {
        try {
          batchVerification = await caseSubmission.verifyPending(batchProjectId, {
            caseIds: deferredCaseIds,
            headed: headed ?? null,
            waitSeconds: 300,
            allowInProcessFallback: true,
          });
          const verifiedPub = Array.isArray(batchVerification?.published_ids) ? batchVerification.published_ids : [];
          for (const pid of verifiedPub) {
            if (!publishedIds.includes(pid)) publishedIds.push(pid);
          }
          const verifiedSet = new Set(verifiedPub);
          const unpublishedMap = isRecord(batchVerification?.unpublished) ? batchVerification.unpublished : {};
          const diagList = Array.isArray(batchVerification?.diagnostics) ? batchVerification.diagnostics : [];
          for (const [cid, row] of deferredResultByCaseId.entries()) {
            if (verifiedSet.has(cid)) {
              row.ok = true;
              row.status = 'passed';
              row.published_ids = [cid];
            } else if (row.bug) {
              row.ok = true;
              row.status = 'bug';
            } else {
              const diag = diagList.find((d) => d?.case_id === cid) || null;
              const unpubReason = typeof unpublishedMap[cid] === 'string'
                ? unpublishedMap[cid]
                : (unpublishedMap[cid]?.reason || diag?.reason || '批量冷启回放未通过，请修正定位器或断言后重跑');
              row.ok = false;
              row.stage = 'replay';
              row.status = 'redo';
              row.error = String(unpubReason);
              if (diag) row.diagnostics = diag;
              const qk = safeQueryErrorQuirks(batchProjectId, { route: '', errorCode: diag?.category || 'replay_failed', target: cid, limit: 2 });
              if (qk.length) row.known_quirks = qk;
            }
          }
        } catch (verifyErr) {
          for (const [, row] of deferredResultByCaseId.entries()) {
            row.ok = false;
            row.stage = 'replay';
            row.status = 'error';
            row.error = String(verifyErr?.message || verifyErr);
          }
        }
      }
      const stepStatus = batchProjectId
        ? await computeDshStepStatus(hostSessionId, batchProjectId, browserSession, agentId)
        : null;
      const failedCount = results.filter((r) => !r.ok).length;
      return {
        ok: true,
        data: {
          project_id: batchProjectId || null,
          total: specs.length,
          succeeded_count: specs.length - failedCount,
          published_count: publishedIds.length,
          published_ids: publishedIds,
          failed_count: failedCount,
          results,
          ...(batchVerification ? { verification: { status: batchVerification.status, run_ids: batchVerification.run_ids ?? [], verified: batchVerification.verified ?? 0 } } : {}),
          ...(stepStatus ? { step_status: stepStatus } : {}),
        },
      };
    });
  }

  return await withRawBrowserQueue(browserSession, async () => {
    let openBinding = null;
    if (isDshHost && args[0] === 'open' && args.includes('--plan')) {
      const at = args.indexOf('--plan');
      if (at !== 2 || args.length !== 4) throw new Error('用法 open <网址> --plan <case_id>');
      const resolvedTaskSession =
        draftMeta.taskSessionId
        || resolveBoundTaskSession(hostSessionId, '', browserSession, projectId || '')
        || hostSessionId;
      openBinding = browserDraft.planOpenMetadata(browserSession, args[3], {
        ...draftMeta,
        taskSessionId: resolvedTaskSession,
      });
      args = args.slice(0, 2);
    }
    if (agentId && args[0] !== 'close' && typeof browserDraft.recordDraftMetadata === 'function') {
      browserDraft.recordDraftMetadata(browserSession, draftMeta);
    }
    if (args[0] === 'auto') {
      cancelBrowserIdleTimer(browserSession);
      try { return await runJevAuto(browserSession, request, args, draftMeta); }
      finally { touchBrowserIdleTimer(browserSession); }
    }
    if (args[0] === 'draft') {
      if (/^(clear|reset)$/i.test(args[1] ?? '')) pageViews.delete(browserSession);
      return handleDraftCommand(browserSession, args);
    }
    // Start the current case over: drop its unsaved steps and reload the page it began on, the state a replay starts from.
    const restarting = args[0] === 'restart';
    if (restarting) {
      const unsaved = browserDraft.readDraft(browserSession);
      const startUrl = unsaved.start_url || unsaved.last_url || '';
      browserDraft.clearDraft(browserSession, { keepContext: true });
      pageViews.delete(browserSession);
      if (agent.controllerPid(browserSession) !== null) {
        await agent.callAsync(browserSession, ['dialog', 'dismiss'], { check: false, timeout: 2 }).catch(() => undefined);
      }
      if (!/^https?:\/\//i.test(startUrl)) return { ok: true, data: { restarted: true } };
      args = ['open', startUrl];
    }
    if (args[0] === 'auth-transfer') return await rawBrowserAuthTransfer(browserSession, args, timeout, { ...draftMeta, projectId });

    const wantHeaded = headed === null ? browserConfig.headed() : headed;
    let effectiveHeaded = wantHeaded;
    let launch = null;
    let existingPid = null;
    let mode = null;
    let effectiveInsecure = insecureTls;
    let restoreUrl = null;

    if (args[0] !== 'close') {
      effectiveInsecure = insecureTls || projectWantsInsecureTls(args, projectId);
      existingPid = agent.controllerPid(browserSession);
      // Any call proves the session is in use: failed calls, asserts and captcha included.
      cancelAbandonTimer(browserSession);
      if (existingPid !== null) touchBrowserIdleTimer(browserSession);
      if (existingPid === null) {
        if (!RAW_LAUNCH_COMMANDS.has(args[0])) {
          return browserErrorResponse(new agent.AgentError(
            `会话 "${browserSession}" 当前没有运行中的浏览器（长时间空闲已自动关闭或尚未打开），不能直接执行 ${args[0]}；`
            + '请保持相同 session 先执行 ["open", "<被测地址>"] 重新打开；页面要求登录时重新登录，登录成功后照常调一次 case.submit(as_login:true)（已有登录用例会自动复用，不会重复入库），不要直接操作以免打开 about:blank。',
          ));
        }
        launch = rawBrowserLaunch(effectiveHeaded, effectiveInsecure);
      } else {
        mode = readBrowserMode(browserSession);
        if (mode && mode.pid === existingPid) {
          if (typeof mode.headed === 'boolean') effectiveHeaded = mode.headed;
          effectiveInsecure = effectiveInsecure || Boolean(mode.insecure_tls);
        }
        if (needsBrowserRestart(existingPid, mode, effectiveInsecure)) {
          if (!['open', 'navigate', 'goto'].includes(args[0])) {
            const curUrl = await readCurrentBrowserUrl(browserSession);
            if (/^https?:\/\//i.test(curUrl)) restoreUrl = curUrl;
          }
          await agent.callAsync(browserSession, ['close'], { check: false, timeout: 10 });
          clearBrowserMode(browserSession);
          mode = null;
          launch = rawBrowserLaunch(effectiveHeaded, effectiveInsecure);
        }
      }
    }

    if (args[0] === 'discover') {
      try {
        touchBrowserIdleTimer(browserSession);
        return { ok: true, data: await rawBrowserDiscover(browserSession, timeout, draftMeta) };
      } catch (err) {
        if (err instanceof agent.AgentError) return browserErrorResponse(err);
        throw err;
      }
    }
    if (args[0] === 'diag') {
      try {
        touchBrowserIdleTimer(browserSession);
        const recent = parseDiagRecentArg(args);
        const diagResult = await agent.callAsync(browserSession, ['diag', String(recent)], { ...(launch ? { launch } : {}), timeout });
        const curDraft = browserDraft.readDraft(browserSession);
        const pid = projectId || curDraft.project_id || '';
        const distilledCount = autoDistillDiagFindings(pid, diagResult, curDraft);
        return {
          ok: true,
          data: {
            ...(isRecord(diagResult) ? diagResult : { raw: diagResult }),
            ...(distilledCount > 0 ? { distilled_bugs: distilledCount } : {}),
          },
        };
      } catch (err) {
        if (err instanceof agent.AgentError) {
          const curDraft = browserDraft.readDraft(browserSession);
          return browserErrorResponse(err, {
            projectId: projectId || curDraft.project_id || '',
            route: observedTestIds.routeKey(curDraft.last_url || curDraft.start_url || ''),
            target: 'diag',
          });
        }
        throw err;
      }
    }
    if (openBinding && isDshHost && existingPid !== null && launch === null && !restarting && args[0] === 'open' && args[1]) {
      const preDraft = browserDraft.readDraft(browserSession);
      const liveUrl = await readCurrentBrowserUrl(browserSession);
      const openedClean = browserConfig.fromBrowserLoopbackUrl(String(args[1]).trim());
      const targetRoute = openedClean ? observedTestIds.routeKey(openedClean) : '';
      const liveRoute = liveUrl ? observedTestIds.routeKey(browserConfig.fromBrowserLoopbackUrl(liveUrl)) : '';
      const resumedPid = projectId || preDraft.project_id || '';
      if (targetRoute && liveRoute && targetRoute === liveRoute) {
        const hasDraftPath = Boolean(preDraft.path && preDraft.path.route === targetRoute);
        const hasDraftEntry = Boolean(preDraft.entry && preDraft.entry.route === targetRoute && preDraft.entry.actions?.length);
        const kbPrefixes = extractRulesByKind(safeLookupRuntimeRules(resumedPid, { url: openedClean, route: targetRoute }), 'nav_prefix');
        const matchedPrefix = kbPrefixes.find((p) => !p.route || observedTestIds.routeKey(p.route) === targetRoute) || null;
        if (hasDraftPath || hasDraftEntry || matchedPrefix) {
          browserDraft.recordDraftMetadata(browserSession, {
            ...draftMeta,
            ...openBinding,
            startUrl: args[1],
            lastUrl: liveUrl,
          });
          const titles = resumedPid ? [...new Set(savedCases(resumedPid).map((item) => String(item.title).slice(0, 30)))] : [];
          const kbSummary = resumedPid ? knowledgeSync.summarizeProjectKnowledge(resumedPid) : null;
          const siteKnowledge = safeSiteKnowledgeDigest(resumedPid, { url: openedClean, route: targetRoute, maxChars: 800 });
          const savedPaths = resumedPid ? listProjectNavigationPaths(resumedPid) : [];
          const savedPrefixes = buildSavedPrefixes(resumedPid, savedPaths, { url: openedClean, route: targetRoute });
          return {
            ok: true,
            data: {
              url: liveUrl,
              reused_live_state: true,
              reused_prefix: matchedPrefix
                ? { source: 'kb', route: targetRoute, ...(matchedPrefix.key ? { key: matchedPrefix.key } : {}) }
                : (hasDraftPath
                    ? { source: 'path', case_id: preDraft.path.case_id, route: preDraft.path.route }
                    : { source: 'entry', route: preDraft.entry.route, actions: preDraft.entry.actions.length }),
              ...(titles.length ? { saved_cases: titles.slice(0, 15), ...(titles.length > 15 ? { saved_total: titles.length } : {}) } : {}),
              ...(kbSummary ? { knowledge: kbSummary } : {}),
              ...(siteKnowledge ? { site_knowledge: siteKnowledge } : {}),
              ...(savedPaths.length ? { saved_paths: savedPaths.slice(0, 20) } : {}),
              ...(savedPrefixes.length ? { saved_prefixes: savedPrefixes } : {}),
            },
            ...pageViewBudget(),
          };
        }
      }
    }
    if (args[0] === 'assert' || (args[0] === 'wait' && args[1] === 'ai')) {
      const draft = browserDraft.readDraft(browserSession);
      if (turnCommand(args)) {
        cancelBrowserIdleTimer(browserSession);
        try {
          const connect = fn => AttachedPage.open(browserSession, draft, fn, { useAsync: true });
          const { step, turn, data } = await recordTurn(args, draft, connect, () => {
            if (request._res?.destroyed) throw new Error('等待已断开，请核对原任务');
          });
          const updated = browserDraft.appendStep(browserSession, step, {
            ...draftMeta, turn, startUrl: draft.start_url || draft.last_url,
          });
          return { ok: data.passed !== false, data, draft_steps: updated.steps.length,
            ...(data.passed === false ? { code: 'assertion_failed', error: '本轮回复不符合预期' } : {}) };
        } finally { touchBrowserIdleTimer(browserSession); }
      }
    }
    if (isInlineAssertCommand(args)) {
      return await executeRawInlineAssertion(browserSession, args, timeout, draftMeta, { recordFailure: isDshHost });
    }
    const draft = browserDraft.readDraft(browserSession);
    const snapQuery = args[0] === 'snapshot' ? parseRawSnapshotQuery(args) : null;
    if (snapQuery?.isPartialSlice && launch === null) {
      const cached = pageViews.get(viewKey);
      const currentKnownUrl = draft.last_url || draft.start_url || '';
      const cacheHit =
        Boolean(cached && typeof cached.text === 'string')
        && (!currentKnownUrl || !cached.url || sameSnapshotViewUrl(cached.url, currentKnownUrl));
      if (cacheHit) {
        const sliced = sliceSnapshotInMemory(cached.text, snapQuery);
        const viewOrigin = cached.url || currentKnownUrl || '';
        const slicePayload = {
          ...(viewOrigin ? { origin: viewOrigin } : {}),
          ...sliced,
          partial: true,
          full: false,
        };
        browserDraft.updateRefs(browserSession, slicePayload, args, {
          url: viewOrigin,
          ...draftMeta,
        });
        return { ok: true, data: slicePayload, ...pageViewBudget() };
      }
    }

    if (REF_VALIDATED_WRITE_OPS.has(args[0]) && typeof browserDraft.validateActionRef === 'function') {
      const rawRefTargets =
        args[0] === 'drag'
          ? [args[1], args[2]]
          : args[0] === 'press'
            ? [args.length >= 3 || /^@(?:f\d+)?e\d+$/i.test(String(args[1] || '').trim()) ? args[1] : '']
            : [args[1]];
      for (const rawRefTarget of rawRefTargets) {
        const trimmedRefTarget = typeof rawRefTarget === 'string' ? rawRefTarget.trim() : '';
        if (!/^@(?:f\d+)?e\d+$/i.test(trimmedRefTarget)) continue;
        try {
          const check = browserDraft.validateActionRef(draft, trimmedRefTarget, {
            currentUrl: pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '',
          });
          if (
            check === false
            || (isRecord(check) && (check.ok === false || check.stale === true || check.valid === false))
          ) {
            const msg = String(
              (isRecord(check) && (check.message || check.error))
              || `引用 ${trimmedRefTarget} 已失效，请先重新运行 ["snapshot"]`,
            );
            const staleRoute = observedTestIds.routeKey(pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '');
            const staleQuirks = safeQueryErrorQuirks(projectId || draft.project_id || '', { route: staleRoute, errorCode: 'stale_ref', target: trimmedRefTarget, limit: 2 });
            return new JSONResponse({
              ok: false,
              code: 'stale_ref',
              error: msg,
              detail: msg,
              ...(staleQuirks.length ? { known_quirks: staleQuirks } : {}),
            }, { status_code: 400 });
          }
        } catch (refError) {
          const msg = String(refError?.message || refError);
          const staleRoute = observedTestIds.routeKey(pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '');
          const staleCode = refError?.code || 'stale_ref';
          const staleQuirks = safeQueryErrorQuirks(projectId || draft.project_id || '', { route: staleRoute, errorCode: staleCode, target: trimmedRefTarget, limit: 2 });
          return new JSONResponse(
            {
              ok: false,
              code: staleCode,
              error: msg,
              detail: msg,
              ...(isRecord(refError?.details) ? { details: refError.details } : {}),
              ...(staleQuirks.length ? { known_quirks: staleQuirks } : {}),
            },
            { status_code: 400 },
          );
        }
      }
    }

    // A case whose first step happens inside an open dialog cannot be replayed: replay enters by URL and the dialog is not there.
    const startsInLayer = isDshHost && existingPid !== null && draft.steps.length === 0 && PAGE_CHANGE_OPS.has(args[0])
      ? await readOpenLayer(browserSession) : null;
    // A plain snapshot, --full, or partial --grep/--offset/--limit miss fetches the full page snapshot (-c) first.
    const forceFullFetch = Boolean(
      snapQuery
      && !snapQuery.hasSelector
      && (snapQuery.full || snapQuery.isPartialSlice || (isDshHost && args.slice(1).every((flag) => flag === '-c' || flag === '--full'))),
    );
    const fullView = Boolean(
      snapQuery && !snapQuery.hasSelector && !snapQuery.isPartialSlice && !snapQuery.interactive && !snapQuery.hasDepth && !snapQuery.delta,
    );
    const callArgs = forceFullFetch ? ['snapshot', '-c'] : args;
    let pageMessages = [];
    let leaveNotices = [];
    if (args[0] === 'captcha') {
      const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
      return await rawBrowserCaptcha(browserSession, args, timeout, { draft, preStartUrl, ...draftMeta });
    }

    let prepared = null;
    if (RAW_INTERACTIVE_OPS.has(args[0])) {
      try {
        prepared = await prepareInteractiveAction(browserSession, args, draft, draftMeta).catch(async (error) => {
          if (!(await clearedBlockingDialog(browserSession, error, leaveNotices))) throw error;
          return prepareInteractiveAction(browserSession, args, draft, draftMeta);
        });
      } catch (error) {
        if (error instanceof RecordError) {
          return new JSONResponse(
            { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
            { status_code: 400 },
          );
        }
        if (error instanceof agent.AgentError) return browserErrorResponse(error);
        throw error;
      }
    }

    // A navigation command hangs on the "leave site?" question of a page with unsaved edits: leave that page first, answering it.
    if (existingPid !== null && launch === null && ['open', 'navigate', 'goto'].includes(args[0])) {
      leaveNotices = await leaveGuardedPage(browserSession);
    }

    const clickCandidateLabel = args[0] === 'click'
      ? String(prepared?.found?.name || String(args[1] || '').replace(/^text=/i, '')).trim()
      : '';
    const preClickLayer = isDshHost && existingPid !== null && args[0] === 'click' && MODAL_DISMISS_TEXT_RE.test(clickCandidateLabel)
      ? await readOpenLayer(browserSession).catch(() => null)
      : null;

    const hadInitialLaunch = launch !== null || restoreUrl !== null;
    let result;
    let kbApplied = null;
    try {
      if (restoreUrl && launch) {
        await agent.callAsync(browserSession, ['open', restoreUrl], { launch, check: false, timeout: Math.min(timeout, 30) });
        launch = null;
      }
      await validateRawScreenshotTarget(browserSession, args, { launch, timeout });
      try {
        if (args[0] === 'snapshot' && !launch) pageMessages = await drainPageFeed(browserSession);
        if (NOTICE_RESET_OPS.has(args[0])) recentNotices.delete(browserSession);
        const native = () => agent.callAsync(browserSession, prepared ? prepared.execArgs : callArgs, { launch, stdinText, timeout });
        const framed = prepared?.frameAct
          ? () => actInFrame(browserSession, prepared, args[0])
          : () => pointInFrame(browserSession, prepared.framePoint, args[0]);
        const run = prepared?.frameAct || prepared?.framePoint ? framed : native;
        result = await run().catch(async (error) => {
          if (args[0] === 'dialog' || !(await clearedBlockingDialog(browserSession, error, leaveNotices))) throw error;
          return run();
        });
        if (restarting) await agent.callAsync(browserSession, ['reload'], { check: false, timeout: Math.min(timeout, 30) }).catch(() => { /* the reopened page is still usable */ });
      } catch (innerErr) {
        if (!(innerErr instanceof agent.AgentError)) throw innerErr;
        // The fallbacks below look the target up in the top document, where a nested-frame path could hit a namesake.
        if (prepared?.frameAct) throw innerErr;
        const message = String(innerErr.message);
        if (['reload', 'back', 'forward'].includes(args[0])) {
          // The same question can hang these; once answered the page has moved on.
          const settled = await settleNativeDialogs(browserSession);
          if (settled.notices.length) innerErr.autoskillHint = `；${settled.notices.join('；')}，用 ["snapshot"] 看现在的页面。`;
          throw innerErr;
        }
        const toggled = ['click', 'check', 'uncheck'].includes(args[0]) && prepared?.found
          ? await fallbackDomToggleClick(browserSession, prepared, args[0]) : null;
        const scope = args[0] === 'snapshot' ? args.indexOf('-s') : -1;
        if (toggled) {
          result = { clicked: true, fallback: toggled.via };
        } else if (
          prepared?.found?.locators?.length
          && ['click', 'dblclick', 'hover'].includes(args[0])
          && (message.includes('covered by') || message.includes('intercepts pointer events'))
        ) {
          const probe = await probeCoveredTarget(browserSession, prepared.found.locators);
          const layerCss = locatorCss(probe?.layer?.selector ? [probe.layer.selector] : null);
          const maskButtons = Array.isArray(probe?.mask?.buttons) ? probe.mask.buttons.filter((name) => typeof name === 'string' && name) : [];
          const curUrl = draft.last_url || draft.start_url || '';
          const [curOrigin] = originOfParts(curUrl);
          const curRoute = curUrl ? observedTestIds.routeKey(curUrl) : '';
          const overlaySelector = locatorCss([probe?.mask?.selector, probe?.layer?.selector].filter(Boolean));
          const modalTitle = String(probe?.mask?.title || probe?.layer?.title || '').trim();
          const modalPhase = browserDraft.looksLikeLoginDraft(draft) || /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(curRoute)
            ? 'pre_login'
            : 'page';
          const effectivePid = projectId || draft.project_id || '';
          if (effectivePid && (probe?.mask || probe?.layer)) {
            safeDistillModalDismissal(effectivePid, {
              origin: curOrigin,
              route: curRoute,
              overlaySelector,
              title: modalTitle,
              dismissText: maskButtons[0] || '',
              dismissSelector: '',
              phase: modalPhase,
            });
          }
          let autoDismissed = false;
          if (effectivePid) {
            const rtRules = safeLookupRuntimeRules(effectivePid, { url: curUrl, route: curRoute, overlaySelector });
            const modalRules = extractRulesByKind(rtRules, 'modal_dismiss');
            const matchedRule = modalRules.find((rule) => {
              const rSel = String(rule.overlay_selector || rule.overlaySelector || '').trim();
              const rText = String(rule.dismiss_text || rule.dismissText || '').trim();
              if (rSel && overlaySelector && (overlaySelector.includes(rSel) || rSel.includes(overlaySelector))) return true;
              if (rText && maskButtons.some((btn) => btn.includes(rText) || rText.includes(btn))) return true;
              return Boolean((rule.dismiss_selector || rule.dismissSelector || rText) && (!rSel || !overlaySelector));
            }) || null;
            if (matchedRule) {
              const dismissSel = String(matchedRule.dismiss_selector || matchedRule.dismissSelector || '').trim();
              const dismissText = String(matchedRule.dismiss_text || matchedRule.dismissText || '').trim();
              const dismissArg = dismissSel ? toAgentSelector(dismissSel) : (dismissText ? `text=${dismissText}` : '');
              if (dismissArg) {
                const dismissOut = await agent.callAsync(browserSession, ['click', dismissArg], { check: false, timeout: 5 }).catch(() => null);
                if (dismissOut !== null) {
                  await pause(250);
                  try {
                    const retryRun = () => agent.callAsync(browserSession, prepared ? prepared.execArgs : callArgs, { timeout });
                    result = await retryRun();
                    autoDismissed = true;
                    kbApplied = {
                      kind: 'modal_dismiss',
                      ...(matchedRule.key ? { key: matchedRule.key } : {}),
                      ...(dismissText ? { dismiss_text: dismissText } : {}),
                      ...(overlaySelector ? { overlay_selector: overlaySelector } : {}),
                    };
                    safeDistillModalDismissal(effectivePid, {
                      origin: curOrigin,
                      route: curRoute,
                      overlaySelector,
                      title: modalTitle,
                      dismissText: dismissText || maskButtons[0] || '',
                      dismissSelector: dismissSel,
                      phase: modalPhase,
                    });
                  } catch { /* fall through to occluded error with diagnostics */ }
                }
              }
            }
          }
          if (!autoDismissed) {
            const maskHint = probe?.mask
              ? `；这一下没有点：目标被整页遮罩挡住${probe.mask.title ? `，页面上开着弹窗「${probe.mask.title}」` : '（页面上有弹窗或加载层）'}。先把弹窗或遮罩关闭${maskButtons.length ? `（它上面的按钮：${maskButtons.join('、')}，如 ["click","text=${maskButtons[0]}"]）` : '（["snapshot"] 找它上面的关闭按钮，通常在快照末尾）'}，再操作背后的目标元素；保持原会话，不要关闭重开浏览器。`
              : '；目标元素被遮罩或弹窗挡住（禁止猜测改点其他元素）：请先 ["snapshot"] 查看并关闭遮罩/弹窗后再操作目标元素。';
            innerErr.autoskillCode = 'target_occluded';
            innerErr.autoskillDiagnostics = {
              ...(probe?.mask ? { mask: probe.mask } : (probe?.layer ? { mask: probe.layer } : {})),
              ...(draft.active_frames?.at(-1)?.frame_url ? { active_frame_url: draft.active_frames.at(-1).frame_url } : {}),
            };
            innerErr.autoskillHint = probe?.layer
              ? `；目标在弹窗「${probe.layer.title}」后面，已被遮挡未执行点击。要操作弹窗里的控件：用快照里弹窗部分的 @eN${layerCss ? `，或 ["click","css=${layerCss} <你的选择器>"]` : ''}；要操作背后的页面请先关闭弹窗。`
              : maskHint;
            throw innerErr;
          }
        } else if (scope !== -1 && message.includes('did not match any element')) {
          const top = await readOpenLayer(browserSession);
          const layerCss = locatorCss(top?.selector ? [top.selector] : null);
          if (layerCss && /^(dialog|\[role=["']?dialog["']?\])$/i.test(args[scope + 1] ?? '')) {
            result = await agent.callAsync(browserSession, args.with(scope + 1, layerCss), { timeout });
          } else {
            if (layerCss) innerErr.autoskillHint = `；当前打开的弹窗容器是 ${layerCss}，用 ["snapshot","-s","${layerCss}"] 只看弹窗。`;
            throw innerErr;
          }
        } else {
          throw innerErr;
        }
      }
    } catch (error) {
      if (error instanceof agent.AgentError) {
        if (args[0] === 'close') {
          clearBrowserMode(browserSession);
          recentFrameContext.delete(browserSession);
          browserDraft.recordRawStep(browserSession, ['close'], draftMeta);
        } else {
          const blocker = browserDraft.classifyEnvironmentBlocker(error, { op: args[0], projectId });
          if (blocker) {
            browserDraft.recordBlocker(browserSession, blocker, draftMeta);
            if (projectId) knowledgeSync.syncBlockerKnowledge(projectId, blocker);
          }
          // A browser that keeps timing out will not recover by retrying: open the gate so the model can deliver and stop.
          else if (/浏览器命令超时/.test(String(error.message)) && browserDraft.noteEnvFailure(browserSession) >= MAX_BROWSER_ENV_FAILURES) {
            browserDraft.recordBlocker(browserSession, {
              category: 'browser_unresponsive',
              reason: `浏览器连续 ${MAX_BROWSER_ENV_FAILURES} 次命令超时（最后一次：${args[0]}）`,
            }, draftMeta);
          }
        }
        const errRoute = observedTestIds.routeKey(draft.last_url || draft.start_url || '');
        const activeFrameUrl = String(draft.active_frames?.at(-1)?.frame_url || recentFrameContext.get(browserSession)?.frameUrlPattern || '').trim();
        const errDiag = isRecord(error.autoskillDiagnostics)
          ? error.autoskillDiagnostics
          : (activeFrameUrl ? { active_frame_url: activeFrameUrl } : null);
        return browserErrorResponse(error, {
          projectId: projectId || draft.project_id || '',
          route: errRoute,
          target: String(args[1] || ''),
          diagnostics: errDiag,
        });
      }
      throw error;
    }

    let viewport1080 = Boolean(mode?.viewport_1080);
    if (!effectiveHeaded
      && ['open', 'navigate', 'goto'].includes(args[0])
      && (hadInitialLaunch || !viewport1080)
      && !args.some((a) => ['--viewport', '--viewport-size'].includes(a.split('=', 1)[0]))) {
      try {
        await agent.callAsync(browserSession, ['set', 'viewport', '1920', '1080'], { check: false, timeout: 15 });
        viewport1080 = true;
      } catch (error) {
        if (!(error instanceof agent.AgentError)) throw error;
      }
    }

    if (args[0] === 'close') {
      cancelBrowserIdleTimer(browserSession);
      clearBrowserMode(browserSession);
    } else {
      touchBrowserIdleTimer(browserSession);
      const newPid = agent.controllerPid(browserSession);
      if (hadInitialLaunch || newPid !== existingPid || viewport1080 !== Boolean(mode?.viewport_1080)) {
        writeBrowserMode(browserSession, newPid, effectiveHeaded, effectiveInsecure, viewport1080);
      }
    }

    if (args[0] === 'snapshot' && isRecord(result)) {
      if (isDshHost) await appendNestedFrames(browserSession, result);
      let snapUrl = typeof result.url === 'string' && /^https?:\/\//i.test(result.url) ? result.url : '';
      if (!snapUrl && typeof result.origin === 'string' && /^https?:\/\//i.test(result.origin)) {
        snapUrl = result.origin;
      }
      if (!snapUrl) {
        snapUrl = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 2 })
          .then((r) => (typeof r?.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : ''))
          .catch(() => '');
      }
      const viewUrl = typeof result.origin === 'string' && result.origin ? result.origin : snapUrl;
      const noticed = leaveNotices.length + pageMessages.length ? { messages: [...leaveNotices, ...pageMessages] } : {};

      if (snapQuery?.isPartialSlice && typeof result.snapshot === 'string') {
        const known = pageViews.get(viewKey);
        const mergedRefs = browserDraft.updateRefs(browserSession, result, ['snapshot', '-c'], {
          silent: true,
          url: viewUrl,
          ...draftMeta,
        });
        await collectRawObserved(browserSession, projectId, { ...result, refs: mergedRefs }, draftMeta);
        if (snapUrl) {
          browserDraft.updateSnapshot(browserSession, { url: snapUrl, ...draftMeta });
        }
        pageViews.set(viewKey, {
          url: viewUrl,
          lines: result.snapshot.split('\n'),
          text: result.snapshot,
          seen: known?.seen ?? null,
        });
        const sliced = sliceSnapshotInMemory(result.snapshot, snapQuery);
        const slicePayload = {
          ...(result.origin ? { origin: result.origin } : (viewUrl ? { origin: viewUrl } : {})),
          ...sliced,
          partial: true,
          full: false,
        };
        browserDraft.updateRefs(browserSession, slicePayload, args, {
          silent: false,
          url: viewUrl,
          ...draftMeta,
        });
        return { ok: true, data: { ...noticed, ...slicePayload }, ...pageViewBudget() };
      }

      const mergedRefs = browserDraft.updateRefs(
        browserSession,
        result,
        snapQuery?.full ? ['snapshot', '--full'] : callArgs,
        { url: viewUrl, ...draftMeta },
      );
      await collectRawObserved(browserSession, projectId, { ...result, refs: mergedRefs }, draftMeta);
      if (snapUrl) {
        browserDraft.updateSnapshot(browserSession, { url: snapUrl, ...draftMeta });
      }
      if (Object.hasOwn(result, 'refs')) {
        const { refs: _omitted, ...clean } = result;
        result = clean;
      }
      if (fullView && typeof result.snapshot === 'string') {
        const known = pageViews.get(viewKey);
        pageViews.set(viewKey, {
          url: viewUrl,
          lines: result.snapshot.split('\n'),
          text: result.snapshot,
          seen: result.snapshot,
        });
        if (isDshHost && !snapQuery?.full && !args.includes('--full') && known?.seen === result.snapshot && known.url === viewUrl) {
          return { ok: true, data: { origin: result.origin, unchanged: true, note: '页面与上次快照相同；要重看全文用 ["snapshot","--full"]', ...noticed } };
        }
      }
      return {
        ok: true,
        data: { ...noticed, ...result, ...(snapQuery?.full ? { full: true } : {}) },
        ...pageViewBudget(),
      };
    }

    const landedUrl = ['open', 'navigate', 'goto'].includes(args[0]) && isRecord(result) && typeof result.url === 'string'
      ? result.url
      : '';
    if (landedUrl.startsWith('chrome-error:')) {
      const blocker = browserDraft.classifyEnvironmentBlocker(landedUrl, { op: args[0], projectId, pageUrl: landedUrl });
      if (blocker) browserDraft.recordBlocker(browserSession, blocker, draftMeta);
    } else {
      browserDraft.recordRawStep(browserSession, prepared ? prepared.draftArgs : args, {
        locators: prepared?.found?.locators ?? null,
        destinationLocators: prepared?.foundDest?.locators ?? null,
        found: prepared?.found ?? null,
        context: prepared?.found?.context ?? null,
        startUrl: prepared?.preStartUrl ?? '',
        recordedValue: prepared?.recordedValue ?? null,
        focusHint: prepared?.focusHint ?? null,
        tokenValues: prepared?.tokenValues ?? null,
        secretsList: prepared?.secretsList ?? null,
        ...draftMeta,
        ...openBinding,
      });
      let postUrl = isRecord(result) && typeof result.url === 'string' && /^https?:\/\//i.test(result.url) ? result.url : '';
      // On the DSH path the page view read below supplies the URL: `get url` waits 30 s when the action raised a native dialog.
      if (!postUrl && !isDshHost && ['click', 'dblclick', 'press'].includes(args[0])) {
        postUrl = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 2 })
          .then((r) => (typeof r?.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : ''))
          .catch(() => '');
      }
      if (postUrl) {
        browserDraft.updateSnapshot(browserSession, { url: postUrl, ...draftMeta });
      }
    }
    if (PAGE_VIEW_INVALIDATING_OPS.has(args[0]) || (!isDshHost && PAGE_CHANGE_OPS.has(args[0]))) {
      pageViews.delete(viewKey);
    }

    if (kbApplied && isRecord(result)) result = { ...result, kb_applied: kbApplied };
    if (args[0] === 'frame') {
      const frameArg = String(args[1] || '').trim();
      if (!frameArg || /^(?:main|top|exit|parent)$/i.test(frameArg)) {
        recentFrameContext.delete(browserSession);
      } else {
        const curDraft = browserDraft.readDraft(browserSession);
        const { prefixActions, menuPath } = extractRecentNavFromDraft(curDraft);
        recentFrameContext.set(browserSession, {
          route: observedTestIds.routeKey(curDraft.last_url || curDraft.start_url || ''),
          frameSelector: frameArg,
          frameUrlPattern: String((isRecord(result) && (result.url || result.frame_url)) || ''),
          entryUrl: curDraft.start_url || curDraft.last_url || '',
          menuPath,
          prefixActions,
        });
      }
    }
    if (isDshHost && args[0] === 'click' && preClickLayer) {
      const postDraft = browserDraft.readDraft(browserSession);
      const pid = projectId || postDraft.project_id || '';
      const curUrl = postDraft.last_url || postDraft.start_url || '';
      const [curOrigin] = originOfParts(curUrl);
      const curRoute = curUrl ? observedTestIds.routeKey(curUrl) : '';
      const phase = browserDraft.looksLikeLoginDraft(postDraft) || /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(curRoute)
        ? 'pre_login'
        : 'page';
      safeDistillModalDismissal(pid, {
        origin: curOrigin,
        route: curRoute,
        overlaySelector: locatorCss(preClickLayer.selector ? [preClickLayer.selector] : null),
        title: String(preClickLayer.title || ''),
        dismissText: clickCandidateLabel,
        dismissSelector: locatorCss(prepared?.found?.locators),
        phase,
      });
    }
    if (RAW_INTERACTIVE_OPS.has(args[0]) && args[0] !== 'dialog') {
      const postDraft = browserDraft.readDraft(browserSession);
      const pid = projectId || postDraft.project_id || '';
      const frameSeg = prepared?.found?.context?.findLast?.((seg) => seg?.kind === 'frame') || postDraft.active_frames?.at(-1) || null;
      const recentFrame = recentFrameContext.get(browserSession) || null;
      if (pid && (frameSeg || recentFrame)) {
        const curRoute = observedTestIds.routeKey(postDraft.last_url || postDraft.start_url || '');
        const frameSelector = String(frameSeg?.locators?.[0]?.value || recentFrame?.frameSelector || '').trim();
        const frameUrlPattern = String(frameSeg?.frame_url || recentFrame?.frameUrlPattern || '').trim();
        const { prefixActions, menuPath } = extractRecentNavFromDraft(postDraft);
        const anchor = String(prepared?.found?.name || '').trim();
        safeDistillFrameMap(pid, {
          route: curRoute,
          menuPath: menuPath.length ? menuPath : (recentFrame?.menuPath || []),
          frameSelector,
          frameUrlPattern,
          verifiedAnchors: anchor ? [anchor.slice(0, 60)] : [],
        });
        const navActions = prefixActions.length ? prefixActions : (recentFrame?.prefixActions || []);
        if (navActions.length) {
          safeDistillNavPrefix(pid, {
            route: curRoute,
            module: '',
            prefixActions: navActions,
            frameSelector,
            entryUrl: recentFrame?.entryUrl || postDraft.start_url || '',
          });
        }
      }
    }
    if (restarting && isRecord(result)) result = { ...result, restarted: true };
    if (isDshHost && (PAGE_CHANGE_OPS.has(args[0]) || args[0] === 'dialog') && isRecord(result)) {
      const filled = prepared?.execArgs?.[2];
      const { dialogOpened, ...shown } = result;
      result = {
        ...shown,
        ...(typeof filled === 'string' && filled !== args[2] && /\{\{\w+\}\}/.test(args[2] ?? '') ? { value: filled } : {}),
        ...await observePageChange(browserSession, args[0], draftMeta, dialogOpened === true, { skipObserveChange }),
        ...(startsInLayer ? { note: `本条从弹窗「${startsInLayer.title}」已打开的状态开始；回放会从页面网址重新进入、没有这个弹窗。先 ["restart"] 再从头做本条。` } : {}),
      };
      const seenUrl = pageViews.get(viewKey)?.url ?? '';
      if (/^https?:\/\//i.test(seenUrl)) browserDraft.updateSnapshot(browserSession, { url: seenUrl, ...draftMeta });
    }
    if (leaveNotices.length && isRecord(result)) result = { ...result, messages: [...leaveNotices, ...(result.messages ?? [])] };
    // Opening a project that already has saved cases is a task being continued: name them so they are not tested again.
    if (isDshHost && !restarting && ['open', 'navigate', 'goto'].includes(args[0]) && isRecord(result)) {
      const resumed = projectId || browserDraft.readDraft(browserSession).project_id || '';
      const openedUrl = browserConfig.fromBrowserLoopbackUrl(String(result.url || args[1] || '').trim());
      const openedRoute = openedUrl ? observedTestIds.routeKey(openedUrl) : '';
      const titles = resumed ? [...new Set(savedCases(resumed).map((item) => String(item.title).slice(0, 30)))] : [];
      if (titles.length) {
        result = { ...result, saved_cases: titles.slice(0, 15), ...(titles.length > 15 ? { saved_total: titles.length } : {}), note: '历史资产仅供复用，本轮按清单执行，复测优先处理未通过项' };
      }
      const kbSummary = resumed ? knowledgeSync.summarizeProjectKnowledge(resumed) : null;
      if (kbSummary) {
        result = { ...result, knowledge: kbSummary };
      }
      const siteKnowledge = safeSiteKnowledgeDigest(resumed, { url: openedUrl, route: openedRoute, maxChars: 800 });
      if (siteKnowledge) {
        result = { ...result, site_knowledge: siteKnowledge };
      }
      const savedPaths = resumed ? listProjectNavigationPaths(resumed) : [];
      if (savedPaths.length) {
        result = { ...result, saved_paths: savedPaths.slice(0, 20) };
        if (openedRoute && !browserDraft.readDraft(browserSession)?.path) {
          const restored = findHistoricalNavigationPath(resumed, openedRoute, { viaFrame: false });
          if (restored) browserDraft.setPath(browserSession, restored);
        }
      }
      const savedPrefixes = buildSavedPrefixes(resumed, savedPaths, { url: openedUrl, route: openedRoute });
      if (savedPrefixes.length) {
        result = { ...result, saved_prefixes: savedPrefixes };
      }
    }
    if (isDshHost && args[0] === 'eval' && isRecord(result)) {
      const evalSrc = `${args[1] || ''} ${stdinText || ''}`;
      if (/\.\s*click\s*\(|dispatchEvent\s*\(/.test(evalSrc)) {
        result = {
          ...result,
          hint: '提示：eval 注入的 DOM .click() 无法可靠触发 Vue/React 菜单路由，也不会被录进用例！遇到无 @eN 编号的菜单/标签/文字（如 StaticText "项目开发"），请直接调用 ["click", "text=项目开发"]（或 ["discover"] 返回的 click_target）一步完成真鼠标点击并录制。',
        };
      }
    }
    if (args[0] === 'screenshot' && isRecord(result)) {
      result = {
        ...result,
        usage: '截图仅作报告证据；纯文本无视觉模型禁止调用任何图片读取工具。看页面用 ["snapshot"]，验证码用 ["captcha", "auto", "<输入框@ref>"]。',
      };
    }
    const updatedDraft = browserDraft.readDraft(browserSession);
    const gateInfo = browserDraft.gateOfDraft(updatedDraft);
    if (gateInfo.gate === 'BLOCKED') {
      return { ok: true, data: result, gate: 'BLOCKED', can_stop: true };
    }
    return updatedDraft.write_ops > 0
      ? { ok: true, data: result, draft_steps: updatedDraft.steps.length, gate: gateInfo.gate, can_stop: gateInfo.can_stop, ...pageViewBudget() }
      : { ok: true, data: result, ...pageViewBudget() };
  });
}

function registerHttpHandlers(app, port) {
  app.addMiddleware(makeRequestGuardMiddleware(app, port));
  app.addExceptionHandler(Error, (request, error) => {
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    const code = error.code || 'validation_error';
    let status = 400;
    const reqPath = request.url.path;
    const structuredRoute = reqPath.startsWith('/api/failure-context/') || reqPath.endsWith('/diagnostic-context') || reqPath.endsWith('/coverage/gaps');
    if (code === 'idempotency_conflict' || (structuredRoute && ['revision_conflict', 'source_revision_conflict', 'cursor_expired'].includes(code))) {
      status = 409;
    } else if (structuredRoute && ['not_found', 'knowledge_not_found'].includes(code)) {
      status = 404;
    }
    request.state.error_code = code;
    request.state.error_msg = String(error.message || error).slice(0, 200);
    const payload = {
      ...(reqPath === '/api/browser/raw' ? { ok: false } : {}),
      detail: String(error.message || error),
      error: String(error.message || error),
      code,
      details: error.details || {},
    };
    if (error instanceof executionInputs.MissingVariablesError) {
      payload.missing_variables = error.missing_variables;
      payload.by_case = error.by_case;
    }
    return new JSONResponse(payload, { status_code: status });
  });
}

let _statusProbeCache = { key: '', expiresAt: 0, browser: null, recorder: false, bundled: false };

function registerOverviewRoutes(app) {
  app.get('/api/status', () => {
    const now = Date.now();
    const cacheKey = `${paths.workspace()}\0${process.env.AUTOSKILL_CHROMIUM || ''}\0${process.env.AUTOSKILL_BROWSER || ''}`;
    if (_statusProbeCache.key !== cacheKey || now >= _statusProbeCache.expiresAt) {
      const probedBrowser = browserConfig.browserInfo();
      _statusProbeCache = {
        key: cacheKey,
        expiresAt: now + 5000,
        browser: probedBrowser,
        recorder: Boolean(browserConfig.chrome()),
        bundled: existsSync(paths.VENDOR),
      };
    }
    const { browser, recorder, bundled } = _statusProbeCache;
    return {
      name: 'autoSkill',
      version: __version__,
      ui_revision: app.state.ui_revision,
      projects: projects.countProjects(),
      runtime: {
        bundled,
        chrome: Boolean(browser.using),
        recorder,
      },
      browser,
      skill_path: String(paths.SKILL),
      workspace: String(paths.workspace()),
      case_skill: String(paths.caseSkill()),
      bridge: bridge.enabled(),
      instance: process.env.AUTOSKILL_INSTANCE_ID ?? null,
      role: app.state.role,
    };
  });

  app.get('/api/state-revision', (request) => {
    const [revision, sequence] = taskState.revisionSnapshot();
    const headers = { ETag: `"${revision}"`, 'X-AutoSkill-State-Sequence': String(sequence) };
    if (etagMatches(request.headers.get('if-none-match', ''), headers.ETag)) {
      return new Response(Buffer.alloc(0), { status_code: 304, headers });
    }
    return new JSONResponse({ revision }, { headers });
  });

  app.post('/api/bridge', { body: { required: true } }, async ({ request, body }) => {
    if (!bridge.enabled()) throw new HttpException(403, '后台服务关闭了代为执行功能');
    if (request.headers.get('x-autoskill-bridge') !== '1' || request.headers.get('origin')) {
      throw new HttpException(403, '只接受 autoskill 命令行的请求');
    }
    const argv = body.argv;
    if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string')) {
      throw new Error('argv 无效');
    }
    return await bridge.execute(
      argv,
      typeof body.stdin === 'string' ? body.stdin : null,
      typeof body.msys_root === 'string' ? body.msys_root : null,
      body.headed ?? null,
      body.session_id ?? null,
      body.case_skill ?? null,
      body.caller_cwd ?? null,
      body.attachments ?? null,
      body.host ?? 'generic',
      body.host_session_id ?? '',
    );
  });

  app.post('/api/browser/raw', { body: { required: true } }, async ({ request, body }) => {
    const out = await executeBrowserRaw(body, request);
    if (request.headers.get('x-autoskill-host') !== 'dsh' || out instanceof Response) return out;
    const hostSess = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bSess = String(body?.session || '').trim();
    const step = await computeDshStepStatus(hostSess, '', bSess, agentId);
    if (!step) return out;
    const encoded = Buffer.from(JSON.stringify(step), 'utf8').toString('base64url');
    return new JSONResponse(out, { headers: { 'X-Autoskill-Step-Status': encoded } });
  });

  app.get('/api/summary', { query: { tz: { type: 'int', default: 480 } } }, ({ request, tz }) => (
    metrics.summary(scopeOf(request), tz)
  ));

  app.get('/api/dashboard', {
    query: { tz: { type: 'int', default: 480 }, current: { type: 'bool', default: false } },
  }, ({ request, tz, current }) => {
    const [limit] = page(request, 6);
    return dataStore.selectedWorkspace((identity) => {
      const dash = metrics.dashboard(scopeOf(request), tz, { currentOnly: current, limit });
      dash.recent.workspace_identity = identity;
      return dash;
    });
  });

  app.get('/api/results', {
    query: { status: { type: 'str', default: null }, current: { type: 'bool', default: false } },
  }, ({ request, status, current }) => {
    const [limit, offset] = page(request);
    return metrics.results(scopeOf(request), { status, currentOnly: current, limit, offset });
  });

  app.get('/api/runs', {
    query: {
      trigger: { type: 'str', default: null },
      status: { type: 'str', default: null },
      exclude_load: { type: 'bool', default: false },
    },
  }, ({ request, trigger, status, exclude_load: excludeLoad }) => {
    const [limit, offset] = page(request);
    return dataStore.selectedWorkspace((identity) => ({
      ...metrics.runs(scopeOf(request), { trigger, status, limit, offset, excludeLoad }),
      workspace_identity: identity,
    }));
  });

  app.get('/api/cases', {
    query: {
      kind: { type: 'str', default: null },
      added: { type: 'bool', default: false },
      include_candidates: { type: 'bool', default: false },
    },
  }, ({ request, kind, added, include_candidates: includeCandidates }) => (
    dataStore.selectedWorkspace((identity) => {
      const sc = scopeOf(request);
      const base = metrics.cases(sc, kind, added);
      const out = { ...base, workspace_identity: identity };
      if (includeCandidates) {
        const candIds = sc.projects.length ? sc.projects : null;
        out.candidates = metricsCache.reading((cache) => (
          cache
            ? cache.read(['cases.unpublished', candIds, kind], () => candidatePublication.listUnpublished({
                projectIds: candIds,
                kind,
              }), { public: true })
            : candidatePublication.listUnpublished({ projectIds: candIds, kind })
        ));
      }
      return out;
    })
  ));
}

function registerProjectRoutes(app, state) {
  app.get('/api/projects', () => projects.listProjects());

  app.post('/api/projects', { body: { required: true } }, ({ body }) => (
    projects.createProject(body.name || '', body.url || '', body.category || '')
  ));

  app.post('/api/demo', async () => {
    state.demo_site = state.demo_site || (await demoSite());
    return demo.install();
  });

  app.get('/api/projects/{project_id}', ({ request }) => {
    const projectId = request.path_params.project_id;
    const info = projects.getProject(projectId, { includePassword: true, includeShared: true });
    info.session = sessionSummaryForProject(projectId, info);
    info.credentials = projects.credentials(projectId);
    return info;
  });

  app.patch('/api/projects/{project_id}', { body: { required: true } }, ({ request, body }) => {
    const fields = {};
    for (const key of [
      'name', 'category', 'base_url', 'environments', 'active_environment_id', 'active_account_id',
      'allowed_origins', 'approvals', 'timeout_seconds', 'page_load_seconds', 'ignore_https_errors',
    ]) {
      if (Object.hasOwn(body, key)) fields[key] = body[key];
    }
    return projects.updateProject(request.path_params.project_id, fields);
  });

  app.delete('/api/projects/{project_id}/session', {
    query: { environment_id: { type: 'str', default: null }, account_id: { type: 'str', default: null } },
  }, ({ request, environment_id: environmentId, account_id: accountId }) => {
    const projectId = request.path_params.project_id;
    projects.path(projectId);
    const info = projects.getProject(projectId);
    const targetEnv = environmentId !== null
      ? (info.environments || []).find((item) => item.id === environmentId) || {}
      : (info.environment || {});
    const targetAcc = accountId !== null
      ? (accountId ? platformAccounts.getAccount(accountId, { includePassword: false }) || {} : {})
      : (info.account || {});
    const envId = environmentId !== null ? environmentId : String(targetEnv.id || '');
    const accId = accountId !== null ? accountId : String(targetAcc.id || '');
    const platformId = String(targetAcc.platform_id || targetEnv.platform_id || '');
    let cleared = sessions.clear(projectId, { platform_id: platformId, environment_id: envId, account_id: accId });
    if (!cleared && environmentId === null && accountId === null && (platformId || accId || envId)) {
      cleared = sessions.clear(projectId);
    }
    return { cleared };
  });

  app.get('/api/projects/{project_id}/cases/{case_id}', ({ request }) => {
    const { project_id: projectId, case_id: caseId } = request.path_params;
    return metricsCache.reading((cache) => {
      if (!cache) return caseView(projectId, projects.getCase(projectId, caseId));
      const revRow = database.one('SELECT revision FROM state_revision WHERE id=1');
      const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
      return cache.read(
        ['case.view', version, projectId, caseId],
        () => caseView(projectId, projects.getCase(projectId, caseId)),
        { public: true },
      );
    });
  });

  app.post('/api/candidates/delete', { body: { required: true } }, ({ body }) => {
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items?.length || !items.every((item) => isRecord(item) && typeof item.candidate_id === 'string' && typeof item.case_id === 'string')) {
      throw new HttpException(400, 'items 需要 [{candidate_id, case_id}]');
    }
    return candidatePublication.discardCases(items);
  });

  app.get('/api/candidates/{candidate_id}/cases/{case_id}', ({ request }) => {
    const { candidate_id: candidateId, case_id: caseId } = request.path_params;
    let found;
    try {
      found = candidatePublication.getCandidateCase(candidateId, caseId);
    } catch (error) {
      throw new HttpException(404, error.message);
    }
    return {
      ...caseView(found.project_id, found.case_obj),
      is_candidate: true,
      candidate_id: found.candidate_id,
      candidate_status: found.candidate_status,
      unpublished_reason: found.unpublished_reason,
      last_run_id: found.last_run_id,
      last_run_at: found.last_run_at,
    };
  });

  app.post('/api/projects/{project_id}/cases/submit', { body: { required: true } }, async ({ request, body }) => {
    const projectId = request.path_params.project_id;
    const rawWait = body.wait_seconds ?? body.wait ?? null;
    const waitSeconds = body.wait !== false && rawWait !== null && Number(rawWait) > 0
      ? Number(rawWait)
      : (body.wait === true ? 180 : null);
    return await caseSubmission.submit(projectId, Object.hasOwn(body, 'case') ? body.case : body, {
      planCase: body.plan ?? null,
      updateCaseId: body.update ?? null,
      updateExpected: Boolean(body.update_expected),
      headed: body.headed ?? null,
      waitSeconds,
      allowInProcessFallback: true,
    });
  });
}

function registerDownloadRoutes(app) {
  app.get('/api/projects/{project_id}/postman', {
    query: { part: { type: 'str', default: 'collection' } },
  }, ({ request, part }) => {
    const projectId = request.path_params.project_id;
    const casesMap = Object.fromEntries(projects.cases(projectId).map((c) => [c.id, c]));
    const apiIds = Object.entries(casesMap).filter(([, c]) => c.kind === 'api').map(([cid]) => cid);
    if (!apiIds.length) throw new Error('项目里还没有接口用例');
    const ordered = runner.buildPlan(apiIds, casesMap).filter(([cid]) => casesMap[cid].kind === 'api').map(([cid]) => casesMap[cid]);
    const info = projects.getProject(projectId);
    const [collection, environment] = postman.exportPostman(info.name, ordered, info.base_url);
    const chosen = part === 'environment' ? environment : collection;
    const name = `${projectId}.postman_${part === 'environment' ? 'environment' : 'collection'}.json`;
    return new Response(JSON.stringify(chosen, null, 2), {
      media_type: 'application/json',
      headers: { 'Content-Disposition': `attachment; filename="${name}"` },
    });
  });

  app.get('/api/projects/{project_id}/cases/{case_id}/script', {
    query: { engine: { type: 'str', default: 'playwright' } },
  }, ({ request, engine }) => {
    const { project_id: projectId, case_id: caseId } = request.path_params;
    if (!codegen.EXPORT_ENGINES.includes(engine)) throw new Error('引擎只能是 playwright 或 selenium');
    const casesMap = Object.fromEntries(projects.cases(projectId).map((c) => [c.id, c]));
    if (casesMap[caseId]?.kind !== 'ui' || !ir.is_replayable(casesMap[caseId])) {
      throw new Error('这条用例没有可导出的页面步骤');
    }
    const chain = runner.buildPlan([caseId], casesMap).filter(([cid]) => casesMap[cid].kind === 'ui').map(([cid]) => casesMap[cid]);
    const source = codegen.script(chain, projects.config(projectId).base_url, engine);
    return new Response(source, {
      media_type: 'text/javascript; charset=utf-8',
      headers: { 'Content-Disposition': `attachment; filename="${caseId.toLowerCase()}_${engine}.mjs"` },
    });
  });

  app.get('/api/projects/{project_id}/report', {
    query: { part: { type: 'str', default: 'excel' } },
  }, ({ request, part }) => {
    const built = reporting.build(request.path_params.project_id);
    const file = built[part === 'markdown' ? 'markdown' : (part === 'bugs' ? 'bugs' : 'excel')];
    return new FileResponse(file, { filename: file.split(/[\\/]/).pop() });
  });

  app.post('/api/projects/{project_id}/report', async ({ request }) => {
    const rawBody = await request.body();
    const body = rawBody.length && rawBody.toString('utf8').trim() ? await request.json() : {};
    const projectId = request.path_params.project_id;
    const verification = body.verify !== false
      ? await caseSubmission.verifyPending(projectId, {
        headed: body.headed ?? null,
        waitSeconds: Number(body.wait_seconds ?? 300),
        allowInProcessFallback: true,
      })
      : null;
    const report = await taskReports.forProject(projectId, {
      requirement: body.requirement ?? null,
      deliveryDir: body.delivery_dir ?? null,
      verificationRunIds: verification?.run_ids ?? [],
    });
    return { ok: true, project_id: projectId, verification, report, delivery: report.delivery ?? null };
  });
}

function registerSettingsRoutes(app) {
  app.put('/api/secrets/{name}', { body: { required: true } }, ({ request, body }) => {
    const name = request.path_params.name;
    const value = body.value;
    if (typeof value !== 'string' || !value) throw new Error('请填写凭据内容');
    secrets.setSecret(name, value);
    return { saved: name };
  });

  const publicSettings = settings => {
    const { api_key, ...jevSettings } = settings.jev;
    return { ...settings, jev: { ...jevSettings, configured: Boolean(api_key) } };
  };
  app.get('/api/settings', () => ({ ...publicSettings(dataPreferences.read()), dsh_compaction_state: hostCompactionState, jev_state: { ...jev.status(), available: jev.available() } }));
  app.put('/api/settings', { body: { required: true } }, ({ body }) => ({ ...publicSettings(dataPreferences.update(body)), dsh_compaction_state: hostCompactionState, jev_state: { ...jev.status(), available: jev.available() } }));
}

// What has to be true before a directly tested case starts, in the tester's words. The delivered workbook shows this text.
function directPreconditions(projectId, payload, chain, pathStage = null) {
  if (payload.as_login) return '已有可用的测试账号';
  const parts = [];
  if (!payload.no_login) {
    const loginId = projects.auth(projectId)?.ui_case;
    const login = loginId ? projects.findCase(projectId, loginId) : null;
    const account = login ? caseDocument.loginAccount(login) : '';
    parts.push(login ? `已按登录用例 ${login.id} 登录系统${account ? `（账号 ${account}）` : ''}` : '已登录系统');
  }
  if (pathStage) {
    const pathCase = projects.findCase(projectId, pathStage.case_id);
    const page = String(pathCase?.title ?? '').replace(/^进入/, '').trim();
    parts.push(`已通过前置用例 ${pathStage.case_id} 进入${page || '被测页面'}`);
  }
  if (chain.length) parts.push(`已完成前置用例 ${chain.map((stage) => stage.case_id).join('、')}，沿用其创建的测试数据`);
  return parts.join('；') || '打开被测页面即可，无其他前置条件';
}

const replayRetries = new Map();

/** How the replay run at save time came out for one case. */
function submitVerdict(receipt, caseId, declaredBug) {
  if (receipt?.published_ids?.includes(caseId)) return { kind: 'pass' };
  const held = String(receipt?.unpublished?.[caseId] ?? '').trim();
  if (receipt?.timed_out || !receipt?.run_ids?.length) return { kind: 'pending', reason: held || '回放还没跑完' };
  const row = caseSubmission.replayRow(receipt.run_ids, caseId);
  if (!row || row.status === 'Pass') return { kind: declaredBug ? 'bug' : 'pending', reason: held };
  const reason = String(row.reason || held || row.status).trim();
  if (row.category === 'prerequisite_failed') return { kind: 'prereq', reason };
  if (row.status !== 'Fail') return { kind: 'pending', reason };
  return declaredBug ? { kind: 'bug', reason } : { kind: 'broken', reason, category: String(row.category || ''), actual: row.actual ?? '' };
}

/** What the model is told about a verdict, and what it should do next. */
function verdictNote(verdict, { redo = false } = {}) {
  const why = verdict.reason ? `（${String(verdict.reason).slice(0, 300)}）` : '';
  if (verdict.kind === 'pass') return { result: 'passed', message: '已回放通过并入用例库' };
  if (verdict.kind === 'bug') return { result: 'bug', message: `已作为产品缺陷记录，会写进 Bug 清单${why}；继续测下一条` };
  if (verdict.kind === 'prereq') return { result: 'blocked', message: `已保存；回放被它前面的用例挡住${why}，出报告时再验证；继续测下一条` };
  if (verdict.kind === 'pending') return { result: 'pending', message: `已保存；回放还没有结果${why}，出报告时再验证；继续测下一条` };
  if (!redo) return { result: 'needs_fix', message: `回放仍未通过${why}，已记为待修复并写进报告；继续测下一条` };
  return verdict.category === 'assertion_failed'
    ? { result: 'redo', message: `这条还没保存：重新回放时断言没通过${why}。本条操作还在：看页面实际显示，重新 ["assert",...]（会替换没通过的那条，保持原需求预期）后再 case.submit；页面确实有缺陷就在 payload 加 "bug":"实际现象"` }
    : { result: 'redo', message: `这条还没保存：重新回放没走通${why}。本条操作还在：先 ["restart"] 回到本条起点，换一种点法重做（优先用快照里的 @编号），再 case.submit` };
}

/** A saved case as a setup stage for the cases that follow it; a stage whose own expectation failed keeps its actions only. */
function chainStageAutomation(caseObj, dropFailedCheck) {
  const automation = caseObj ? structuredClone(caseObj.extensions?.automation ?? null) : null;
  if (!isRecord(automation)) return null;
  Reflect.deleteProperty(automation, 'setup_cases');
  if (dropFailedCheck) {
    if (Array.isArray(automation.assertions) && automation.assertions.length) automation.assertions = automation.assertions.slice(0, -1);
    else if (Array.isArray(automation.actions) && Object.hasOwn(automation.actions.at(-1) ?? {}, 'assertion')) automation.actions = automation.actions.slice(0, -1);
  }
  try { ir.validate_setup(automation); return automation; } catch { /* try once more with a neutral check */ }
  if (!dropFailedCheck) return null;
  // A stage needs one check of its own; the failed one is gone, so it only confirms the page is there.
  automation.assertions = [...(automation.assertions ?? []), { assertion: 'visible', locators: [{ by: 'css', value: 'body' }], oracle: { source: 'explicit' } }];
  try { ir.validate_setup(automation); return automation; } catch { return null; }
}

function shouldResetDraftAfterSubmit(receipt, { hasPlanBinding = false } = {}) {
  if (receipt?.published_ids?.length > 0) return true;
  if (receipt?.timed_out || !Array.isArray(receipt?.runs) || !receipt.runs.length) return false;
  if (Array.isArray(receipt.diagnostics) && receipt.diagnostics.some((d) => d?.non_product_issue === true)) return false;
  if (!receipt.runs.every((r) => r.status === 'Pass' || r.status === 'Fail')) return false;
  const planBound = hasPlanBinding || Boolean(receipt?.plan && !receipt.plan.error);
  if (planBound) return true;
  return Array.isArray(receipt.diagnostics)
    && receipt.diagnostics.length > 0
    && receipt.diagnostics.every((d) => d.non_product_issue === false);
}

let _executeCaseSubmitHandler = null;

function registerDeletionRoutes(app) {
  const deleteSelected = (fn, items, expectedWorkspace) => (
    dataStore.selectedWorkspace(expectedWorkspace, () => fn(items))
  );

  app.delete('/api/projects/{project_id}/cases/{case_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, ({ request, expected_workspace: expectedWorkspace }) => (
    deleteSelected(deleteCasesPayload, [{
      project_id: request.path_params.project_id,
      case_id: request.path_params.case_id,
    }], expectedWorkspace)
  ));

  _executeCaseSubmitHandler = async (request, body, { suppressAutoClose = false } = {}) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的提交请求');
    }
    const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
    const rawPid = String(body.project_id || '').trim();
    const fallbackDraftForPid = browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    });
    const projectId = resolveOrAutoBindProject({
      projectId: rawPid,
      hostSessionId,
      taskSessionId,
      browserSession: String(body.browser_session || fallbackDraftForPid?.session || ''),
      targetUrl: String(body.start_url || fallbackDraftForPid?.start_url || ''),
      dshHost: request.headers.get('x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('case.submit 需要提供有效的 project_id（或先用 autoskill_browser 打开被测网址自动建项）');
    const DESIGN_CASE_INHERIT_FIELDS = [
      'title', 'module', 'preconditions', 'steps', 'expected', 'case_id', 'feature_id', 'scenario_id',
      'covers', 'boundary_ids', 'equivalence_ids', 'requirement_ids',
    ];
    const resolveFrozenDesignEntry = (candidateCaseId) => {
      const targetId = String(candidateCaseId || '').trim();
      if (!targetId) return null;
      const scopeItems = testScope.readScope(scopeKey(projectId, hostSessionId, taskSessionId))?.items ?? [];
      const fromScope = scopeItems.find((it) => String(it?.case_id || '').trim() === targetId);
      if (fromScope) return fromScope;
      const candidateSessions = [
        taskSessionId,
        resolveBoundTaskSession(hostSessionId, '', String(body.browser_session || fallbackDraftForPid?.session || ''), projectId),
        hostSessionId,
        'default',
      ].filter(Boolean);
      for (const sess of new Set(candidateSessions)) {
        const design = testingMod.getDesignPlan(projectId, { taskId: sess, session: sess });
        const hit = (design?.cases ?? []).find((it) => String(it?.case_id ?? it?.id ?? '').trim() === targetId);
        if (hit) return hit;
      }
      return null;
    };

    // A checklist item or frozen case_id supplies whatever the call leaves out, so `item: N` or `case_id` saves the planned case directly.
    if (body.item !== undefined && body.item !== null && !body.as_login) {
      const entry = testScope.readScope(scopeKey(projectId, hostSessionId, taskSessionId))?.items[Number(body.item) - 1];
      if (!entry) throw new Error(`清单里没有第 ${body.item} 条；条目编号见状态栏“下一步”`);
      for (const field of DESIGN_CASE_INHERIT_FIELDS) {
        if (body[field] === undefined && entry[field] !== undefined) body[field] = entry[field];
      }
    } else if (!body.as_login && body.cases === undefined && body.case === undefined && body.payload === undefined && typeof body.title !== 'string') {
      const entry = resolveFrozenDesignEntry(body.case_id ?? body.plan ?? fallbackDraftForPid?.design_id ?? '');
      if (entry) {
        for (const field of DESIGN_CASE_INHERIT_FIELDS) {
          if (body[field] === undefined && entry[field] !== undefined) body[field] = entry[field];
        }
      }
    }
    let payload = body.cases ?? body.case ?? body.payload;
    if ((payload === undefined || payload === null) && typeof body.title === 'string') {
      payload = Object.fromEntries(Object.entries(body).filter(([k]) => !SUBMIT_ENVELOPE_KEYS.has(k)));
    }
    if (!payload || typeof payload !== 'object') {
      throw new Error('case.submit 需要提供 case 对象或 cases 数组');
    }

    let apiRequest;
    const mergeEnvelopeFields = (item) => {
      if (!isRecord(item)) return item;
      const inherited = {};
      if (body.as_login !== undefined && item.as_login === undefined) inherited.as_login = Boolean(body.as_login);
      if (body.no_login !== undefined && item.no_login === undefined) inherited.no_login = Boolean(body.no_login);
      if (typeof body.bug === 'string' && body.bug.trim() && item.bug === undefined) inherited.bug = body.bug.trim();
      if (body.module !== undefined && item.module === undefined) inherited.module = body.module;
      if (body.category !== undefined && item.category === undefined) inherited.category = body.category;
      for (const linkKey of ['feature_id', 'scenario_id', 'covers', 'boundary_ids', 'equivalence_ids', 'requirement_ids']) {
        if (body[linkKey] !== undefined && item[linkKey] === undefined) inherited[linkKey] = body[linkKey];
      }
      // Hash the caller's API request before enriching it with frozen design defaults.
      if (item.kind === 'api') apiRequest = { ...item, ...inherited };
      if (!body.as_login && !item.as_login) {
        const entry = resolveFrozenDesignEntry(item.case_id ?? item.plan ?? body.case_id ?? body.plan ?? fallbackDraftForPid?.design_id ?? '');
        if (entry) {
          for (const field of DESIGN_CASE_INHERIT_FIELDS) {
            if (item[field] === undefined && inherited[field] === undefined && entry[field] !== undefined) inherited[field] = entry[field];
          }
        }
      }
      return Object.keys(inherited).length ? { ...item, ...inherited } : item;
    };
    let topPlanCase = body.plan ?? null;
    if (Array.isArray(payload)) {
      if (payload.length === 1) {
        let single = mergeEnvelopeFields(payload[0]);
        if (topPlanCase && isRecord(single) && !single.plan) {
          single = { ...single, plan: topPlanCase };
          topPlanCase = null;
        }
        payload = [single];
      }
    } else {
      payload = mergeEnvelopeFields(payload);
    }

    let draftSession = typeof body.browser_session === 'string' && body.browser_session.trim()
      ? body.browser_session.trim()
      : null;
    let draft = draftSession
      ? browserDraft.readDraft(draftSession)
      : browserDraft.findDraftForHostSession(hostSessionId, {
          taskSessionId,
          projectId,
          ...(agentId ? { agentId } : {}),
          ...(bindingId ? { bindingId } : {}),
        });
    if (!draft && !hostSessionId) {
      const fallbackSess = sessionNameFallback();
      const fallbackDraft = browserDraft.readDraft(fallbackSess);
      const sameProj = !fallbackDraft.project_id || fallbackDraft.project_id === projectId;
      if (sameProj && (fallbackDraft.steps.length > 0 || fallbackDraft.start_url)) draft = fallbackDraft;
    }
    if (draft && !draftSession) draftSession = draft.session;

    const compileIntoItem = (item, srcDraft) => {
      const explicitAssertions = Array.isArray(item.assertions)
        ? item.assertions
        : (Array.isArray(item.automation?.assertions) ? item.automation.assertions : null);
      const effectiveCaseId = item.case_id ?? body.plan ?? (srcDraft?.design_id || undefined);
      const compiled = browserDraft.compileDraftSteps(srcDraft, {
        caseId: effectiveCaseId,
        startUrl: item.start_url || item.automation?.start_url || '',
        explicitAssertions,
      });
      return {
        ...item,
        ...(effectiveCaseId && !item.case_id && !body.plan ? { case_id: effectiveCaseId } : {}),
        ...(srcDraft?.scenario_id && !item.scenario_id ? { scenario_id: srcDraft.scenario_id } : {}),
        ...(compiled.start_url && !item.start_url ? { start_url: compiled.start_url } : {}),
        actions: compiled.actions,
        ...(compiled.assertions.length ? { assertions: compiled.assertions } : {}),
      };
    };

    const needsDraft = (item) => isRecord(item)
      && String(item.kind ?? 'ui').trim().toLowerCase() === 'ui'
      && (!Array.isArray(item.actions) || item.actions.length === 0)
      && (!Array.isArray(item.automation?.actions) || item.automation.actions.length === 0);

    const deriveLoginAssertion = (loginDraft) => {
      try {
        if (!loginDraft?.landed_url || loginDraft.landed_url === loginDraft.start_url) return null;
        const landed = new URL(loginDraft.landed_url);
        const startHash = loginDraft.start_url ? new URL(loginDraft.start_url).hash : '';
        if (landed.hash && landed.hash !== startHash && landed.hash.length > 1) {
          return { assertion: 'url_contains', expected: landed.hash };
        }
        if (landed.pathname && landed.pathname !== '/') {
          return { assertion: 'url_contains', expected: landed.pathname };
        }
      } catch { /* ignore invalid URLs */ }
      return null;
    };

    const buildLoginItemFromStashed = (baseItem, loginDraft) => {
      let item = compileIntoItem(baseItem, { start_url: loginDraft.start_url, steps: loginDraft.steps });
      if (!Array.isArray(item.assertions) || item.assertions.length === 0) {
        const inferred = deriveLoginAssertion(loginDraft);
        if (inferred) item = { ...item, assertions: [inferred] };
      }
      return item;
    };

    const isSingleUi = !Array.isArray(payload) && String(payload.kind ?? 'ui').trim().toLowerCase() === 'ui';
    const hasStashedLogin = Boolean(draft?.login_draft?.steps?.length);
    const hasNonEmptyDraft = Boolean(draft && (draft.steps.length > 0 || draft.start_url || (payload?.as_login && hasStashedLogin)));
    const useDraft = body.from_browser_draft !== undefined
      ? Boolean(body.from_browser_draft)
      : (isSingleUi && hasNonEmptyDraft && needsDraft(payload));
    let usedStashedLogin = false;

    if (useDraft) {
      if (Array.isArray(payload)) {
        const targets = payload.map((item, idx) => (needsDraft(item) ? idx : -1)).filter((idx) => idx >= 0);
        if (targets.length > 1) {
          throw new Error(
            'from_browser_draft:true 只能把当前浏览器会话录到的操作放进 1 条用例；'
            + '批量提交多条用例时，请在 cases[] 每条对象中显式提供 actions 与 assertions，或每执行完 1 条单独调用 case.submit',
          );
        }
        if (targets.length === 1) {
          if (!draftSession || !draft) {
            throw new Error('缺少活跃浏览器会话，无法读取 from_browser_draft；请先用 autoskill_browser 交互或显式传入 actions');
          }
          if (!draft.steps.length) {
            throw new Error(`浏览器会话 ${draftSession} 还没有录到任何操作；请先用 autoskill_browser 执行交互（open/snapshot/click/fill/captcha）或显式传入 actions`);
          }
          payload = payload.map((item, idx) => (idx === targets[0] ? compileIntoItem(item, draft) : item));
        }
      } else if (isSingleUi && (body.from_browser_draft === true || needsDraft(payload))) {
        if (body.from_browser_draft === true && (!draftSession || !draft)) {
          throw new Error('缺少活跃浏览器会话，无法读取 from_browser_draft；请先用 autoskill_browser 交互或显式传入 actions');
        }
        let existingLoginId = '';
        let publishedLoginId = '';
        if (payload.as_login && !body.update && !payload.update) {
          const curAuth = projects.auth(projectId);
          const activeIds = new Set(projects.cases(projectId).map((c) => c.id));
          publishedLoginId = curAuth?.ui_case && activeIds.has(curAuth.ui_case) ? curAuth.ui_case : '';
          existingLoginId = publishedLoginId || candidatePublication.findStagedLogin(projectId, 'ui')?.case_id || '';
        }
        if (existingLoginId && draft?.steps?.length && !browserDraft.looksLikeLoginDraft(draft)) {
          throw new Error(`项目已有登录用例（${existingLoginId}），当前录到的是业务步骤：请去掉 as_login 后重新提交本条业务用例`);
        }
        if (payload.as_login && !existingLoginId && (!draft?.steps?.length) && hasStashedLogin) {
          payload = buildLoginItemFromStashed(payload, draft.login_draft);
          usedStashedLogin = true;
        } else {
          if (payload.as_login) {
            if (existingLoginId) {
              // Logging in again after the browser was reopened is not a new case: drop those steps so they never leak into the next business case.
              if (draft?.steps?.length) browserDraft.clearDraft(draftSession, { keepContext: true, projectId });
              const stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
              return {
                project_id: projectId,
                case_id: existingLoginId,
                reused_login: true,
                status: 'reused',
                run_id: null,
                run_ids: [],
                published_ids: publishedLoginId ? [publishedLoginId] : [],
                resolved_case_ids: [existingLoginId],
                unpublished: {},
                note: `项目已有登录用例（${existingLoginId}），无需重复提交，请直接开始测试业务功能`,
                ...(stepStatus ? { step_status: stepStatus } : {}),
              };
            }
          }
          if (body.from_browser_draft === true && !draft.steps.length) {
            throw new Error(`浏览器会话 ${draftSession} 还没有录到任何操作；请先用 autoskill_browser 执行交互（open/snapshot/click/fill/captcha）或显式传入 actions`);
          }
          if (draft) payload = compileIntoItem(payload, draft);
        }
      }
    }

    // A case recorded with a failing expectation is a finding: it must never become a setup stage for later cases.
    const recordedFailure = Boolean(useDraft && draft?.steps?.some((step) => step?.recording_result?.passed === false));
    // A case whose check did not hold is either a mistake in the check or a defect; only the model can say which, and it must say so.
    // Cases bound to a design plan keep the older contract: a failed expectation is recorded as a Fail result of that plan case.
    if (recordedFailure && request.headers.get('x-autoskill-host') === 'dsh' && !body.plan && !String(body.bug ?? '').trim()) {
      throw new Error('本条最后一个断言没通过，不能当作通过的用例保存。页面行为其实正常：按原需求校正定位后重新 ["assert",...] 后再提交；确认是产品缺陷：在 payload 里加 "bug":"实际现象" 后重新提交');
    }
    if (request.headers.get('x-autoskill-host') === 'dsh' && String(body.bug ?? '').trim() && isRecord(payload) && !Array.isArray(payload)) {
      payload = { ...payload, recorded_defect: String(body.bug).trim().slice(0, 500) };
    }
    // Continuous data chain: cases recorded on the same test data replay their predecessors as setup stages.
    let joinsDataChain = false;
    const isAuthRouteKey = (rk) => /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(String(rk || ''));
    const isLogoutPayload = (p) => /(?:退出登录|退出账号|登出|注销|logout|sign[\s_-]*out)/i.test(JSON.stringify([p?.title, p?.steps, p?.actions]));
    const pathCompatibleWithLoginMode = (pathEntry) => {
      const srcCase = pathEntry?.case_id ? projects.findCase(projectId, pathEntry.case_id) : null;
      if (!srcCase) return true;
      if (isLogoutPayload(srcCase)) return false;
      if (!payload?.no_login) return true;
      const uiLogin = projects.auth(projectId)?.ui_case || '';
      return !uiLogin || (srcCase.id !== uiLogin && !projects.dependsOn(srcCase).includes(uiLogin));
    };
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && useDraft && draftSession && draft
      && isRecord(payload) && !Array.isArray(payload) && !payload.as_login && !payload.no_login && Array.isArray(payload.actions)
    ) {
      const chain = Array.isArray(draft.chain) ? draft.chain : [];
      const usesToken = /\{\{(?:timestamp|timestamp_ms|random(?::\d+)?|uuid)(?:_head:\d+)?\}\}/.test(JSON.stringify([payload.actions, payload.assertions ?? []]));
      joinsDataChain = chain.length > 0 || usesToken;
      if (chain.length > 0) {
        const lead = draft.start_url_explicit && payload.start_url ? [{ action: 'goto', url: payload.start_url }] : [];
        payload = {
          ...payload,
          actions: [...lead, ...payload.actions],
          automation: { ...(isRecord(payload.automation) ? payload.automation : {}), setup_cases: structuredClone(chain) },
        };
      }
    }
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && useDraft && draftSession && !draft?.path
      && isRecord(payload) && !Array.isArray(payload) && !payload.as_login && Array.isArray(payload.actions) && payload.start_url
    ) {
      const startRoute = observedTestIds.routeKey(payload.start_url);
      if (!isAuthRouteKey(startRoute) && !(payload.no_login && startRoute === '/')) {
        const firstFrame = caseFrameKeys(payload)[0] || '';
        const restoredPath = firstFrame && !navigatesIntoFrame(payload.actions, firstFrame)
          ? findHistoricalNavigationPath(projectId, startRoute, { viaFrame: true, frameKey: firstFrame })
          : (!firstFrame ? findHistoricalNavigationPath(projectId, startRoute, { viaFrame: false }) : null);
        if (restoredPath && pathCompatibleWithLoginMode(restoredPath)) {
          browserDraft.setPath(draftSession, restoredPath);
          draft = browserDraft.readDraft(draftSession);
        }
      }
    }
    // Path reuse: a case that starts on the page (or matching sub-frame) a passed navigation case leads to replays that navigation first.
    let attachedPath = false;
    let attachedPathStage = null;
    let attachedFrameKey = '';
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && useDraft && draftSession && draft?.path
      && isRecord(payload) && !Array.isArray(payload) && !payload.as_login && Array.isArray(payload.actions)
      && payload.start_url && !isAuthRouteKey(observedTestIds.routeKey(payload.start_url))
      && !(payload.no_login && observedTestIds.routeKey(payload.start_url) === '/')
      && pathCompatibleWithLoginMode(draft.path)
      && observedTestIds.routeKey(payload.start_url) === draft.path.route
    ) {
      const payloadFrames = caseFrameKeys(payload);
      const firstFrameKey = payloadFrames[0] || '';
      const frameMatches = !draft.path.via_frame || !firstFrameKey || !draft.path.frame_key || firstFrameKey === draft.path.frame_key;
      if (frameMatches) {
        const { case_id, revision, content_hash, automation } = draft.path;
        const pathStage = { case_id, revision, content_hash, automation };
        const chainStages = Array.isArray(payload.automation?.setup_cases) ? payload.automation.setup_cases : [];
        // A retained chain already includes its original entry path. Never move that path ahead of a different chain.
        const setup = [...chainStages];
        for (const stage of [...(draft.path.prerequisites ?? []), pathStage]) {
          if (!setup.some((prior) => prior.case_id === stage.case_id && prior.revision === stage.revision && prior.content_hash === stage.content_hash)) {
            setup.push(structuredClone(stage));
          }
        }
        payload = {
          ...payload,
          automation: { ...(isRecord(payload.automation) ? payload.automation : {}), setup_cases: setup },
        };
        attachedPath = true;
        attachedPathStage = pathStage;
        attachedFrameKey = firstFrameKey;
      } else if (draft.path.via_frame && firstFrameKey && draft.path.frame_key && firstFrameKey !== draft.path.frame_key) {
        browserDraft.clearPath(draftSession);
      }
    }
    // Frame lead-in: a case recorded straight after another one starts inside the sub-frame that case opened. The URL never
    // changed, so a replay that begins at start_url finds no such frame: repeat the clicks that opened it as this case's first steps.
    const recordedActions = isRecord(payload) && !Array.isArray(payload) && Array.isArray(payload.actions) ? payload.actions : null;
    let appliedLeadIn = false;
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && useDraft && draftSession && draft?.entry && recordedActions
      && !payload.as_login && !payload.automation?.setup_cases?.length && recordedActions[0]?.action === 'frame_enter'
      && payload.start_url && observedTestIds.routeKey(payload.start_url) === draft.entry.route
    ) {
      let depth = 0;
      while (recordedActions[depth]?.action === 'frame_enter') depth += 1;
      const lead = frameLeadIn(draft.entry.actions, extractFrameHintKey(recordedActions[depth - 1]));
      if (lead.length) {
        payload = { ...payload, actions: [...lead, ...recordedActions] };
        appliedLeadIn = true;
      }
    }
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && useDraft && !attachedPath && !appliedLeadIn && recordedActions
      && !payload.as_login && !payload.automation?.setup_cases?.length && payload.start_url
    ) {
      const startRoute = observedTestIds.routeKey(payload.start_url);
      if (!isAuthRouteKey(startRoute)) {
        const kbRules = safeLookupRuntimeRules(projectId, { url: payload.start_url, route: startRoute });
        const navPrefixes = extractRulesByKind(kbRules, 'nav_prefix');
        const firstFrame = caseFrameKeys(payload)[0] || '';
        const matched = navPrefixes.find((rule) => {
          const actions = Array.isArray(rule.prefix_actions ?? rule.prefixActions)
            ? (rule.prefix_actions ?? rule.prefixActions).filter((s) => isRecord(s) && typeof s.action === 'string')
            : [];
          if (!actions.length) return false;
          const rRoute = rule.route ? observedTestIds.routeKey(rule.route) : '';
          if (rRoute && rRoute !== startRoute) return false;
          if (firstFrame) return !navigatesIntoFrame(recordedActions, firstFrame);
          return recordedActions[0]?.action === 'frame_enter';
        }) || null;
        if (matched) {
          const prefixActions = (matched.prefix_actions ?? matched.prefixActions)
            .filter((s) => isRecord(s) && typeof s.action === 'string');
          const firstPrefixJson = JSON.stringify(prefixActions[0]);
          const alreadyStarts = JSON.stringify(recordedActions[0]) === firstPrefixJson;
          if (!alreadyStarts) {
            const entryUrl = String(matched.entry_url || matched.entryUrl || '').trim();
            const sameEntryOrigin = entryUrl && originOfParts(entryUrl)[0] === originOfParts(payload.start_url)[0];
            payload = {
              ...payload,
              ...(sameEntryOrigin ? { start_url: entryUrl } : {}),
              actions: [...structuredClone(prefixActions), ...recordedActions],
            };
          }
        }
      }
    }
    if (
      request.headers.get('x-autoskill-host') === 'dsh' && !body.plan && isRecord(payload) && !Array.isArray(payload)
      && String(payload.kind ?? 'ui').trim().toLowerCase() === 'ui' && !payload.preconditions
    ) {
      const stages = Array.isArray(payload.automation?.setup_cases) ? payload.automation.setup_cases : [];
      const dataStages = attachedPathStage ? stages.filter((stage) => stage.case_id !== attachedPathStage.case_id
        || stage.revision !== attachedPathStage.revision || stage.content_hash !== attachedPathStage.content_hash) : stages;
      payload = { ...payload, preconditions: directPreconditions(projectId, payload, dataStages, attachedPathStage) };
    }

    if (!Array.isArray(payload) && isRecord(payload) && String(payload.kind ?? 'ui').trim().toLowerCase() === 'ui' && !payload.as_login && !payload.no_login && hasStashedLogin) {
      const curAuth = projects.auth(projectId);
      const activeIds = new Set(projects.cases(projectId).map((c) => c.id));
      if (!curAuth?.ui_case || !activeIds.has(curAuth.ui_case)) {
        const autoLogin = buildLoginItemFromStashed({
          title: '账号登录前置',
          kind: 'ui',
          as_login: true,
          preconditions: '已有可用的测试账号',
          steps: ['1. 打开登录页，输入账号和密码（页面要求验证码时一并输入）后登录'],
          expected: ['1. 登录成功，进入系统'],
        }, draft.login_draft);
        if (Array.isArray(autoLogin.actions) && autoLogin.actions.length > 0 && Array.isArray(autoLogin.assertions) && autoLogin.assertions.length > 0) {
          let bizItem = payload;
          if (topPlanCase && !bizItem.plan) {
            bizItem = { ...bizItem, plan: topPlanCase };
            topPlanCase = null;
          }
          payload = [autoLogin, bizItem];
          usedStashedLogin = true;
        }
      }
    }

    const isDshHost = request.headers.get('x-autoskill-host') === 'dsh';
    const declaredBug = String(body.bug ?? '').trim();
    const loginPublished = () => {
      const auth = projects.auth(projectId);
      return Boolean(auth?.ui_case && projects.findCase(projectId, auth.ui_case));
    };
    const submitted = (Array.isArray(payload) ? payload : [payload]).filter(isRecord);
    const carriesLogin = submitted.some((item) => item.as_login);
    const needsLogin = submitted.some((item) => String(item.kind ?? 'ui').trim().toLowerCase() === 'ui' && !item.no_login);
    // In DSH a saved case is replayed on the spot, so "saved" means "in the library". The exception: a login case that is
    // staged but not verified yet sits in another candidate task, so the cases that depend on it wait and are verified with it.
    const plannedSubmit = Boolean(body.plan);
    const waitsForLogin = isDshHost && !plannedSubmit && needsLogin && !carriesLogin && !loginPublished()
      && Boolean(candidatePublication.findStagedLogin(projectId, 'ui'));
    const deferVerify = body.defer_verify !== undefined ? Boolean(body.defer_verify) : waitsForLogin;

    const waitSeconds = body.wait_seconds !== undefined
      ? body.wait_seconds
      : (typeof body.wait === 'number' ? body.wait : 180);
    const shouldWait = body.wait !== false && Number(waitSeconds) > 0;
    if (draftSession) cancelAbandonTimer(draftSession);
    if (draftSession && agent.controllerPid(draftSession) !== null) cancelBrowserIdleTimer(draftSession);
    let receipt;
    try {
      receipt = await caseSubmission.submit(projectId, payload, {
        planCase: topPlanCase,
        apiRequest,
        updateCaseId: body.update ?? null,
        updateExpected: Boolean(body.update_expected),
        headed: body.headed ?? null,
        waitSeconds: shouldWait ? Number(waitSeconds) : null,
        allowInProcessFallback: true,
        deferVerify,
        idempotencyKey: body.idempotency_key ?? body.request_id ?? null,
        hostSessionId,
        taskSessionId,
      });
    } catch (error) {
      if (draftSession && agent.controllerPid(draftSession) !== null) touchBrowserIdleTimer(draftSession);
      throw error;
    }
    const publishedCount = Array.isArray(receipt?.published_ids) ? receipt.published_ids.length : 0;
    const deferred = Boolean(receipt?.deferred_verify);
    const stagedId = receipt?.case_id ?? receipt?.case_ids?.at(-1) ?? '';
    let verdict = null;
    let redo = false;
    let loginHeld = false;
    if (isDshHost && !plannedSubmit && !deferred && receipt?.candidate_id && stagedId) {
      verdict = submitVerdict(receipt, stagedId, declaredBug);
      if (carriesLogin && !loginPublished()) {
        // The login did not replay: put this task back in line and let report.build verify it together with what follows.
        const next = candidatePublication.restage(receipt.candidate_id);
        if (next) receipt.candidate_id = next.id;
        loginHeld = true;
        verdict = { kind: 'pending', reason: `登录用例回放没通过：${verdict.reason || '原因见运行记录'}` };
      }
      const tries = draftSession ? (replayRetries.get(draftSession) ?? 0) : 1;
      redo = verdict.kind === 'broken' && useDraft && Boolean(draft?.steps?.length) && tries < 1;
      if (redo) {
        // The model still has the page in front of it: withdraw this attempt and let it fix the case once.
        replayRetries.set(draftSession, tries + 1);
        candidatePublication.discard(receipt.candidate_id);
        if (verdict.category === 'assertion_failed') browserDraft.failClosingAsserts(draftSession, verdict.actual);
      } else if (draftSession) {
        replayRetries.delete(draftSession);
      }
      receipt.verdict = verdictNote(verdict, { redo });
      const rawDiagnostics = Array.isArray(receipt.diagnostics) ? receipt.diagnostics : [];
      Reflect.deleteProperty(receipt, 'runs');
      if (verdict.kind === 'pass') {
        Reflect.deleteProperty(receipt, 'diagnostics');
      } else {
        const submitRoute = observedTestIds.routeKey((isRecord(payload) && payload.start_url) || draft?.last_url || '');
        const activeFrameUrl = String(draft?.active_frames?.at(-1)?.frame_url || recentFrameContext.get(draftSession || '')?.frameUrlPattern || '').trim();
        const compactDiags = rawDiagnostics.slice(0, 3).map((d) => ({
          ...(d?.case_id ? { case_id: d.case_id } : {}),
          ...(d?.category ? { category: d.category } : {}),
          ...(d?.reason ? { reason: String(d.reason).slice(0, 240) } : {}),
          ...(d?.actual ? { actual_text: String(d.actual).slice(0, 200) } : {}),
          ...(d?.mask ? { mask: d.mask } : {}),
          ...(d?.active_frame_url ? { active_frame_url: d.active_frame_url } : (activeFrameUrl ? { active_frame_url: activeFrameUrl } : {})),
        }));
        if (!compactDiags.length && (verdict.reason || verdict.actual || activeFrameUrl)) {
          compactDiags.push({
            ...(verdict.category ? { category: verdict.category } : {}),
            ...(verdict.reason ? { reason: String(verdict.reason).slice(0, 240) } : {}),
            ...(verdict.actual ? { actual_text: String(verdict.actual).slice(0, 200) } : {}),
            ...(activeFrameUrl ? { active_frame_url: activeFrameUrl } : {}),
          });
        }
        if (compactDiags.length) receipt.diagnostics = compactDiags;
        else Reflect.deleteProperty(receipt, 'diagnostics');
        const submitQuirks = safeQueryErrorQuirks(projectId, {
          route: submitRoute,
          errorCode: verdict.category || 'replay_failed',
          target: stagedId,
          limit: 2,
        });
        if (submitQuirks.length) receipt.known_quirks = submitQuirks;
      }
    } else if (isDshHost && plannedSubmit && !deferred && publishedCount === 0) {
      const submitRoute = observedTestIds.routeKey((isRecord(payload) && payload.start_url) || draft?.last_url || '');
      const firstCat = Array.isArray(receipt?.diagnostics) ? String(receipt.diagnostics[0]?.category || '') : '';
      const submitQuirks = safeQueryErrorQuirks(projectId, {
        route: submitRoute,
        errorCode: firstCat || 'replay_failed',
        target: stagedId,
        limit: 2,
      });
      if (submitQuirks.length) receipt.known_quirks = submitQuirks;
    }
    if (!body.as_login && !redo) {
      try {
        const singleSubmitted = !Array.isArray(payload) && isRecord(payload) ? payload : null;
        testScope.tickScope(scopeKey(projectId, hostSessionId, taskSessionId), {
          item: body.item ?? null,
          title: String(singleSubmitted?.title ?? body.title ?? ''),
          designCaseId: String(singleSubmitted?.case_id ?? body.case_id ?? body.plan ?? draft?.design_id ?? ''),
          scenarioId: String(singleSubmitted?.scenario_id ?? body.scenario_id ?? draft?.scenario_id ?? ''),
          featureId: String(singleSubmitted?.feature_id ?? body.feature_id ?? ''),
          covers: Array.isArray(singleSubmitted?.covers)
            ? singleSubmitted.covers
            : (Array.isArray(body.covers) ? body.covers : []),
          caseId: stagedId,
          runIds: receipt.run_ids ?? [],
        });
      } catch { /* the checklist is bookkeeping: it must never fail a case that is already saved */ }
    }
    if (joinsDataChain && receipt?.candidate_id && !redo && (deferred || verdict)) {
      const staged = stagedId ? candidatePublication.getCandidateCase(receipt.candidate_id, stagedId).case_obj : null;
      const stageAutomation = chainStageAutomation(staged, recordedFailure);
      const stageValid = Boolean(stageAutomation);
      // The flattened setup must be the one this exact case was submitted with, not the mutable live path.
      const prerequisites = staged?.extensions?.automation?.setup_cases ?? [];
      const chainLength = prerequisites.length + 1;
      if (!stageValid || staged.extensions?.crud?.ops?.includes('delete') || chainLength >= MAX_DATA_CHAIN_STAGES) {
        browserDraft.endChain(draftSession);
        receipt.data_chain = { ended: true, reason: !stageValid ? 'stage_not_replayable' : (chainLength >= MAX_DATA_CHAIN_STAGES ? 'max_stages' : 'data_deleted') };
      } else {
        browserDraft.extendChain(draftSession, {
          case_id: staged.id, revision: staged.revision, content_hash: executionInputs.contentHash(staged), automation: stageAutomation,
        }, { prerequisites });
        receipt.data_chain = { ended: false, stages: chainLength };
      }
    }
    let curUrlRead = null;
    const currentUrl = async () => {
      curUrlRead ??= await agent.callAsync(draftSession, ['get', 'url'], { check: false, timeout: 2 })
        .then((r) => (typeof r?.url === 'string' && /^https?:/i.test(r.url) ? r.url : ''))
        .catch(() => '');
      return curUrlRead;
    };
    const submitPassedForPath = Boolean(verdict ? verdict.kind === 'pass' : publishedCount > 0);
    if (isDshHost && (verdict || plannedSubmit) && !redo && useDraft && draftSession && isRecord(payload) && !Array.isArray(payload)) {
      const landedUrl = await currentUrl();
      // Judged by what the model recorded: a lead-in added above is not this case's own navigation.
      const rawPathCandidate = recordedActions ? { ...payload, actions: recordedActions } : payload;
      if (!isAuthRouteKey(observedTestIds.routeKey(landedUrl)) && !isLogoutPayload(rawPathCandidate) && isPathCase(rawPathCandidate, payload.start_url || '', landedUrl, draft?.path)) {
        const saved = submitPassedForPath ? projects.findCase(projectId, stagedId) : null;
        const stageAutomation = saved ? chainStageAutomation(saved, false) : null;
        const route = observedTestIds.routeKey(landedUrl);
        const viaFrame = route === observedTestIds.routeKey(payload.start_url || '');
        const frameKey = viaFrame ? (caseFrameKeys(payload).at(-1) || '') : '';
        if (stageAutomation) {
          const pathObj = {
            case_id: saved.id, revision: saved.revision, content_hash: executionInputs.contentHash(saved), automation: stageAutomation, route,
            prerequisites: saved.extensions.automation.setup_cases ?? [],
            ...(viaFrame ? { via_frame: true, frame_key: frameKey } : {}),
          };
          browserDraft.setPath(draftSession, pathObj);
          saveProjectNavigationPath(projectId, {
            case_id: saved.id,
            title: saved.title,
            start_route: observedTestIds.routeKey(payload.start_url || ''),
            route,
            via_frame: viaFrame,
            frame_key: frameKey,
            prerequisites: pathObj.prerequisites,
          });
          receipt.path = { case_id: saved.id, route, ...(viaFrame && frameKey ? { frame_key: frameKey } : {}) };
        } else if (draft?.path && (draft.path.route !== route || (viaFrame && draft.path.via_frame && draft.path.frame_key && draft.path.frame_key !== frameKey))) {
          // The browser moved on to a page the old path does not lead to, and this navigation cannot replace it.
          browserDraft.clearPath(draftSession);
        }
      } else if (attachedPath && submitPassedForPath && draft?.path?.via_frame && !draft.path.frame_key && attachedFrameKey) {
        const refined = { ...draft.path, frame_key: attachedFrameKey };
        browserDraft.setPath(draftSession, refined);
        saveProjectNavigationPath(projectId, {
          case_id: refined.case_id,
          route: refined.route,
          via_frame: true,
          frame_key: attachedFrameKey,
          prerequisites: refined.prerequisites ?? [],
        });
      }
    }
    const settled = deferred || (Boolean(verdict) && !redo);
    let shouldResetDraft = publishedCount > 0 && !body.as_login;
    if (redo) shouldResetDraft = false;
    else if (useDraft) shouldResetDraft = settled || shouldResetDraftAfterSubmit(receipt, { hasPlanBinding: Boolean(body.plan) });
    if (draftSession && (shouldResetDraft || ((usedStashedLogin || body.as_login) && (publishedCount > 0 || deferred || loginHeld)))) {
      const curUrl = await currentUrl();
      browserDraft.resetAfterSubmit(draftSession, {
        consumedSteps: shouldResetDraft ? (draft?.steps?.length ?? null) : 0,
        // last_url keeps the full route; the page view only knows the page it last rendered.
        nextStartUrl: curUrl || draft?.last_url || pageViews.get(draftSession)?.url || '',
        clearLoginDraft: Boolean((usedStashedLogin || body.as_login) && (publishedCount > 0 || deferred || loginHeld)),
        savedCase: isDshHost && settled,
      });
      if (curUrl) browserDraft.updateSnapshot(draftSession, { url: curUrl, projectId });
      if (isDshHost && shouldResetDraft && isRecord(payload) && !Array.isArray(payload) && !payload.as_login && Array.isArray(payload.actions)) {
        // The browser stays where this case ended: keep how it got into the sub-frames it touched for the cases recorded next.
        const startRoute = payload.start_url ? observedTestIds.routeKey(payload.start_url) : '';
        const landedRoute = startRoute ? observedTestIds.routeKey(curUrl || draft?.last_url || payload.start_url) : '';
        const replayed = startRoute && landedRoute === startRoute ? replayedActions(payload) : [];
        if (!startRoute || landedRoute !== startRoute) browserDraft.setEntry(draftSession, null);
        else if (caseFrameKeys({ actions: replayed }).length) browserDraft.setEntry(draftSession, { route: startRoute, actions: replayed });
      }
    }
    await knowledgeSync.syncCaseKnowledge(projectId, {
      submitted,
      publishedIds: Array.isArray(receipt?.published_ids) ? receipt.published_ids : [],
      landedUrl: (await currentUrl().catch(() => '')) || draft?.last_url || '',
      pathInfo: receipt?.path ?? null,
      declaredBug,
      stagedId,
    });
    let stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
    const pendingInvFeatures = projectId
      ? (inventoryMod.getInventory(projectId)?.summary?.pending_features ?? 0)
      : 0;
    const unscannedEntries = projectId
      ? (inventoryMod.getProjectEntryLedger(projectId)?.unscanned_count ?? 0)
      : 0;
    if (
      !suppressAutoClose
      && draftSession
      && stepStatus
      && !stepStatus.unplanned_route
      && stepStatus.design_cases > 0
      && stepStatus.gate === 'VERIFIED'
      && stepStatus.executed_cases >= stepStatus.design_cases
      && pendingInvFeatures === 0
      && unscannedEntries === 0
    ) {
      cancelBrowserIdleTimer(draftSession);
      await agent.callAsync(draftSession, ['close'], { check: false, timeout: 10 }).catch(() => { /* ignore auto-close error */ });
      clearBrowserMode(draftSession);
      stepStatus = { ...stepStatus, browser_open: false, browser_auto_closed: true };
    } else if (draftSession && agent.controllerPid(draftSession) !== null) {
      touchBrowserIdleTimer(draftSession);
    }
    return stepStatus ? { ...receipt, step_status: stepStatus } : receipt;
  };

  app.post('/api/cases/submit', { body: { required: true } }, ({ request, body }) => (
    _executeCaseSubmitHandler(request, body)
  ));

  app.post('/api/scope/set', { body: { required: true } }, async ({ request, body }) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的清单登记请求');
    }
    const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
    const fallbackDraft = browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    });
    const draftSession = String(body.browser_session || fallbackDraft?.session || '');
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || '').trim(),
      hostSessionId,
      taskSessionId,
      browserSession: draftSession,
      targetUrl: String(body.start_url || fallbackDraft?.start_url || ''),
      dshHost: request.headers.get('x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('scope.set 之前先用 autoskill_browser 打开被测网址（自动建项）');
    let items = Array.isArray(body.items) ? body.items : [];
    let source = 'items';
    if (!items.length && body.file) {
      const read = testScope.readScopeSource(String(body.file), { offset: Number(body.offset) || 0 });
      if (read.kind === 'text') {
        // A requirement document cannot be split into test items mechanically: hand the text over and let the model list them.
        return {
          ok: true,
          project_id: projectId,
          status: 'document',
          ...read,
          message: (read.next_offset ? `文档还没读完：再调 scope.set（换一个 request_id），payload 带同一个 file 和 offset:${read.next_offset} 读下一段。` : '')
            + '读完后把要验证的功能点列成标题数组，调 scope.set 并在 payload.items 里登记（每个功能点一条正常、一条异常）。',
        };
      }
      items = read.items;
      source = 'cases';
    }
    const key = scopeKey(projectId, hostSessionId, taskSessionId);
    const isDshScope = request.headers.get('x-autoskill-host') === 'dsh';
    const effectiveAppend = Boolean(body.append);
    if (isDshScope && source === 'items' && body.append === undefined && body.replace !== true) {
      const prevScope = testScope.readScope(key);
      if (prevScope?.items?.some((it) => Boolean(it.done))) {
        const normTitle = (v) => String(v ?? '').trim().toLowerCase();
        const incomingTitles = new Set(
          items.map((raw) => normTitle(typeof raw === 'string' ? raw : (raw?.title ?? raw?.name))),
        );
        const retainedDone = prevScope.items.filter(
          (it) => Boolean(it.done) && !incomingTitles.has(normTitle(it.title)),
        );
        if (retainedDone.length > 0) {
          items = [...retainedDone, ...items];
        }
      }
    }
    testScope.setScope(key, items, { source, append: effectiveAppend });
    const scope = projectScope(key, 10);
    const stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
    return {
      ok: true,
      project_id: projectId,
      status: 'registered',
      scope,
      message: `清单已登记 ${scope.total} 条，其中 ${scope.done} 条已有保存的用例。按编号逐条测，每条断言后调 case.submit 并带 item:<编号>；全部测完调 report.build。`,
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/reports/build', { body: { required: true } }, async ({ request, body }) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的报告生成请求');
    }
    const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
    const fallbackDraft = browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    });
    const draftSession = String(body.browser_session || fallbackDraft?.session || '');
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || '').trim(),
      hostSessionId,
      taskSessionId,
      browserSession: draftSession,
      targetUrl: String(body.start_url || fallbackDraft?.start_url || ''),
      dshHost: request.headers.get('x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('report.build 需要提供有效的 project_id（或先用 autoskill_browser 打开被测网址自动建项）');
    const isDshHost = request.headers.get('x-autoskill-host') === 'dsh';
    const coverageReason = String(body.reason ?? '').trim();
    const bounceKey = `${hostSessionId}\0${projectId}`;
    const resolvedTaskId = resolveBoundTaskSession(hostSessionId, taskSessionId, draftSession || '', projectId);
    // With a checklist the open items are what is missing; the CRUD verbs and page controls only speak for a task without one.
    const key = scopeKey(projectId, hostSessionId, taskSessionId);
    const checklist = isDshHost ? testScope.readScope(key) : null;
    const scopeBefore = testScope.scopeProgress(checklist, { next: 8 });
    const baseChecklistIds = checklistIds(checklist);
    let caseIds = baseChecklistIds;
    if (baseChecklistIds && checklist?.source !== 'cases') {
      const sameTaskPublished = projects
        .cases(projectId)
        .filter((c) => {
          const bTask = String(c?.extensions?.design_binding?.task_id || '').trim();
          return Boolean(bTask && (bTask === resolvedTaskId || (hostSessionId && bTask === hostSessionId)));
        })
        .map((c) => c.id);
      if (sameTaskPublished.length > 0) {
        caseIds = new Set([...baseChecklistIds, ...sameTaskPublished]);
      }
    }
    const scopeOpen = scopeBefore ? scopeBefore.total - scopeBefore.done : 0;
    const activePage = fallbackDraft?.last_url ? observedTestIds.routeKey(fallbackDraft.last_url) : '';
    const gapsBefore = isDshHost && !scopeBefore && crudApplies(projectId, activePage) ? projectCrud(projectId).gaps : [];
    const pagesBefore = isDshHost && !scopeBefore
      ? projectPageGaps(projectId, resolvedTaskId, fallbackDraft?.last_url || '').slice(0, 3)
      : [];
    const liveDraft = fallbackDraft || (draftSession ? browserDraft.readDraft(draftSession) : null);
    const draftBlocked = Boolean(liveDraft?.blocker);
    // Steps still in the browser would be lost by the report: they are saved or dropped first, and this never counts as the one bounce.
    if (isDshHost && liveDraft && !draftBlocked && browserDraft.gateOfDraft(liveDraft).write_ops > 0) {
      const unsavedStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'unsaved_steps',
        message: '浏览器里还有没保存的操作：这条测完了就先断言再 case.submit 保存；不打算保存就先 ["restart"] 清掉，然后再调 report.build。',
        ...(unsavedStatus ? { step_status: unsavedStatus } : {}),
      };
    }
    // Only the login case (or zero cases) saved: require explicit payload.reason to build without business cases.
    if (isDshHost && body.verify !== false && !draftBlocked && !coverageReason && businessCaseCount(projectId) === 0) {
      _zeroBounced.add(bounceKey);
      const hasAnySaved = savedCases(projectId).length > 0;
      const untested = projectPageGaps(projectId, resolvedTaskId, fallbackDraft?.last_url || '').slice(0, 3);
      const zeroStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'no_business_cases',
        untested_controls: untested,
        message: (hasAnySaved ? '目前只保存了登录用例，' : '目前') + '还没有任何业务功能用例：进入目标页面并验证业务结果，按功能逐条 case.submit，测完再调 report.build。'
          + (untested.length ? `页面上没用过的功能：${pageGapText(untested)}。` : '')
          + '确实只需要登录用例时再调一次 report.build（第二次不再拦截）。',
        ...(zeroStatus ? { step_status: zeroStatus } : {}),
      };
    }

    // Check persistent SQLite entry ledger for uncovered same-origin pages when testing a multi-entry site without an imported case file.
    const uncoveredEntries = [];
    if (isDshHost && body.verify !== false && !coverageReason && checklist?.source !== 'cases') {
      const ledger = inventoryMod.getProjectEntryLedger(projectId);
      if (ledger.total > 5) {
        const coveredPaths = new Set();
        const addUrlPath = (raw) => {
          const text = String(raw || '').trim();
          if (!text) return;
          try {
            const u = text.startsWith('http://') || text.startsWith('https://')
              ? new URL(text)
              : new URL(text.startsWith('/') ? text : `/${text}`, ledger.origin || 'http://localhost');
            const base = u.pathname ? u.pathname : '/';
            const hashRoute = /^#!?\/[^#\s]*$/.test(u.hash || '') ? u.hash : '';
            coveredPaths.add(hashRoute ? `${base}${hashRoute}` : base);
            if (hashRoute.includes('?')) coveredPaths.add(`${base}${hashRoute.split('?')[0]}`);
          } catch { /* ignore */ }
        };
        const allCases = [
          ...projects.cases(projectId),
          ...candidatePublication.listUnpublished({ projectIds: [projectId] }).map((m) => {
            try { return candidatePublication.getCandidateCase(m.candidate_id, m.case_id)?.case_obj; } catch { return null; }
          }).filter(Boolean),
        ];
        for (const c of allCases) {
          const auto = c?.extensions?.automation;
          addUrlPath(auto?.start_url || c?.start_url);
          for (const act of Array.isArray(auto?.actions) ? auto.actions : []) {
            if (act?.action === 'goto' && act.url) addUrlPath(act.url);
          }
        }
        const dp = testingMod.getDesignPlan(projectId, { taskId: resolvedTaskId, session: resolvedTaskId });
        const oosTokens = (Array.isArray(dp?.out_of_scope) ? dp.out_of_scope : [])
          .map((o) => String(typeof o === 'string' ? o : (o?.target ?? o?.id ?? '')).trim().toLowerCase())
          .filter(Boolean);
        let cfgStartPath = '';
        try {
          const cfg = projects.config(projectId);
          if (cfg?.base_url) cfgStartPath = new URL(cfg.base_url).pathname;
        } catch { /* ignore */ }
        for (const [pathname, fullUrl] of Object.entries(ledger.entries)) {
          if (coveredPaths.has(pathname)) continue;
          if (pathname === cfgStartPath || /\/index\.html?$/i.test(pathname) || pathname === '/') continue;
          if (oosTokens.some((tok) => pathname.toLowerCase().includes(tok))) continue;
          uncoveredEntries.push(fullUrl);
        }
      }
    }

    // Ask once for CRUD/scope gaps; keep blocking while untested page controls or uncovered entry pages remain unless reason is given.
    if (
      isDshHost
      && body.verify !== false
      && !coverageReason
      && (pagesBefore.length || uncoveredEntries.length || scopeOpen || (gapsBefore.length && !_crudBounced.has(bounceKey)))
    ) {
      if (gapsBefore.length) _crudBounced.add(bounceKey);
      const gapText = [
        ...(uncoveredEntries.length
          ? [`站点还有 ${uncoveredEntries.length} 个已发现但尚未覆盖的同源页面入口（下一批待测：${uncoveredEntries.slice(0, 10).join('、')}${uncoveredEntries.length > 10 ? ' 等' : ''}）`]
          : []),
        ...(scopeOpen ? [`清单还有 ${scopeOpen} 条没测：${scopeBefore.remaining.map(scopeLine).join('；')}${scopeOpen > scopeBefore.remaining.length ? ' 等' : ''}`] : []),
        ...gapsBefore.map((row) => `${row.module} 未测 ${row.missing.join('、')}`),
        ...(pagesBefore.length ? [`页面上没用过的功能（状态切换、各项配置都算）：${pageGapText(pagesBefore)}`] : []),
      ].join('；');
      const bounceStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'coverage_incomplete',
        missing: gapsBefore,
        ...(uncoveredEntries.length
          ? {
              untested_entries: {
                remaining_count: uncoveredEntries.length,
                next_urls: uncoveredEntries.slice(0, 25),
              },
            }
          : {}),
        ...(pagesBefore.length ? { untested_controls: pagesBefore } : {}),
        ...(scopeOpen ? { scope: scopeBefore } : {}),
        message: `还没测完：${gapText}。请继续按批盘点（inventory.scan 传 urls）、冻结并执行多步功能用例，全部清零后再调 report.build；`
          + '若某些入口确实无法测试，请在 design.append 声明 out_of_scope 或在 report.build 的 payload.reason 写明客观依据。',
        ...(bounceStatus ? { step_status: bounceStatus } : {}),
      };
    }
    const sessionBlocker = isRecord(fallbackDraft?.blocker) ? fallbackDraft.blocker : null;
    if (draftSession) cancelAbandonTimer(draftSession);
    if (draftSession && agent.controllerPid(draftSession) !== null) cancelBrowserIdleTimer(draftSession);
    const verification = body.verify !== false
      ? await caseSubmission.verifyPending(projectId, {
        caseIds,
        headed: body.headed ?? null,
        waitSeconds: Number(body.wait_seconds ?? 300),
        allowInProcessFallback: true,
      })
      : null;
    const effectiveChecklist = checklist && caseIds && caseIds.size > (baseChecklistIds?.size ?? 0)
      ? {
          ...checklist,
          items: [
            ...checklist.items,
            ...[...caseIds]
              .filter((id) => !baseChecklistIds?.has(id))
              .map((id, idx) => ({ n: checklist.items.length + idx + 1, title: id, done: id })),
          ],
        }
      : checklist;
    const report = await taskReports.forProject(projectId, {
      requirement: body.requirement ?? null,
      deliveryDir: body.delivery_dir ?? null,
      verificationRunIds: verificationIds(verification, effectiveChecklist, hostSessionId),
      checklist: effectiveChecklist,
      coverageReason,
      blocker: sessionBlocker,
    });
    const leftovers = candidatePublication.listUnpublished({ projectIds: [projectId] }).filter(item => !caseIds || caseIds.has(item.case_id));
    const crudAfter = projectCrud(projectId);
    const scopeAfter = projectScope(key, 8);
    const scopeLeft = scopeAfter ? scopeAfter.total - scopeAfter.done : 0;
    const inLibrary = projects.cases(projectId).filter(c => !caseIds || caseIds.has(c.id)).length;
    const incompleteReasons = [
      ...(inLibrary + leftovers.length === 0 ? ['no_cases：尚未提交任何用例'] : []),
      ...(verification?.timed_out ? ['verification_timeout：冷启验真仍在进行，请稍后再调一次 report.build 等待结果'] : []),
      ...(leftovers.some((item) => item.candidate_status === 'blocked') ? ['cases_blocked：有用例受阻未能验真，详见测试报告'] : []),
      ...(!verification?.timed_out && leftovers.some((item) => item.candidate_status === 'pending') ? ['cases_not_verified：有用例尚未验真'] : []),
      ...(scopeLeft ? [`scope_remaining：清单还有 ${scopeLeft} 条没测（${scopeAfter.remaining.map(scopeLine).join('；')}${scopeLeft > scopeAfter.remaining.length ? ' 等' : ''}）`] : []),
      ...(inLibrary + leftovers.length > 0 && businessCaseCount(projectId) === 0 ? ['no_business_cases：只保存了登录用例'] : []),
      ...(crudAfter.gaps.length && !coverageReason && !scopeAfter && crudApplies(projectId, activePage) ? [`crud_gaps：${crudAfter.gaps.map((row) => `${row.module} 未测 ${row.missing.join('、')}`).join('；')}`] : []),
      ...(sessionBlocker ? [`environment_blocker：${String(sessionBlocker.reason || sessionBlocker.category || '')}`] : []),
      ...(report.status !== 'ready' ? ['report_not_ready：报告文件未生成'] : []),
    ];
    let closedBrowser = false;
    if (draftSession) {
      if (agent.controllerPid(draftSession) !== null) {
        await agent.callAsync(draftSession, ['close'], { check: false, timeout: 10 }).catch(() => { /* ignore auto-close error */ });
        clearBrowserMode(draftSession);
        closedBrowser = true;
      }
      browserDraft.clearDraft(draftSession, { keepContext: false, projectId });
      pageViews.delete(draftSession);
    } else if (agentId) {
      browserDraft.clearProjectDrafts(projectId, {
        hostSessionId,
        taskSessionId,
        agentId,
        ...(bindingId ? { bindingId } : {}),
      });
    }
    let stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
    if (closedBrowser && stepStatus) {
      stepStatus = { ...stepStatus, browser_open: false, browser_auto_closed: true };
    }
    // What was delivered, in the words the model should repeat: a defect is a finding, a case that does not replay is ours to fix.
    const isDefect = (item) => {
      try { return candidatePublication.getCandidateCase(item.candidate_id, item.case_id).case_obj.extensions?.recording_result?.status === 'Fail'; } catch { return false; }
    };
    const defects = leftovers.filter(isDefect);
    const needsFix = leftovers.filter((item) => !defects.includes(item));
    const outcome = {
      in_library: inLibrary,
      ...(scopeAfter ? { checklist: { total: scopeAfter.total, submitted: scopeAfter.done, remaining: scopeLeft } } : {}),
      product_bugs: defects.map((item) => item.case_id),
      needs_fix: needsFix.map((item) => item.case_id),
      message: `已入用例库 ${inLibrary} 条（可重复回放）；产品缺陷 ${defects.length} 条${defects.length ? '（见 Bug 清单）' : ''}；没通过回放的用例 ${needsFix.length} 条${needsFix.length ? `（${needsFix.map((item) => item.case_id).join('、')}，不是产品缺陷，原因见测试报告）` : ''}。向用户汇报时照这组数字说${needsFix.length ? '，不要说成全部通过' : ''}。`,
    };
    if (stepStatus && leftovers.length) stepStatus = { ...stepStatus, unpublished_cases: leftovers.length };
    return {
      ok: true,
      project_id: projectId,
      status: incompleteReasons.length ? 'incomplete' : 'complete',
      incomplete_reasons: incompleteReasons,
      outcome,
      failed_cases: leftovers.filter((item) => item.candidate_status === 'failed').map((item) => item.case_id),
      crud: { modules: crudAfter.modules, ...(coverageReason ? { reason: coverageReason } : {}) },
      report_id: report.report_id,
      verification,
      report,
      delivery: report.delivery ?? null,
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  const resolvePlanRequestScope = (request, body, opLabel) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的计划写入请求');
    }
    const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
    const explicitBrowserSession = String(body.browser_session || '').trim();
    const fallbackDraft = browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    });
    let foundDraft = explicitBrowserSession ? browserDraft.readDraft(explicitBrowserSession) : fallbackDraft;
    if (foundDraft && !foundDraft.last_url && !foundDraft.start_url && fallbackDraft) {
      foundDraft = fallbackDraft;
    }
    const browserSession = explicitBrowserSession || foundDraft?.session || '';
    const draftUrl = foundDraft?.last_url || foundDraft?.start_url || '';
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || ''),
      hostSessionId,
      taskSessionId,
      browserSession,
      targetUrl: String(body.base_url || draftUrl || ''),
      dshHost: request.headers.get('x-autoskill-host') === 'dsh',
    });
    if (!projectId) {
      throw new Error(`${opLabel} 无法确定目标项目；请先用 autoskill_browser 打开被测网址或传入 project_id`);
    }
    let effectiveSess = taskSessionId;
    if (!effectiveSess && hostSessionId) {
      try {
        const listed = hostBindings.listBindings('dsh', hostSessionId);
        const selId = listed.selection?.binding_id;
        const bound = (listed.bindings?.items || []).find((b) => b.id === selId);
        if (bound?.task_session_id) effectiveSess = bound.task_session_id;
      } catch { /* ignore */ }
    }
    if (!effectiveSess) effectiveSess = browserSession || `task-${projectId}`;
    const currentRoute = planMod.normalizeRoutePath(String(body.route || draftUrl || body.base_url || ''));
    return { hostSessionId, taskSessionId, agentId, bindingId, projectId, browserSession, effectiveSess, currentRoute };
  };

  app.post('/api/plans/write', { body: { required: true } }, async ({ request, body }) => {
    const { hostSessionId, taskSessionId, agentId, bindingId, projectId, browserSession, effectiveSess, currentRoute } = resolvePlanRequestScope(
      request,
      body,
      'plan.write',
    );
    if (browserSession && agent.controllerPid(browserSession) !== null) touchBrowserIdleTimer(browserSession);
    const designPayload = isRecord(body.plan) ? body.plan : {
      features: body.features,
      cases: body.cases,
      ...(body.out_of_scope ? { out_of_scope: body.out_of_scope } : {}),
      ...(body.visited_routes ? { visited_routes: body.visited_routes } : {}),
      ...(body.route ? { route: body.route } : {}),
    };
    coverageMod.normalizeDesign(designPayload, { strictStructure: true });

    const written = await taskContext.withSession(effectiveSess, () => planMod.write(projectId, designPayload, {
      delivery: body.draft_markdown !== true,
      requirement: body.requirement ?? null,
      strictStructure: true,
      ...(currentRoute ? { visitedRoutes: [currentRoute] } : {}),
    }));
    const activePlaybooks = getDiscoveredPlaybooks(browserSession, written?.visited_routes || null);
    const playbookAudit = activePlaybooks.length > 0 ? evaluatePlaybookCoverage(designPayload, activePlaybooks) : null;
    if (agentId) {
      browserDraft.clearProjectDrafts(projectId, {
        session: browserSession || effectiveSess,
        hostSessionId,
        taskSessionId,
        agentId,
        ...(bindingId ? { bindingId } : {}),
      });
    }
    const stepStatus = attachPlaybookHintToStepStatus(
      await computeDshStepStatus(hostSessionId, projectId, browserSession, agentId),
      playbookAudit,
    );
    return {
      ...written,
      project_id: projectId,
      ...(playbookAudit ? { playbook_audit: playbookAudit } : {}),
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/plans/append', { body: { required: true } }, async ({ request, body }) => {
    const { hostSessionId, agentId, projectId, browserSession, effectiveSess, currentRoute } = resolvePlanRequestScope(
      request,
      body,
      'plan.append',
    );
    if (browserSession && agent.controllerPid(browserSession) !== null) touchBrowserIdleTimer(browserSession);
    const deltaPayload = isRecord(body.plan) ? body.plan : {
      ...(body.features !== undefined ? { features: body.features } : {}),
      ...(body.cases !== undefined ? { cases: body.cases } : {}),
      ...(body.out_of_scope !== undefined ? { out_of_scope: body.out_of_scope } : {}),
      ...(body.visited_routes !== undefined ? { visited_routes: body.visited_routes } : {}),
      ...(body.route !== undefined ? { route: body.route } : {}),
    };

    const appended = await taskContext.withSession(effectiveSess, () => planMod.append(projectId, deltaPayload, {
      delivery: body.draft_markdown !== true,
      requirement: body.requirement ?? null,
      strictStructure: true,
      ...(currentRoute ? { visitedRoutes: [currentRoute] } : {}),
    }));
    if (browserSession) {
      browserDraft.clearDraft(browserSession, { keepContext: true, projectId });
    }
    const activePlaybooks = getDiscoveredPlaybooks(browserSession, appended?.visited_routes || null);
    const mergedDesign = activePlaybooks.length > 0
      ? (await taskContext.withSession(effectiveSess, () => planMod.readSourceDesign(projectId))) || deltaPayload
      : null;
    const playbookAudit = activePlaybooks.length > 0 ? evaluatePlaybookCoverage(mergedDesign, activePlaybooks) : null;
    const stepStatus = attachPlaybookHintToStepStatus(
      await computeDshStepStatus(hostSessionId, projectId, browserSession, agentId),
      playbookAudit,
    );
    return {
      ...appended,
      project_id: projectId,
      ...(playbookAudit ? { playbook_audit: playbookAudit } : {}),
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/cases/delete', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, ({ body, expected_workspace: expectedWorkspace }) => {
    if (!Array.isArray(body.items)) throw new Error('items 必须是包含 project_id、case_id 的数组');
    return deleteSelected(deleteCasesPayload, body.items, expectedWorkspace);
  });

  app.delete('/api/runs/{run_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, ({ request, expected_workspace: expectedWorkspace }) => (
    deleteSelected(deleteRunsPayload, [request.path_params.run_id], expectedWorkspace)
  ));

  app.post('/api/runs/delete', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, ({ body, expected_workspace: expectedWorkspace }) => {
    if (!Array.isArray(body.run_ids)) throw new Error('run_ids 必须是运行标识数组');
    return deleteSelected(deleteRunsPayload, body.run_ids, expectedWorkspace);
  });
}

function registerTaskReportRoutes(app) {
  app.get('/api/task-reports/{report_id}', ({ request }) => taskReports.get(request.path_params.report_id));
  app.post('/api/task-reports/{report_id}/retry', ({ request }) => taskReports.retry(request.path_params.report_id));

  for (const [subpath, format, mediaType] of [
    ['excel', undefined, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['markdown', 'markdown', 'text/markdown; charset=utf-8'],
    ['bugs', 'bugs', 'text/markdown; charset=utf-8'],
  ]) {
    app.get(`/api/task-reports/{report_id}/${subpath}`, ({ request }) => {
      const file = taskReports.download(request.path_params.report_id, format);
      return new FileResponse(file, {
        filename: String(file).split(/[\\/]/).pop(),
        media_type: mediaType,
      });
    });
  }
}

function registerScheduleRoutes(app) {
  app.get('/api/tasks', (request) => (
    dataStore.selectedWorkspace((identity) => {
      if (request.query_params.get('paged') === '1') {
        const paged = scheduler.page(scopeOf(request).projects, {
          offset: Number.parseInt(request.query_params.get('offset', '0'), 10),
          limit: Number.parseInt(request.query_params.get('limit', '50'), 10),
          allItems: request.query_params.get('all') === '1',
        });
        return { ...paged, workspace_identity: identity };
      }
      return scheduler.listAll(scopeOf(request).projects).map((task) => ({ ...task, workspace_identity: identity }));
    })
  ));

  app.get('/api/tasks/{task_id}', ({ request }) => scheduler.get(request.path_params.task_id));

  app.post('/api/tasks', { body: { required: true } }, ({ request, body }) => {
    const spec = { ...body };
    spec.host ??= request.headers.get('x-autoskill-host', 'generic');
    spec.host_session_id ??= identityHeader(request, 'x-autoskill-host-session') || '';
    return { ...scheduler.create(spec), queue_dispatcher: jobs.ensureWorker() };
  });

  app.patch('/api/tasks/{task_id}', { body: { required: true } }, ({ request, body }) => {
    const taskId = request.path_params.task_id;
    const allowedPause = new Set(['enabled', 'expected_revision']);
    if (Object.hasOwn(body, 'enabled') && Object.keys(body).every((k) => allowedPause.has(k))) {
      const result = scheduler.setEnabled(taskId, Boolean(body.enabled), { expectedRevision: body.expected_revision ?? null });
      return { ...result, ...(body.enabled ? { queue_dispatcher: jobs.ensureWorker() } : {}) };
    }
    return { ...scheduler.update(taskId, body), queue_dispatcher: jobs.ensureWorker() };
  });

  app.delete('/api/tasks/{task_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, ({ request, expected_workspace: expectedWorkspace }) => {
    const taskId = request.path_params.task_id;
    dataStore.selectedWorkspace(expectedWorkspace, () => scheduler.deleteTask(taskId));
    return { deleted: taskId };
  });

  app.post('/api/tasks/{task_id}/run', async (request) => {
    const raw = await request.body();
    const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const run = await scheduler.runNow(request.path_params.task_id, { idempotencyKey: body.idempotency_key ?? null });
    if (run.status !== 'Queued' && run.status !== 'awaiting_host') {
      throw new Error(run.reason || '任务没有启动');
    }
    return {
      id: run.id,
      status: run.status,
      queue_dispatcher: jobs.ensureWorker(),
      ...(run.status === 'awaiting_host' ? { delivery: run } : {}),
    };
  });
}

function readerOptions(request) {
  const q = request.query_params;
  return {
    limit: Number.parseInt(q.get('limit', '50'), 10),
    cursor: q.get('cursor'),
    allItems: q.get('all') === '1',
  };
}

function registerContextRoutes(app) {
  app.get('/api/context/{project_id}', ({ request }) => {
    const projectId = request.path_params.project_id;
    const opts = {
      ...readerOptions(request),
      knowledgeLimit: Number.parseInt(request.query_params.get('knowledge_limit', '5'), 10),
      knowledgeCursor: request.query_params.get('knowledge_cursor'),
    };
    return metricsCache.reading((cache) => {
      if (!cache) return contextServiceMod.context(projectId, opts);
      const revRow = database.one('SELECT revision FROM state_revision WHERE id=1');
      const localDir = paths.localPath();
      const version = [
        revRow?.revision ?? 0,
        fileChanges.fileStamp(database.databasePath()),
        fileChanges.fileStamp(join(localDir, 'credentials.json')),
        fileChanges.fileStamp(join(localDir, 'sessions', `${projectId}.json`)),
      ];
      return cache.read(
        ['project.context', version, projectId, opts.limit, opts.cursor, opts.allItems, opts.knowledgeLimit, opts.knowledgeCursor],
        () => contextServiceMod.context(projectId, opts),
        { public: true },
      );
    });
  });

  app.get('/api/case-definitions/{project_id}', ({ request }) => {
    const q = request.query_params;
    return contextServiceMod.cases(request.path_params.project_id, {
      ...readerOptions(request),
      kind: q.get('kind'),
      module: q.get('module'),
      requirement: q.get('requirement'),
      query: q.get('query', ''),
    });
  });

  app.get('/api/case-definitions/{project_id}/{case_id}', ({ request }) => (
    caseEditingMod.get(request.path_params.project_id, request.path_params.case_id)
  ));

  app.get('/api/failure-context/{project_id}', ({ request }) => {
    const q = request.query_params;
    const runId = q.get('run_id');
    const executionAttemptId = q.get('execution_attempt_id');
    const caseId = q.get('case_id');
    if (!runId || !executionAttemptId || !caseId) {
      throw new Error('读取失败上下文需要 run_id、execution_attempt_id 和 case_id');
    }
    return failureContextMod.read(request.path_params.project_id, { runId, executionAttemptId, caseId });
  });

  app.get('/api/projects/{project_id}/knowledge', ({ request }) => {
    const pid = request.path_params.project_id;
    const qp = request.query_params;
    const fileParam = String(qp.get('file', '') || '').trim();
    const tocParam = String(qp.get('toc', '') || '').trim().toLowerCase();
    if (tocParam === '1' || tocParam === 'true') {
      try {
        return knowledgeMod.toc(pid, fileParam || null);
      } catch (error) {
        const msg = error?.message || String(error);
        if (msg.includes('无效') || msg.includes('链接')) throw new HttpException(400, msg);
        throw error;
      }
    }
    if (fileParam) {
      const sectionId = String(qp.get('section_id', '') || '').trim() || null;
      const heading = String(qp.get('heading', '') || '').trim() || null;
      if (sectionId || heading) {
        try {
          return knowledgeMod.readSection(pid, fileParam, sectionId || heading);
        } catch (error) {
          const msg = error?.message || String(error);
          if (msg.includes('不存在') || msg.includes('未在')) throw new HttpException(404, msg);
          if (msg.includes('请提供') || msg.includes('无效') || msg.includes('链接')) throw new HttpException(400, msg);
          throw error;
        }
      }
      const rawOffset = Number.parseInt(qp.get('offset', '0') || '0', 10);
      const rawLength = Number.parseInt(qp.get('length', '4000') || '4000', 10);
      return contextServiceMod.readKnowledge(pid, fileParam, {
        offset: Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0,
        length: Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, 12000) : 4000,
        allItems: qp.get('all') === 'true' || qp.get('all') === '1',
      });
    }
    const qParam = String(qp.get('q', '') || '').trim();
    if (qParam) {
      const rawLim = Number.parseInt(qp.get('limit', '20') || '20', 10);
      return knowledgeMod.search(pid, qParam, {
        limit: Number.isInteger(rawLim) && rawLim > 0 ? Math.min(rawLim, 100) : 20,
      });
    }
    const listing = contextServiceMod.knowledge(pid, {
      ...readerOptions(request),
      query: qp.get('query', ''),
    });
    return {
      ...listing,
      summary: knowledgeSync.summarizeProjectKnowledge(pid),
    };
  });

  app.post('/api/knowledge/upsert', { body: { required: true } }, ({ request, body }) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的知识写入请求');
    }
    const hostSessionId = decodeIdentityHeader(request, 'x-autoskill-host-session') || '';
    const taskSessionId = decodeIdentityHeader(request, 'x-autoskill-session') || '';
    const agentId = decodeIdentityHeader(request, 'x-autoskill-agent-id') || '';
    const bindingId = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
    const fallbackDraft = browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    });
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || '').trim(),
      hostSessionId,
      taskSessionId,
      browserSession: String(body.browser_session || fallbackDraft?.session || ''),
      targetUrl: String(body.url || fallbackDraft?.start_url || ''),
      dshHost: request.headers.get('x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('knowledge.upsert 需要有效的 project_id（或先用 autoskill_browser 打开被测网址绑定项目）');
    return knowledgeSync.upsertAiKnowledgeNote(projectId, body);
  });

  app.get('/api/projects/{project_id}/knowledge-search', {
    query: { q: { type: 'str' }, limit: { type: 'int', default: 50 } },
  }, ({ request, q, limit }) => knowledgeMod.search(request.path_params.project_id, q, { limit }));
}

// Whether the DSH plugin got the compaction choice into the running host; it describes that host, so it is not persisted.
let hostCompactionState = null;

function registerHostRoutes(app) {
  app.post('/api/host/compaction-state', { body: { required: true } }, ({ body }) => {
    hostCompactionState = { ok: body.ok === true, enabled: body.enabled === true, tier: typeof body.tier === 'string' ? body.tier : null,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : null, at: new Date().toISOString() };
    return hostCompactionState;
  });

  app.get('/api/host/deliveries', {
    query: { host: { type: 'str', default: 'dsh' }, offset: { type: 'int', default: 0 }, limit: { type: 'int', default: 50 } },
  }, ({ host, offset, limit }) => scheduler.pendingDeliveries(host, { offset, limit }));

  app.post('/api/host/deliveries/{delivery_id}/claim', { body: { required: true } }, ({ request, body }) => (
    scheduler.claimDelivery(request.path_params.delivery_id, body.owner || '', { leaseSeconds: body.lease_seconds ?? 120 })
  ));

  app.post('/api/host/deliveries/{delivery_id}/ack', { body: { required: true } }, ({ request, body }) => (
    scheduler.ackDelivery(request.path_params.delivery_id, body.token || '', body.receipt || {})
  ));

  app.post('/api/host/deliveries/{delivery_id}/resolve', { body: { required: true } }, ({ request, body }) => (
    scheduler.resolveDelivery(request.path_params.delivery_id, {
      receipt: body.receipt ?? null,
      retry: Boolean(body.retry),
      reason: body.reason || '',
    })
  ));

  app.post('/api/host/deliveries/{delivery_id}/release', { body: { required: true } }, ({ request, body }) => (
    scheduler.releaseDelivery(request.path_params.delivery_id, body.token || '', body.reason || '')
  ));
}

function registerUnknownRoute(app) {
  app.get('/api/{rest:path}', () => {
    throw new HttpException(404, '没有这个接口');
  });
}

export function createApp(port = 8787, { startWorker = true, role = 'dev' } = {}) {
  if (role !== 'dev' && role !== 'center') throw new Error('仪表盘角色需要是 dev 或 center');
  dataStore.ensureInitialized();
  database.init();
  ensureWorkflowRequestsTable();
  const worker = new jobs.Worker();
  const state = { demo_site: null };

  const app = new DashboardApp({
    lifespan: async () => {
      runtimeLog.info('app', 'server.start', { ensureLocal: true, meta: { port, role, version: __version__ } });
      setWarmBrowserPoolEnabled(true);
      await jobs.sweep();
      if (projects.listProjects().some((p) => p.id === demo.PROJECT_ID && p.base_url === demo.DEFAULT_URL)) {
        state.demo_site = await demoSite();
      }
      if (startWorker) {
        worker.start();
        bridge.announce(port);
        queueMicrotask(warmMetrics);
      }
      return async () => {
        if (app.state.state_events) await app.state.state_events.close();
        metricsCache.close(paths.workspace());
        bridge.withdraw();
        await worker.close();
        await closeWarmBrowserPool().catch(() => { /* ignore warm pool shutdown error */ });
        await inventoryMod.closeScannerBrowser().catch(() => { /* ignore scanner shutdown error */ });
        try { agent.closeAllOwnedControllers?.(); } catch { /* ignore */ }
        if (state.demo_site) {
          await new Promise((done) => state.demo_site.close(() => done()));
          state.demo_site = null;
        }
        runtimeLog.info('app', 'server.stop', { meta: { port, role } });
      };
    },
  });
  app.state.role = role;
  app.state.clearRuntimeCaches = () => {
    _discoveredPlaybooksCache.clear();
    pageViews.clear();
    recentNotices.clear();
    replayRetries.clear();
    metricsCache.close(paths.workspace());
  };

  registerHttpHandlers(app, port);
  registerOverviewRoutes(app);
  registerStateEvents(app);
  registerProjectRoutes(app, state);
  registerDownloadRoutes(app);
  registerSettingsRoutes(app);
  registerRuns(app);
  registerDeletionRoutes(app);
  registerTaskReportRoutes(app);
  registerScheduleRoutes(app);
  registerContextRoutes(app);
  registerHostRoutes(app);
  registerHostContext(app);
  registerProjectSettings(app);
  registerSync(app);
  registerExecutionRequests(app);
  registerData(app);
  registerProjectMaterials(app);
  registerCaseFolders(app);
  registerCasePlans(app);
  registerCoverageRoutes(app);
  registerCaseEditing(app);
  registerLoadTesting(app);
  registerDiagnostics(app);
  registerUnknownRoute(app);

  app.state.ui_revision = mountUi(app, join(paths.APP, 'ui'));
  return app;
}

export async function serve(port = null, { role = null, host = null } = {}) {
  const chosenRole = role || process.env.AUTOSKILL_ROLE || 'dev';
  let configuredHost = process.env.AUTOSKILL_HOST;
  if (configuredHost === 'generic' || configuredHost === 'dsh') configuredHost = null;
  const chosenHost = host || configuredHost || (chosenRole === 'center' ? '0.0.0.0' : '127.0.0.1');
  const chosenPort = port !== null && port !== undefined ? port : Number.parseInt(process.env.AUTOSKILL_PORT || '8787', 10);
  if (!Number.isInteger(chosenPort) || chosenPort < 1 || chosenPort > 65535) {
    throw new Error('仪表盘端口需要在 1 到 65535 之间');
  }

  const app = createApp(chosenPort, { role: chosenRole });
  const teardown = await app.lifespan();
  const server = createServer((req, res) => {
    void app.handle(req, res);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen({ port: chosenPort, host: chosenHost, exclusive: true }, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const address = chosenHost.includes(':') ? `[${chosenHost}]` : chosenHost;
  process.stdout.write(`autoSkill 仪表盘：http://${address}:${chosenPort}  （Ctrl+C 停止）\n`);

  setTimeout(() => {
    try {
      metricsCache.reading((cache) => {
        metrics.cases(new metrics.Scope());
        metrics.runs(new metrics.Scope(), { limit: 20, offset: 0 });
        const unpublished = cache
          ? cache.read(['cases.unpublished', null, null], () => candidatePublication.listUnpublished({}), { public: true })
          : [];
        const candProjs = new Set(unpublished.map((c) => c.project_id));
        const list = projects.listProjects().filter((p) => (p.cases?.total > 0) || candProjs.has(p.id));
        for (const p of list) {
          if (cache) cache.read(['folders', p.id], () => caseFolders.listFolders(p.id), { public: true });
        }
      });
    } catch { /* Best-effort warm-up must never crash the dashboard. */ }
  }, 50).unref();

  await new Promise((resolveExit) => {
    let closing = false;
    let pipeTimer = null;

    const shutdown = async () => {
      if (closing) return;
      closing = true;
      if (pipeTimer) clearInterval(pipeTimer);
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      const force = setTimeout(() => {
        server.closeAllConnections?.();
        resolveExit();
      }, 5000);
      force.unref();
      try {
        if (app.state.state_events) await app.state.state_events.close();
        await new Promise((done) => {
          server.close(() => done());
          server.closeIdleConnections?.();
          const drain = setTimeout(() => server.closeAllConnections?.(), 100);
          drain.unref();
        });
        await teardown();
      } finally {
        clearTimeout(force);
        resolveExit();
      }
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    if (process.env.AUTOSKILL_HOST_PIPE === '1') {
      if (process.platform === 'win32') {
        pipeTimer = setInterval(() => {
          if (!checkStdinPipeAlive()) void shutdown();
        }, 250);
        pipeTimer.unref();
      } else {
        process.stdin.resume();
        process.stdin.once('end', () => void shutdown());
        process.stdin.once('close', () => void shutdown());
        process.stdin.on('error', () => void shutdown());
      }
    }
  });
}
