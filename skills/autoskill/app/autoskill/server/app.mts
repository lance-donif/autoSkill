import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import * as bridge from '../bridge.mts';
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import * as candidatePublication from '../candidate-publication.mts';
import { AT_REF_RE, BARE_REF_RE, isNestedRef } from '../core/target-semantics.mts';
import * as dataStore from '../data-store.mts';
import * as database from '../database.mts';
import * as demo from '../demo.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as agent from '../recorder/agent.mts';
import { closeWarmBrowserPool, setWarmBrowserPoolEnabled } from '../replay/playwright-driver.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as telemetry from '../telemetry.mts';
import * as taskContext from '../task-context.mts';
import { checkStdinPipeAlive } from '../win32.mts';
import { register as registerCaseEditing } from './case-editing.mts';
import * as caseFolders from '../case-folders.mts';
import { register as registerCaseFolders } from './case-folders.mts';
import { register as registerCasePlans } from './case-plans.mts';
import { register as registerCoverageRoutes } from './coverage-routes.mts';
import { register as registerData } from './data.mts';
import { register as registerDiagnostics } from './diagnostics.mts';
import { register as registerExecutionRequests } from './execution-requests.mts';
import { register as registerHostContext } from './host-context.mts';
import { DashboardApp, JSONResponse, identityHeader, type Request as HttpRequest, type Response as HttpResponse } from './http.mts';
import * as jobs from './jobs.mts';
import { register as registerLoadTesting } from './load-testing.mts';
import * as metrics from './metrics.mts';
import * as metricsCache from './metrics-cache.mts';
import { register as registerProjectMaterials } from './project-materials.mts';
import { register as registerProjectSettings } from './project-settings.mts';
import { register as registerRuns } from './runs.mts';
import { register as registerStateEvents } from './state-events.mts';
import { register as registerSync } from './sync.mts';
import { mountUi } from './ui-assets.mts';
import { _discoveredPlaybooksCache } from './app-browser-state.mts';
import { asRecord, errMessage, httpOrigin, logHttp, originHost, pageViews, recentNotices, replayRetries, warmMetrics, type JsonRecord, type RouteApp } from './app-common.mts';
import { registerDeletionRoutes } from './app-routes-cases.mts';
import { demoSite, registerContextRoutes, registerDownloadRoutes, registerHostRoutes, registerOverviewRoutes, registerProjectRoutes, registerScheduleRoutes, registerSettingsRoutes, registerTaskReportRoutes, registerUnknownRoute } from './app-routes-core.mts';
import { beginWorkflowReceipt, clearPendingWorkflowReceipt, ensureWorkflowRequestsTable, finalizeWorkflowReceipt, matchWorkflowReceiptAction, type WorkflowReceiptTrack } from './app-workflow.mts';

export { deleteCasesPayload, deleteRunsPayload, scopeOf, page, caseView } from './app-common.mts';
export { demoSite } from './app-routes-core.mts';

// Keep target-semantics imports referenced for contract checks.
void AT_REF_RE;
void BARE_REF_RE;
void isNestedRef;

type GuardRequestLike = HttpRequest;
type GuardResponseLike = HttpResponse;

interface CloseableLike {
  close(): Promise<unknown> | unknown;
}

interface DraftSnapshotLike {
  session?: string;
  agent_id?: string;
  task_session_id?: string;
  last_url?: string;
  start_url?: string;
  project_id?: string;
}

interface ProjectSummaryLike {
  id: string;
  base_url?: string;
  cases?: { total?: number };
}

interface MetricsCacheLike {
  read<T>(key: unknown[], loader: () => T, opts?: { public?: boolean }): T;
}

interface AppStateLike {
  role?: string;
  bridgeToken?: string;
  state_events?: CloseableLike | null;
  clearRuntimeCaches?: () => void;
  ui_revision?: unknown;
}

interface DemoSiteState {
  demo_site: Server | null;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', ...(browserConfig.isManagedLoopbackBlocked() ? [browserConfig.LOOPBACK_IPV4_ALIAS, browserConfig.LOOPBACK_LOCALHOST_ALIAS] : [])]);

function readPackageVersion(): string {
  for (const candidate of [join(paths.SKILL, '..', 'package.json'), join(paths.SKILL, '..', '..', 'package.json'), join(paths.APP, 'package.json')]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, 'utf8'));
      if (asRecord(parsed) && typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch {
      // Try next package manifest.
    }
  }
  return '3.4.15';
}

const __version__ = readPackageVersion();

function extractProjectIdFromPath(reqPath: string): string | null {
  const m = /^\/api\/projects\/([^/]+)/.exec(reqPath);
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function recordHttpTelemetry(
  request: GuardRequestLike,
  reqPath: string,
  status: number,
  started: number,
  startedAt: string,
  outputBytes: number,
  meta: {
    sessionId: string | null;
    hostSessionId: string;
    agentId: string;
    errorCode: string | null;
    errorMsg: string | null;
    exc?: unknown;
  },
): void {
  if (!reqPath.startsWith('/api/') || reqPath === '/api/events') return;
  const contentLengthRaw = request.headers.get('content-length', '') ?? '';
  const contentLength = Number.parseInt(contentLengthRaw, 10);
  const inputBytes = Number.isInteger(contentLength) && contentLength >= 0
    ? contentLength
    : (request._body?.length ?? 0);
  const ok = meta.exc === undefined && status >= 200 && status < 400;
  const failureReason = ok
    ? null
    : (meta.exc !== undefined
        ? meta.exc
        : (meta.errorMsg ?? (status >= 400 ? `HTTP ${status}` : null)));
  telemetry.recordToolTelemetry({
    hop: 'http',
    started_at: startedAt,
    host_session_id: meta.hostSessionId || null,
    task_session_id: meta.sessionId,
    session_id: meta.hostSessionId || meta.sessionId,
    agent_id: meta.agentId || null,
    project_id: extractProjectIdFromPath(reqPath),
    tool: 'http',
    operation: `${request.method} ${reqPath}`,
    action: `${request.method} ${reqPath}`,
    duration_ms: Math.max(0, performance.now() - started),
    input_bytes: inputBytes,
    raw_output_bytes: outputBytes,
    output_bytes: outputBytes,
    http_status: status,
    ok,
    error_code: meta.errorCode,
    failure_reason: failureReason,
  });
}

export function isCenterLocalOnlyPath(trimmedPath: string): boolean {
  return (
    trimmedPath === '/api/bridge'
    || trimmedPath === '/api/browser/raw'
    || trimmedPath === '/api/shares/import'
    || trimmedPath === '/api/shares/upload'
    || trimmedPath === '/api/secrets'
    || trimmedPath.startsWith('/api/secrets/')
    || trimmedPath === '/api/settings'
    || trimmedPath === '/api/diagnostics'
    || trimmedPath.startsWith('/api/diagnostics/')
    || trimmedPath === '/api/system/apply-patch'
    || trimmedPath === '/api/system/patch-status'
    || trimmedPath === '/api/data/import'
    || trimmedPath === '/api/data/export'
    || trimmedPath === '/api/data/exports'
    || trimmedPath.startsWith('/api/data/exports/')
    || trimmedPath === '/api/data/clear'
    || trimmedPath === '/api/data/status'
    || trimmedPath === '/api/sync'
    || trimmedPath.startsWith('/api/sync/')
    || trimmedPath === '/api/host'
    || trimmedPath.startsWith('/api/host/')
    || trimmedPath === '/api/platform-accounts'
    || trimmedPath.startsWith('/api/platform-accounts/')
    || trimmedPath === '/api/platforms'
    || trimmedPath.startsWith('/api/platforms/')
  );
}

function normalizeLocalAddr(addr: unknown): string {
  const raw = String(addr || '').trim().toLowerCase();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function isAllowedCenterHost(reqHost: string, request: GuardRequestLike): boolean {
  const hostLower = reqHost.toLowerCase();
  if (LOCAL_HOSTS.has(hostLower)) return true;

  const configuredAllowed = new Set<string>();
  for (const part of (process.env.AUTOSKILL_ALLOWED_HOSTS || '').split(',')) {
    const clean = part.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (clean) configuredAllowed.add(clean);
  }
  const publicOriginKey = httpOrigin(process.env.AUTOSKILL_PUBLIC_ORIGIN || '');
  if (publicOriginKey) {
    configuredAllowed.add(originHost(publicOriginKey).toLowerCase());
  }
  if (configuredAllowed.size > 0) {
    return configuredAllowed.has(hostLower);
  }

  const configuredBind = (process.env.AUTOSKILL_HOST || '').trim().toLowerCase();
  if (configuredBind && configuredBind !== '0.0.0.0' && configuredBind !== '::' && hostLower === configuredBind) {
    return true;
  }
  const socketLocal = normalizeLocalAddr(request._req?.socket?.localAddress);
  if (socketLocal && socketLocal !== '0.0.0.0' && socketLocal !== '::' && hostLower === socketLocal) {
    return true;
  }
  const clientHost = request.client?.host ?? '';
  const trustProxy = process.env.AUTOSKILL_TRUST_PROXY === '1' || LOCAL_HOSTS.has(clientHost);
  const fwdProto = (request.headers.get('x-forwarded-proto', '') ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  return trustProxy && (fwdProto === 'http' || fwdProto === 'https');
}

function resolveEffectiveScheme(request: GuardRequestLike): string {
  const clientHost = request.client?.host ?? '';
  const trustProxy = process.env.AUTOSKILL_TRUST_PROXY === '1' || LOCAL_HOSTS.has(clientHost);
  const fwdProto = (request.headers.get('x-forwarded-proto', '') ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  if (request.url.scheme === 'https') return 'https';
  if (trustProxy && (fwdProto === 'http' || fwdProto === 'https')) return fwdProto;
  return request.url.scheme;
}

function makeRequestGuardMiddleware(dashboard: DashboardApp, port: number) {
  return async (request: GuardRequestLike, next: () => Promise<GuardResponseLike>): Promise<GuardResponseLike> => {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    const authority = request.headers.get('host', '') ?? '';
    const effectiveScheme = resolveEffectiveScheme(request);
    const requestOrigin = httpOrigin(`${effectiveScheme}://${authority}`);
    if (requestOrigin === null) return new JSONResponse({ detail: '请求地址无效' }, { status_code: 400 });
    const role = (dashboard.state as AppStateLike).role;
    const reqHost = originHost(requestOrigin);
    const reqPath = request.url.path;
    if (role === 'dev' && (!LOCAL_HOSTS.has(reqHost) || (request.client?.host && !LOCAL_HOSTS.has(request.client.host)))) {
      return new JSONResponse({ detail: '仅允许本机访问' }, { status_code: 403 });
    }
    const trimmedPath = reqPath.replace(/\/+$/, '');
    if (role === 'center' && isCenterLocalOnlyPath(trimmedPath)
        && !(LOCAL_HOSTS.has(reqHost) && LOCAL_HOSTS.has(request.client?.host ?? ''))) {
      return new JSONResponse({ detail: '代为执行功能仅允许本机调用' }, { status_code: 403 });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const origin = request.headers.get('origin');
      const originKey = httpOrigin(origin);
      const allowed = role === 'center'
        ? (isAllowedCenterHost(reqHost, request) ? new Set([requestOrigin]) : new Set<string>())
        : new Set([...LOCAL_HOSTS].map((h) => `${effectiveScheme}:${h}:${port}`));
      if ((origin && (!originKey || !allowed.has(originKey))) || request.headers.get('sec-fetch-site') === 'cross-site') {
        return new JSONResponse({ detail: '拒绝跨站请求' }, { status_code: 403 });
      }
      if (role === 'center' && !isAllowedCenterHost(reqHost, request)) {
        return new JSONResponse({ detail: '拒绝不可信 Host 写请求' }, { status_code: 403 });
      }
    }
    let sessionId: string | null = null;
    let guardHostSessionId = '';
    let guardAgentId = '';
    try {
      sessionId = identityHeader(request, 'x-autoskill-session');
      guardHostSessionId = identityHeader(request, 'x-autoskill-host-session') || '';
      guardAgentId = identityHeader(request, 'x-autoskill-agent-id') || '';
    } catch (error: unknown) {
      return new JSONResponse({ detail: errMessage(error), code: 'validation_error' }, { status_code: 400 });
    }

    if (guardAgentId && (guardHostSessionId || sessionId) && reqPath.startsWith('/api/projects/')) {
      const bindingHdr = String(request.headers.get('x-autoskill-workflow-binding') || '').trim();
      const findDraft = browserDraft.findDraftForHostSession as (
        hostSid: string,
        opts: JsonRecord,
      ) => DraftSnapshotLike | null;
      const existingDraft =
        findDraft(guardHostSessionId, {
          taskSessionId: sessionId || '',
          agentId: guardAgentId,
          ...(bindingHdr ? { bindingId: bindingHdr } : {}),
        })
        || (sessionId
          ? findDraft(guardHostSessionId, { taskSessionId: sessionId })
          : null);
      if (existingDraft?.session && (!existingDraft.agent_id || existingDraft.agent_id === guardAgentId)) {
        const draftNs = browserDraft as Record<string, unknown>;
        if (typeof draftNs.recordDraftMetadata === 'function') {
          (draftNs.recordDraftMetadata as (session: string, meta: JsonRecord) => void)(existingDraft.session, {
            hostSessionId: guardHostSessionId,
            taskSessionId: sessionId || existingDraft.task_session_id || '',
            agentId: guardAgentId,
            ...(bindingHdr ? { bindingId: bindingHdr } : {}),
          });
        } else if (typeof draftNs.updateSnapshot === 'function') {
          (draftNs.updateSnapshot as (session: string, meta: JsonRecord) => void)(existingDraft.session, {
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

    let receiptTrack: WorkflowReceiptTrack | null = null;
    const wfAction = guardHostSessionId ? matchWorkflowReceiptAction(request.method, trimmedPath) : null;
    if (wfAction) {
      const preflight = await beginWorkflowReceipt(request, trimmedPath, wfAction, guardHostSessionId, guardAgentId);
      if (preflight.earlyResponse) {
        const earlyStatus = preflight.earlyResponse.status_code;
        logHttp(request.method, reqPath, earlyStatus, started, {
          errorCode: preflight.errorCode ?? null,
          errorMsg: preflight.errorMsg ?? null,
        });
        recordHttpTelemetry(request, trimmedPath || reqPath, earlyStatus, started, startedAt, preflight.earlyResponse.content?.length ?? 0, {
          sessionId,
          hostSessionId: guardHostSessionId,
          agentId: guardAgentId,
          errorCode: preflight.errorCode ?? null,
          errorMsg: preflight.errorMsg ?? null,
        });
        return preflight.earlyResponse;
      }
      receiptTrack = preflight.track;
    }

    let response: GuardResponseLike | null | undefined;
    try {
      const withSessionFn = taskContext.withSession as <T>(sid: string | null, fn: () => Promise<T>) => Promise<T>;
      response = await withSessionFn(sessionId ?? null, () => next());
    } catch (error: unknown) {
      clearPendingWorkflowReceipt(receiptTrack);
      const errCode = typeof request.state.error_code === 'string' ? request.state.error_code : null;
      const errMsg = typeof request.state.error_msg === 'string' ? request.state.error_msg : null;
      logHttp(request.method, reqPath, 500, started, {
        errorCode: errCode,
        errorMsg: errMsg,
        exc: error,
      });
      recordHttpTelemetry(request, trimmedPath || reqPath, 500, started, startedAt, 0, {
        sessionId,
        hostSessionId: guardHostSessionId,
        agentId: guardAgentId,
        errorCode: errCode,
        errorMsg: errMsg,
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

    const resStatus = response?.status_code ?? 200;
    const resCode = typeof request.state.error_code === 'string' ? request.state.error_code : null;
    const resMsg = typeof request.state.error_msg === 'string' ? request.state.error_msg : null;
    logHttp(request.method, reqPath, resStatus, started, {
      errorCode: resCode,
      errorMsg: resMsg,
    });
    recordHttpTelemetry(request, trimmedPath || reqPath, resStatus, started, startedAt, response?.content?.length ?? 0, {
      sessionId,
      hostSessionId: guardHostSessionId,
      agentId: guardAgentId,
      errorCode: resCode,
      errorMsg: resMsg,
    });
    return response;
  };
}

function registerHttpHandlers(app: DashboardApp, port: number): void {
  app.addMiddleware(makeRequestGuardMiddleware(app, port));
  app.addExceptionHandler(Error, (request: GuardRequestLike, error: Error) => {
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    const errObj = asRecord(error) ? error : null;
    const code = typeof errObj?.code === 'string' && errObj.code ? errObj.code : 'validation_error';
    let status = 400;
    const reqPath = request.url.path;
    const structuredRoute = reqPath.startsWith('/api/failure-context/') || reqPath.endsWith('/diagnostic-context') || reqPath.endsWith('/coverage/gaps');
    if (code === 'idempotency_conflict' || (structuredRoute && ['revision_conflict', 'source_revision_conflict', 'cursor_expired'].includes(code))) {
      status = 409;
    } else if (structuredRoute && ['not_found', 'knowledge_not_found'].includes(code)) {
      status = 404;
    }
    const msg = errMessage(error);
    request.state.error_code = code;
    request.state.error_msg = msg.slice(0, 200);
    const payload: JsonRecord = {
      ...(reqPath === '/api/browser/raw' ? { ok: false } : {}),
      detail: msg,
      error: msg,
      code,
      details: errObj?.details ?? {},
    };
    if (error instanceof executionInputs.MissingVariablesError && errObj) {
      payload.missing_variables = errObj.missing_variables;
      payload.by_case = errObj.by_case;
    }
    return new JSONResponse(payload, { status_code: status });
  });
}

export function createApp(port = 8787, { startWorker = true, role = 'dev' }: { startWorker?: boolean; role?: string } = {}): DashboardApp {
  if (role !== 'dev' && role !== 'center') throw new Error('仪表盘角色需要是 dev 或 center');
  dataStore.ensureInitialized();
  database.init();
  ensureWorkflowRequestsTable();
  const worker = new jobs.Worker();
  const state: DemoSiteState = { demo_site: null };

  const app = new DashboardApp({
    lifespan: async () => {
      runtimeLog.info('app', 'server.start', { ensure_local: true, meta: { port, role, version: __version__ } });
      setWarmBrowserPoolEnabled(true);
      await jobs.sweep();
      const projList = projects.listProjects() as unknown as ProjectSummaryLike[];
      if (projList.some((p) => p.id === demo.PROJECT_ID && p.base_url === demo.DEFAULT_URL)) {
        state.demo_site = (await demoSite()) as Server;
      }
      if (startWorker) {
        worker.start();
        bridge.announce(port, { token: (app.state as { bridgeToken?: string }).bridgeToken });
        queueMicrotask(warmMetrics);
      }
      return async () => {
        const appState = app.state as AppStateLike;
        if (appState.state_events) await appState.state_events.close();
        metricsCache.close(paths.workspace());
        bridge.withdraw();
        await worker.close();
        await closeWarmBrowserPool().catch(() => { /* ignore warm pool shutdown error */ });
        await inventoryMod.closeScannerBrowser().catch(() => { /* ignore scanner shutdown error */ });
        try { agent.closeAllOwnedControllers?.(); } catch { /* ignore */ }
        const runningDemo = state.demo_site;
        if (runningDemo) {
          await new Promise<void>((done) => { runningDemo.close(() => done()); });
          state.demo_site = null;
        }
        runtimeLog.info('app', 'server.stop', { meta: { port, role } });
      };
    },
  });
  const appState = app.state as AppStateLike;
  appState.role = role;
  appState.bridgeToken = bridge.createToken();
  appState.clearRuntimeCaches = () => {
    _discoveredPlaybooksCache.clear();
    pageViews.clear();
    recentNotices.clear();
    replayRetries.clear();
    metricsCache.close(paths.workspace());
  };

  registerHttpHandlers(app, port);
  registerOverviewRoutes(app as unknown as RouteApp, __version__);
  registerStateEvents(app);
  registerProjectRoutes(app as unknown as RouteApp, state);
  registerDownloadRoutes(app as unknown as RouteApp);
  registerSettingsRoutes(app as unknown as RouteApp);
  registerRuns(app);
  registerDeletionRoutes(app as unknown as RouteApp);
  registerTaskReportRoutes(app as unknown as RouteApp);
  registerScheduleRoutes(app as unknown as RouteApp);
  registerContextRoutes(app as unknown as RouteApp);
  registerHostRoutes(app as unknown as RouteApp);
  registerHostContext(app as unknown as Parameters<typeof registerHostContext>[0]);
  registerProjectSettings(app as unknown as Parameters<typeof registerProjectSettings>[0]);
  registerSync(app as unknown as Parameters<typeof registerSync>[0]);
  registerExecutionRequests(app as unknown as Parameters<typeof registerExecutionRequests>[0]);
  registerData(app as unknown as Parameters<typeof registerData>[0]);
  registerProjectMaterials(app as unknown as Parameters<typeof registerProjectMaterials>[0]);
  registerCaseFolders(app as unknown as Parameters<typeof registerCaseFolders>[0]);
  registerCasePlans(app as unknown as Parameters<typeof registerCasePlans>[0]);
  registerCoverageRoutes(app as unknown as Parameters<typeof registerCoverageRoutes>[0]);
  registerCaseEditing(app as unknown as Parameters<typeof registerCaseEditing>[0]);
  registerLoadTesting(app as unknown as Parameters<typeof registerLoadTesting>[0]);
  registerDiagnostics(app as unknown as Parameters<typeof registerDiagnostics>[0]);
  registerUnknownRoute(app as unknown as RouteApp);

  appState.ui_revision = mountUi(app, join(paths.APP, 'ui'));
  return app;
}

export async function serve(
  port: number | null = null,
  { role = null, host = null }: { role?: string | null; host?: string | null } = {},
): Promise<void> {
  const chosenRole = role || process.env.AUTOSKILL_ROLE || 'dev';
  let configuredHost: string | null | undefined = process.env.AUTOSKILL_HOST;
  if (configuredHost === 'generic' || configuredHost === 'dsh') configuredHost = null;
  const chosenHost = host || configuredHost || (chosenRole === 'center' ? '0.0.0.0' : '127.0.0.1');
  const chosenPort = port !== null && port !== undefined ? port : Number.parseInt(process.env.AUTOSKILL_PORT || '8787', 10);
  if (!Number.isInteger(chosenPort) || chosenPort < 1 || chosenPort > 65535) {
    throw new Error('仪表盘端口需要在 1 到 65535 之间');
  }

  const app = createApp(chosenPort, { role: chosenRole });
  const lifespanFn = app.lifespan as () => Promise<() => Promise<void>>;
  const teardown = await lifespanFn();
  const server = createServer((req, res) => {
    void app.handle(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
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
      metricsCache.reading((cache: MetricsCacheLike | null | undefined) => {
        metrics.cases(new metrics.Scope());
        metrics.runs(new metrics.Scope(), { limit: 20, offset: 0 });
        const unpublished = cache
          ? cache.read(['cases.unpublished', null, null], () => candidatePublication.listUnpublished({}) as Array<{ project_id?: string }>, { public: true })
          : [];
        const candProjs = new Set(unpublished.map((c) => c.project_id));
        const projList = projects.listProjects() as unknown as ProjectSummaryLike[];
        const list = projList.filter((p) => ((p.cases?.total ?? 0) > 0) || candProjs.has(p.id));
        for (const p of list) {
          if (cache) cache.read(['folders', p.id], () => caseFolders.listFolders(p.id), { public: true });
        }
      });
    } catch { /* Best-effort warm-up must never crash the dashboard. */ }
  }, 50).unref();

  await new Promise<void>((resolveExit) => {
    let closing = false;
    let pipeTimer: NodeJS.Timeout | null = null;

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
        const appState = app.state as AppStateLike;
        if (appState.state_events) await appState.state_events.close();
        await new Promise<void>((done) => {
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
