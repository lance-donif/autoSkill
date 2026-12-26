import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as bridge from '../bridge.mts';
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import * as candidatePublication from '../candidate-publication.mts';
import * as caseEditingMod from '../case-editing.mts';
import * as caseSubmission from '../case-submission.mts';
import * as contextServiceMod from '../context-service.mts';
import * as dataPreferences from '../data-preferences.mts';
import * as dataStore from '../data-store.mts';
import * as database from '../database.mts';
import * as fileChanges from '../file-changes.mts';
import * as demo from '../demo.mts';
import * as failureContextMod from '../failure-context.mts';
import * as knowledgeMod from '../knowledge.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import { canonicalPath, isInside } from '../files.mts';
import * as paths from '../paths.mts';
import * as platformAccounts from '../platform-accounts.mts';
import * as projects from '../projects.mts';
import * as codegen from '../replay/codegen.mts';
import * as ir from '../replay/ir.mts';
import * as postman from '../replay/postman.mts';
import * as reporting from '../reporting.mts';
import * as runner from '../runner.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as secrets from '../secrets.mts';
import * as sessions from '../sessions.mts';
import * as taskReports from '../task-reports.mts';
import * as taskState from '../task-state.mts';
import {
  FileResponse,
  HttpException,
  JSONResponse,
  Response,
  decodeIdentityHeader,
  extractRequestIdentity,
  identityHeader,
    type Request as HttpRequest,
} from './http.mts';
import { etagMatches } from './http-cache.mts';
import * as jobs from './jobs.mts';
import * as metrics from './metrics.mts';
import * as metricsCache from './metrics-cache.mts';
import { sessionSummaryForProject } from './project-settings.mts';
import * as scheduler from './scheduler.mts';
import * as jev from '../jev.mts';
import { executeBrowserRaw } from './app-browser-actions.mts';
import { computeDshStepStatus, resolveOrAutoBindProject } from './app-browser-state.mts';
import { asRecord, caseView, errMessage, httpOrigin, originHost, page, scopeOf, type CaseLike, type JsonRecord, type RouteApp } from './app-common.mts';

const LOCAL_CENTER_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  ...(browserConfig.isManagedLoopbackBlocked()
    ? [browserConfig.LOOPBACK_IPV4_ALIAS, browserConfig.LOOPBACK_LOCALHOST_ALIAS]
    : []),
]);

function isNonLocalCenterRequest(app: RouteApp, request: HttpRequest): boolean {
  if (app.state.role !== 'center') return false;
  const rawHost = request.headers.get('host', '') ?? '';
  const reqOrigin = httpOrigin(`${request.url.scheme}://${rawHost}`);
  const reqHost = reqOrigin ? originHost(reqOrigin) : '';
  const clientHost = request.client?.host ?? '';
  return !(LOCAL_CENTER_HOSTS.has(reqHost) && LOCAL_CENTER_HOSTS.has(clientHost));
}

function stripProjectSecretsValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripProjectSecretsValue(item));
  if (!asRecord(value)) return value;
  const out: JsonRecord = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'password' || k === 'credentials') continue;
    out[k] = stripProjectSecretsValue(v);
  }
  return out;
}

export function validateSafeDeliveryDir(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new HttpException(400, 'delivery_dir 无效');
  }
  const expanded = paths.expandHome(raw);
  const candidate = canonicalPath(resolve(paths.workspace(), expanded));
  const allowedRoots = [canonicalPath(paths.workspace()), canonicalPath(paths.localPath())];
  if (!allowedRoots.some((rootDir) => isInside(rootDir, candidate))) {
    throw new HttpException(400, 'delivery_dir 越界：必须位于当前工作区内');
  }
  return candidate;
}

interface DemoSiteStateLike {
  demo_site: unknown;
}

interface StatusProbeCache {
  key: string;
  expiresAt: number;
  browser: { using?: unknown; [k: string]: unknown } | null;
  recorder: boolean;
  bundled: boolean;
}

interface MetricsCacheReader {
  read<T>(key: unknown[], loader: () => T, opts?: { public?: boolean }): T;
}

interface BodyCtx {
  request: HttpRequest;
  body: JsonRecord;
}

interface ReqCtx {
  request: HttpRequest;
}

interface RouteQuery {
  request: HttpRequest;
  body: JsonRecord;
  tz: number;
  current: boolean;
  status: string | null;
  trigger: string | null;
  exclude_load: boolean;
  kind: string | null;
  added: boolean;
  include_candidates: boolean;
  environment_id: string | null;
  account_id: string | null;
  part: string;
  engine: string;
  expected_workspace: string | null;
  q: string;
  limit: number;
  offset: number;
  host: string;
}

function pathParam(request: HttpRequest, key: string): string {
  const params = request.path_params as Record<string, string | undefined>;
  return params[key] ?? '';
}

function qGet(request: HttpRequest, key: string, fallback = ''): string {
  return request.query_params.get(key, fallback) ?? fallback;
}

function asSelectedWorkspace<T>(fn: (identity: unknown) => T): T {
  const sel = dataStore.selectedWorkspace as (arg: unknown, maybeFn?: () => T) => T;
  return sel(fn);
}

function asSelectedWorkspaceWithExpected<T>(expected: string | null, fn: () => T): T {
  const sel = dataStore.selectedWorkspace as (arg: string | null, cb: () => T) => T;
  return sel(expected, fn);
}

export async function demoSite(port = 8790): Promise<unknown> {
  let ticketDesk: { makeServer(p: number): Promise<unknown> };
  try {
    ticketDesk = (await import(pathToFileURL(join(paths.SKILL, 'examples', 'ticket-desk', 'server.mjs')).href)) as {
      makeServer(p: number): Promise<unknown>;
    };
  } catch (error: unknown) {
    runtimeLog.error('app', 'demo_site.import_failed', { exc: error as Error });
    throw error;
  }
  try {
    return await ticketDesk.makeServer(port);
  } catch (error: unknown) {
    const errObj = asRecord(error) ? error : null;
    if (errObj?.code === 'EADDRINUSE' || errObj?.code === 'EACCES') {
      runtimeLog.warn('app', 'demo_site.port_busy', { port, err: errMessage(error) });
      return null;
    }
    runtimeLog.error('app', 'demo_site.start_failed', { port, exc: error as Error });
    throw error;
  }
}

export let _statusProbeCache: StatusProbeCache = { key: '', expiresAt: 0, browser: null, recorder: false, bundled: false };

export function registerOverviewRoutes(app: RouteApp, version: string): void {
  app.get('/api/status', () => {
    const now = Date.now();
    const cacheKey = `${paths.workspace()}\0${process.env.AUTOSKILL_CHROMIUM || ''}\0${process.env.AUTOSKILL_BROWSER || ''}`;
    if (_statusProbeCache.key !== cacheKey || now >= _statusProbeCache.expiresAt) {
      const probedBrowser = browserConfig.browserInfo() as { using?: unknown; [k: string]: unknown } | null;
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
      version,
      ui_revision: app.state.ui_revision,
      projects: projects.countProjects(),
      runtime: {
        bundled,
        chrome: Boolean(browser?.using),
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

  app.get('/api/state-revision', (request: HttpRequest) => {
    const [revision, sequence] = taskState.revisionSnapshot();
    const headers = { ETag: `"${String(revision)}"`, 'X-AutoSkill-State-Sequence': String(sequence) };
    if (etagMatches(request.headers.get('if-none-match', '') ?? '', headers.ETag)) {
      return new Response(Buffer.alloc(0), { status_code: 304, headers });
    }
    return new JSONResponse({ revision }, { headers });
  });

  app.post('/api/bridge', { body: { required: true } }, async ({ request, body }: BodyCtx) => {
    if (!bridge.enabled()) throw new HttpException(403, '后台服务关闭了代为执行功能');
    if (request.headers.get('x-autoskill-bridge') !== '1' || request.headers.get('origin')) {
      throw new HttpException(403, '只接受 autoskill 命令行的请求');
    }
    const bridgeToken = request.headers.get('x-autoskill-bridge-token');
    if (!bridgeToken) {
      throw new HttpException(401, '缺少 bridge 鉴权令牌');
    }
    const expectedToken = (app.state as { bridgeToken?: string } | undefined)?.bridgeToken ?? null;
    if (!bridge.verifyToken(bridgeToken, expectedToken)) {
      throw new HttpException(403, 'bridge 鉴权令牌无效');
    }
    const argv = body.argv;
    if (!Array.isArray(argv) || !argv.length || !argv.every((a): a is string => typeof a === 'string')) {
      throw new Error('argv 无效');
    }
    const execBridge = bridge.execute as (...args: unknown[]) => Promise<unknown>;
    return await execBridge(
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

  app.post('/api/browser/raw', { body: { required: true } }, async ({ request, body }: BodyCtx) => {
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

  app.get('/api/summary', { query: { tz: { type: 'int', default: 480 } } }, ({ request, tz }: Pick<RouteQuery, 'request' | 'tz'>) => (
    metrics.summary(scopeOf(request), tz)
  ));

  app.get('/api/dashboard', {
    query: { tz: { type: 'int', default: 480 }, current: { type: 'bool', default: false } },
  }, ({ request, tz, current }: Pick<RouteQuery, 'request' | 'tz' | 'current'>) => {
    const [limit] = page(request, 6);
    return asSelectedWorkspace((identity) => {
      const dash = metrics.dashboard(scopeOf(request), tz, { currentOnly: current, limit }) as {
        recent: JsonRecord;
        [k: string]: unknown;
      };
      dash.recent.workspace_identity = identity;
      return dash;
    });
  });

  app.get('/api/results', {
    query: { status: { type: 'str', default: null }, current: { type: 'bool', default: false } },
  }, ({ request, status, current }: Pick<RouteQuery, 'request' | 'status' | 'current'>) => {
    const [limit, offset] = page(request);
    return metrics.results(scopeOf(request), { status: status ?? undefined, currentOnly: current, limit, offset });
  });

  app.get('/api/runs', {
    query: {
      trigger: { type: 'str', default: null },
      status: { type: 'str', default: null },
      exclude_load: { type: 'bool', default: false },
    },
  }, ({ request, trigger, status, exclude_load: excludeLoad }: Pick<RouteQuery, 'request' | 'trigger' | 'status' | 'exclude_load'>) => {
    const [limit, offset] = page(request);
    return asSelectedWorkspace((identity) => ({
      ...metrics.runs(scopeOf(request), { trigger: trigger ?? undefined, status: status ?? undefined, limit, offset, excludeLoad }),
      workspace_identity: identity,
    }));
  });

  app.get('/api/cases', {
    query: {
      kind: { type: 'str', default: null },
      added: { type: 'bool', default: false },
      include_candidates: { type: 'bool', default: false },
    },
  }, ({ request, kind, added, include_candidates: includeCandidates }: Pick<RouteQuery, 'request' | 'kind' | 'added' | 'include_candidates'>) => (
    asSelectedWorkspace((identity) => {
      const sc = scopeOf(request);
      const base = metrics.cases(sc, kind ?? undefined, added);
      const out: JsonRecord = { ...base, workspace_identity: identity };
      if (includeCandidates) {
        const candIds = sc.projects.length ? sc.projects : null;
        const listUnpub = candidatePublication.listUnpublished as (opts: JsonRecord) => unknown;
        out.candidates = metricsCache.reading((cache: MetricsCacheReader | null | undefined) => (
          cache
            ? cache.read(['cases.unpublished', candIds, kind], () => listUnpub({
                projectIds: candIds,
                kind,
              }), { public: true })
            : listUnpub({ projectIds: candIds, kind })
        ));
      }
      return out;
    })
  ));
}

export function registerProjectRoutes(app: RouteApp, state: DemoSiteStateLike): void {
  app.get('/api/projects', () => projects.listProjects());

  app.post('/api/projects', { body: { required: true } }, ({ body }: Pick<BodyCtx, 'body'>) => (
    projects.createProject(String(body.name || ''), String(body.url || ''), String(body.category || ''))
  ));

  app.post('/api/demo', async () => {
    state.demo_site = state.demo_site || (await demoSite());
    return demo.install();
  });

  app.get('/api/projects/{project_id}', ({ request }: ReqCtx) => {
    const projectId = pathParam(request, 'project_id');
    const nonLocalCenter = isNonLocalCenterRequest(app, request);
    const getProjFn = projects.getProject as (pid: string, opts?: JsonRecord) => JsonRecord;
    const info = getProjFn(projectId, { includePassword: !nonLocalCenter, includeShared: true });
    info.session = sessionSummaryForProject(projectId, info as unknown as Parameters<typeof sessionSummaryForProject>[1]);
    if (nonLocalCenter) {
      return stripProjectSecretsValue(info) as JsonRecord;
    }
    info.credentials = projects.credentials(projectId);
    return info;
  });

  app.put('/api/projects/{project_id}', ({ request }: ReqCtx) => {
    if (isNonLocalCenterRequest(app, request)) {
      throw new HttpException(403, 'Center 非本机请求禁止修改项目');
    }
    throw new HttpException(405, '不支持的方法');
  });

  app.delete('/api/projects/{project_id}', ({ request }: ReqCtx) => {
    if (isNonLocalCenterRequest(app, request)) {
      throw new HttpException(403, 'Center 非本机请求禁止删除项目');
    }
    throw new HttpException(405, '不支持的方法');
  });

  app.patch('/api/projects/{project_id}', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    if (isNonLocalCenterRequest(app, request)) {
      throw new HttpException(403, 'Center 非本机请求禁止修改项目');
    }
    const fields: JsonRecord = {};
    for (const key of [
      'name', 'category', 'base_url', 'environments', 'active_environment_id', 'active_account_id',
      'allowed_origins', 'approvals', 'timeout_seconds', 'page_load_seconds', 'ignore_https_errors',
      'page_guards',
    ]) {
      if (Object.hasOwn(body, key)) fields[key] = body[key];
    }
    return projects.updateProject(pathParam(request, 'project_id'), fields);
  });

  app.delete('/api/projects/{project_id}/session', {
    query: { environment_id: { type: 'str', default: null }, account_id: { type: 'str', default: null } },
  }, ({ request, environment_id: environmentId, account_id: accountId }: Pick<RouteQuery, 'request' | 'environment_id' | 'account_id'>) => {
    if (isNonLocalCenterRequest(app, request)) {
      throw new HttpException(403, 'Center 非本机请求禁止清除项目会话');
    }
    const projectId = pathParam(request, 'project_id');
    projects.path(projectId);
    const info = projects.getProject(projectId) as {
      environments?: Array<JsonRecord>;
      environment?: JsonRecord;
      account?: JsonRecord;
    };
    const targetEnv: JsonRecord = environmentId !== null
      ? (info.environments || []).find((item) => item.id === environmentId) || {}
      : (info.environment || {});
    const targetAcc: JsonRecord = accountId !== null
      ? (accountId ? ((platformAccounts.getAccount(accountId, { includePassword: false }) as JsonRecord | null) || {}) : {})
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

  app.get('/api/projects/{project_id}/cases/{case_id}', ({ request }: ReqCtx) => {
    const projectId = pathParam(request, 'project_id');
    const caseId = pathParam(request, 'case_id');
    return metricsCache.reading((cache: MetricsCacheReader | null | undefined) => {
      if (!cache) return caseView(projectId, projects.getCase(projectId, caseId) as CaseLike);
      const revRow = database.one('SELECT revision FROM state_revision WHERE id=1') as { revision?: number } | null;
      const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
      return cache.read(
        ['case.view', version, projectId, caseId],
        () => caseView(projectId, projects.getCase(projectId, caseId) as CaseLike),
        { public: true },
      );
    });
  });

  app.post('/api/candidates/delete', { body: { required: true } }, ({ body }: Pick<BodyCtx, 'body'>) => {
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items?.length || !items.every((item): item is { candidate_id: string; case_id: string } => asRecord(item) && typeof item.candidate_id === 'string' && typeof item.case_id === 'string')) {
      throw new HttpException(400, 'items 需要 [{candidate_id, case_id}]');
    }
    return candidatePublication.discardCases(items);
  });

  app.get('/api/candidates/{candidate_id}/cases/{case_id}', ({ request }: ReqCtx) => {
    const candidateId = pathParam(request, 'candidate_id');
    const caseId = pathParam(request, 'case_id');
    let found: {
      project_id: string;
      case_obj: CaseLike;
      candidate_id: string;
      candidate_status?: string;
      unpublished_reason?: string;
      last_run_id?: string;
      last_run_at?: string;
    };
    try {
      found = candidatePublication.getCandidateCase(candidateId, caseId) as typeof found;
    } catch (error: unknown) {
      throw new HttpException(404, errMessage(error));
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

  app.post('/api/projects/{project_id}/cases/submit', { body: { required: true } }, async ({ request, body }: BodyCtx) => {
    const projectId = pathParam(request, 'project_id');
    const rawWait = body.wait_seconds ?? body.wait ?? null;
    const waitSeconds = body.wait !== false && rawWait !== null && Number(rawWait) > 0
      ? Number(rawWait)
      : (body.wait === true ? 180 : null);
    const submitFn = caseSubmission.submit as (pid: string, payload: unknown, opts: JsonRecord) => Promise<unknown>;
    return await submitFn(projectId, Object.hasOwn(body, 'case') ? body.case : body, {
      planCase: body.plan ?? null,
      updateCaseId: body.update ?? null,
      updateExpected: Boolean(body.update_expected),
      headed: body.headed ?? null,
      waitSeconds,
      allowInProcessFallback: true,
    });
  });
}

export function registerDownloadRoutes(app: RouteApp): void {
  app.get('/api/projects/{project_id}/postman', {
    query: { part: { type: 'str', default: 'collection' } },
  }, ({ request, part }: Pick<RouteQuery, 'request' | 'part'>) => {
    const projectId = pathParam(request, 'project_id');
    const projCases = projects.cases(projectId) as CaseLike[];
    const casesMap: Record<string, CaseLike> = Object.fromEntries(projCases.map((c) => [String(c.id ?? ''), c]));
    const apiIds = Object.entries(casesMap).filter(([, c]) => c.kind === 'api').map(([cid]) => cid);
    if (!apiIds.length) throw new Error('项目里还没有接口用例');
    const ordered = (runner.buildPlan(apiIds, casesMap as unknown as Parameters<typeof runner.buildPlan>[1]) as Array<[string, ...unknown[]]>)
      .map(([cid]) => casesMap[cid])
      .filter((c): c is CaseLike => Boolean(c && c.kind === 'api'));
    const info = projects.getProject(projectId) as { name?: string; base_url?: string };
    const [collection, environment] = postman.exportPostman(info.name ?? '', ordered as unknown as Parameters<typeof postman.exportPostman>[1], info.base_url ?? '') as [unknown, unknown];
    const chosen = part === 'environment' ? environment : collection;
    const name = `${projectId}.postman_${part === 'environment' ? 'environment' : 'collection'}.json`;
    return new Response(JSON.stringify(chosen, null, 2), {
      media_type: 'application/json',
      headers: { 'Content-Disposition': `attachment; filename="${name}"` },
    });
  });

  app.get('/api/projects/{project_id}/cases/{case_id}/script', {
    query: { engine: { type: 'str', default: 'playwright' } },
  }, ({ request, engine }: Pick<RouteQuery, 'request' | 'engine'>) => {
    const projectId = pathParam(request, 'project_id');
    const caseId = pathParam(request, 'case_id');
    if (!codegen.EXPORT_ENGINES.includes(engine)) throw new Error('引擎只能是 playwright 或 selenium');
    const projCases = projects.cases(projectId) as CaseLike[];
    const casesMap: Record<string, CaseLike> = Object.fromEntries(projCases.map((c) => [String(c.id ?? ''), c]));
    const targetCase = casesMap[caseId];
    if (targetCase?.kind !== 'ui' || !ir.is_replayable(targetCase)) {
      throw new Error('这条用例没有可导出的页面步骤');
    }
    const chain = (runner.buildPlan([caseId], casesMap as unknown as Parameters<typeof runner.buildPlan>[1]) as Array<[string, ...unknown[]]>)
      .map(([cid]) => casesMap[cid])
      .filter((c): c is CaseLike => Boolean(c && c.kind === 'ui'));
    const cfg = projects.config(projectId) as { base_url?: string };
    const source = codegen.script(chain as unknown as Parameters<typeof codegen.script>[0], cfg.base_url ?? '', engine);
    return new Response(source, {
      media_type: 'text/javascript; charset=utf-8',
      headers: { 'Content-Disposition': `attachment; filename="${caseId.toLowerCase()}_${engine}.mjs"` },
    });
  });

  app.get('/api/projects/{project_id}/report', {
    query: { part: { type: 'str', default: 'excel' } },
  }, ({ request, part }: Pick<RouteQuery, 'request' | 'part'>) => {
    const built = reporting.build(pathParam(request, 'project_id')) as unknown as Record<string, string>;
    const file = built[part === 'markdown' ? 'markdown' : (part === 'bugs' ? 'bugs' : 'excel')] ?? '';
    return new FileResponse(file, { filename: file.split(/[\\/]/).pop() });
  });

  app.post('/api/projects/{project_id}/report', async ({ request }: ReqCtx) => {
    if (isNonLocalCenterRequest(app, request)) {
      throw new HttpException(403, 'Center 非本机请求禁止生成或写出报告');
    }
    const rawBody = await request.body();
    const parsed: unknown = rawBody.length && rawBody.toString('utf8').trim() ? await request.json() : {};
    const body = asRecord(parsed) ? parsed : {};
    const deliveryDir = validateSafeDeliveryDir(body.delivery_dir);
    const projectId = pathParam(request, 'project_id');
    const verifyFn = caseSubmission.verifyPending as (pid: string, opts: JsonRecord) => Promise<{ run_ids?: string[] } | null>;
    const verification = body.verify !== false
      ? await verifyFn(projectId, {
        headed: body.headed ?? null,
        waitSeconds: Number(body.wait_seconds ?? 300),
        allowInProcessFallback: true,
      })
      : null;
    const forProjectFn = taskReports.forProject as (pid: string, opts: JsonRecord) => Promise<{ delivery?: unknown; [k: string]: unknown }>;
    const report = await forProjectFn(projectId, {
      requirement: body.requirement ?? null,
      deliveryDir,
      verificationRunIds: verification?.run_ids ?? [],
    });
    return { ok: true, project_id: projectId, verification, report, delivery: report.delivery ?? null };
  });
}

export function registerSettingsRoutes(app: RouteApp): void {
  app.put('/api/secrets/{name}', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const name = pathParam(request, 'name');
    const value = body.value;
    if (typeof value !== 'string' || !value) throw new Error('请填写凭据内容');
    secrets.setSecret(name, value);
    return { saved: name };
  });

  const publicSettings = (settings: JsonRecord) => {
    const jevRaw = asRecord(settings.jev) ? settings.jev : {};
    const { api_key, ...jevSettings } = jevRaw;
    return { ...settings, jev: { ...jevSettings, configured: Boolean(api_key) } };
  };
  app.get('/api/settings', () => ({ ...publicSettings(dataPreferences.read() as JsonRecord), dsh_compaction_state: hostCompactionState, jev_state: { ...jev.status(), available: jev.available() } }));
  app.put('/api/settings', { body: { required: true } }, ({ body }: Pick<BodyCtx, 'body'>) => ({ ...publicSettings(dataPreferences.update(body) as JsonRecord), dsh_compaction_state: hostCompactionState, jev_state: { ...jev.status(), available: jev.available() } }));
}

export function registerTaskReportRoutes(app: RouteApp): void {
  app.get('/api/task-reports/{report_id}', ({ request }: ReqCtx) => taskReports.get(pathParam(request, 'report_id')));
  app.post('/api/task-reports/{report_id}/retry', ({ request }: ReqCtx) => taskReports.retry(pathParam(request, 'report_id')));

  const reportKinds: ReadonlyArray<readonly [string, string | undefined, string]> = [
    ['excel', undefined, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['markdown', 'markdown', 'text/markdown; charset=utf-8'],
    ['bugs', 'bugs', 'text/markdown; charset=utf-8'],
  ];
  for (const [subpath, format, mediaType] of reportKinds) {
    app.get(`/api/task-reports/{report_id}/${subpath}`, ({ request }: ReqCtx) => {
      const file = taskReports.download(pathParam(request, 'report_id'), format as Parameters<typeof taskReports.download>[1]);
      return new FileResponse(String(file), {
        filename: String(file).split(/[\\/]/).pop(),
        media_type: mediaType,
      });
    });
  }
}

export function registerScheduleRoutes(app: RouteApp): void {
  app.get('/api/tasks', (request: HttpRequest) => (
    asSelectedWorkspace((identity) => {
      if (request.query_params.get('paged') === '1') {
        const paged = scheduler.page(scopeOf(request).projects, {
          offset: Number.parseInt(qGet(request, 'offset', '0'), 10),
          limit: Number.parseInt(qGet(request, 'limit', '50'), 10),
          allItems: request.query_params.get('all') === '1',
        }) as JsonRecord;
        return { ...paged, workspace_identity: identity };
      }
      const tasks = scheduler.listAll(scopeOf(request).projects) as JsonRecord[];
      return tasks.map((task) => ({ ...task, workspace_identity: identity }));
    })
  ));

  app.get('/api/tasks/{task_id}', ({ request }: ReqCtx) => scheduler.get(pathParam(request, 'task_id')));

  app.post('/api/tasks', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const spec: JsonRecord = { ...body };
    spec.host ??= request.headers.get('x-autoskill-host', 'generic');
    spec.host_session_id ??= identityHeader(request, 'x-autoskill-host-session') || '';
    return { ...(scheduler.create(spec) as JsonRecord), queue_dispatcher: jobs.ensureWorker() };
  });

  app.patch('/api/tasks/{task_id}', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const taskId = pathParam(request, 'task_id');
    const allowedPause = new Set(['enabled', 'expected_revision']);
    if (Object.hasOwn(body, 'enabled') && Object.keys(body).every((k) => allowedPause.has(k))) {
      const setEnabledFn = scheduler.setEnabled as (id: string, en: boolean, opts: JsonRecord) => JsonRecord;
      const result = setEnabledFn(taskId, Boolean(body.enabled), { expectedRevision: body.expected_revision ?? null });
      return { ...result, ...(body.enabled ? { queue_dispatcher: jobs.ensureWorker() } : {}) };
    }
    return { ...(scheduler.update(taskId, body) as JsonRecord), queue_dispatcher: jobs.ensureWorker() };
  });

  app.delete('/api/tasks/{task_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, ({ request, expected_workspace: expectedWorkspace }: Pick<RouteQuery, 'request' | 'expected_workspace'>) => {
    const taskId = pathParam(request, 'task_id');
    asSelectedWorkspaceWithExpected(expectedWorkspace, () => scheduler.deleteTask(taskId));
    return { deleted: taskId };
  });

  app.post('/api/tasks/{task_id}/run', async (request: HttpRequest) => {
    const raw = await request.body();
    const parsed: unknown = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    const body = asRecord(parsed) ? parsed : {};
    const runNowFn = scheduler.runNow as (id: string, opts: JsonRecord) => Promise<{ id?: string; status?: string; reason?: string; [k: string]: unknown }>;
    const run = await runNowFn(pathParam(request, 'task_id'), { idempotencyKey: body.idempotency_key ?? null });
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

export function readerOptions(request: HttpRequest): { limit: number; cursor: string | null; allItems: boolean } {
  const q = request.query_params;
  return {
    limit: Number.parseInt(q.get('limit', '50') ?? '50', 10),
    cursor: q.get('cursor'),
    allItems: q.get('all') === '1',
  };
}

export function registerContextRoutes(app: RouteApp): void {
  app.get('/api/context/{project_id}', ({ request }: ReqCtx) => {
    const projectId = pathParam(request, 'project_id');
    const opts = {
      ...readerOptions(request),
      knowledgeLimit: (() => {
        const raw = Number.parseInt(qGet(request, 'knowledge_limit', '5'), 10);
        return Math.max(1, Math.min(50, Number.isFinite(raw) ? raw : 5));
      })(),
      knowledgeCursor: request.query_params.get('knowledge_cursor'),
    };
    const contextFn = contextServiceMod.context as (pid: string, o: JsonRecord) => unknown;
    return metricsCache.reading((cache: MetricsCacheReader | null | undefined) => {
      if (!cache) return contextFn(projectId, opts);
      const revRow = database.one('SELECT revision FROM state_revision WHERE id=1') as { revision?: number } | null;
      const localDir = paths.localPath();
      const version = [
        revRow?.revision ?? 0,
        fileChanges.fileStamp(database.databasePath()),
        fileChanges.fileStamp(join(localDir, 'credentials.json')),
        fileChanges.fileStamp(join(localDir, 'sessions', `${projectId}.json`)),
      ];
      return cache.read(
        ['project.context', version, projectId, opts.limit, opts.cursor, opts.allItems, opts.knowledgeLimit, opts.knowledgeCursor],
        () => contextFn(projectId, opts),
        { public: true },
      );
    });
  });

  app.get('/api/case-definitions/{project_id}', ({ request }: ReqCtx) => {
    const q = request.query_params;
    const casesFn = contextServiceMod.cases as (pid: string, o: JsonRecord) => unknown;
    return casesFn(pathParam(request, 'project_id'), {
      ...readerOptions(request),
      kind: q.get('kind'),
      module: q.get('module'),
      requirement: q.get('requirement'),
      query: q.get('query', ''),
    });
  });

  app.get('/api/case-definitions/{project_id}/{case_id}', ({ request }: ReqCtx) => (
    caseEditingMod.get(pathParam(request, 'project_id'), pathParam(request, 'case_id'))
  ));

  app.get('/api/failure-context/{project_id}', ({ request }: ReqCtx) => {
    const q = request.query_params;
    const runId = q.get('run_id');
    const executionAttemptId = q.get('execution_attempt_id');
    const caseId = q.get('case_id');
    if (!runId || !executionAttemptId || !caseId) {
      throw new Error('读取失败上下文需要 run_id、execution_attempt_id 和 case_id');
    }
    return failureContextMod.read(pathParam(request, 'project_id'), { runId, executionAttemptId, caseId });
  });

  app.get('/api/projects/{project_id}/knowledge', ({ request }: ReqCtx) => {
    const pid = pathParam(request, 'project_id');
    const qp = request.query_params;
    const fileParam = String(qp.get('file', '') || '').trim();
    const tocParam = String(qp.get('toc', '') || '').trim().toLowerCase();
    if (tocParam === '1' || tocParam === 'true') {
      try {
        const tocFn = knowledgeMod.toc as (projectId: string, file: string | null) => unknown;
        return tocFn(pid, fileParam || null);
      } catch (error: unknown) {
        const msg = errMessage(error);
        if (msg.includes('无效') || msg.includes('链接')) throw new HttpException(400, msg);
        throw error;
      }
    }
    if (fileParam) {
      const sectionId = String(qp.get('section_id', '') || '').trim() || null;
      const heading = String(qp.get('heading', '') || '').trim() || null;
      if (sectionId || heading) {
        try {
          const readSectionFn = knowledgeMod.readSection as (projectId: string, file: string, sec: string | null) => unknown;
          return readSectionFn(pid, fileParam, sectionId || heading);
        } catch (error: unknown) {
          const msg = errMessage(error);
          if (msg.includes('不存在') || msg.includes('未在')) throw new HttpException(404, msg);
          if (msg.includes('请提供') || msg.includes('无效') || msg.includes('链接')) throw new HttpException(400, msg);
          throw error;
        }
      }
      const rawOffset = Number.parseInt(qGet(request, 'offset', '0'), 10);
      const rawLength = Number.parseInt(qGet(request, 'length', '4000'), 10);
      return contextServiceMod.readKnowledge(pid, fileParam, {
        offset: Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0,
        length: Number.isInteger(rawLength) && rawLength > 0 ? Math.min(rawLength, 12000) : 4000,
        allItems: qp.get('all') === 'true' || qp.get('all') === '1',
      });
    }
    const qParam = String(qp.get('q', '') || '').trim();
    if (qParam) {
      const rawLim = Number.parseInt(qGet(request, 'limit', '20'), 10);
      return knowledgeMod.search(pid, qParam, {
        limit: Number.isInteger(rawLim) && rawLim > 0 ? Math.min(rawLim, 100) : 20,
      });
    }
    const listing = (contextServiceMod.knowledge as (p: string, o: JsonRecord) => unknown)(pid, {
      ...readerOptions(request),
      query: qp.get('query', '') ?? '',
    }) as JsonRecord;
    return {
      ...listing,
      summary: knowledgeSync.summarizeProjectKnowledge(pid),
    };
  });

  app.post('/api/knowledge/upsert', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
    if (!isTrusted || request.headers.get('origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的知识写入请求');
    }
    const { hostSessionId, taskSessionId, agentId, bindingId } = extractRequestIdentity(request) as {
      hostSessionId: string;
      taskSessionId: string;
      agentId: string;
      bindingId: string;
    };
    const findDraftFn = browserDraft.findDraftForHostSession as (h: string, o: JsonRecord) => { session?: string; start_url?: string } | null;
    const fallbackDraft = findDraftFn(hostSessionId, {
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
  }, ({ request, q, limit }: Pick<RouteQuery, 'request' | 'q' | 'limit'>) => knowledgeMod.search(pathParam(request, 'project_id'), q, { limit: Math.max(1, Math.min(100, limit)) }));
}

// Whether the DSH plugin got the compaction choice into the running host; it describes that host, so it is not persisted.
export let hostCompactionState: JsonRecord | null = null;

export function registerHostRoutes(app: RouteApp): void {
  app.post('/api/host/compaction-state', { body: { required: true } }, ({ body }: Pick<BodyCtx, 'body'>) => {
    hostCompactionState = {
      ok: body.ok === true,
      enabled: body.enabled === true,
      tier: typeof body.tier === 'string' ? body.tier : null,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : null,
      at: new Date().toISOString(),
    };
    return hostCompactionState;
  });

  app.get('/api/host/deliveries', {
    query: { host: { type: 'str', default: 'dsh' }, offset: { type: 'int', default: 0 }, limit: { type: 'int', default: 50 } },
  }, ({ host, offset, limit }: Pick<RouteQuery, 'host' | 'offset' | 'limit'>) => scheduler.pendingDeliveries(host, { offset, limit: Math.max(1, Math.min(200, limit)) }));

  app.post('/api/host/deliveries/{delivery_id}/claim', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const claimFn = scheduler.claimDelivery as (id: string, owner: string, opts: JsonRecord) => unknown;
    return claimFn(pathParam(request, 'delivery_id'), String(body.owner || ''), { leaseSeconds: body.lease_seconds ?? 120 });
  });

  app.post('/api/host/deliveries/{delivery_id}/ack', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const ackFn = scheduler.ackDelivery as (id: string, token: string, receipt: unknown) => unknown;
    return ackFn(pathParam(request, 'delivery_id'), String(body.token || ''), body.receipt || {});
  });

  app.post('/api/host/deliveries/{delivery_id}/resolve', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const resolveFn = scheduler.resolveDelivery as (id: string, opts: JsonRecord) => unknown;
    return resolveFn(pathParam(request, 'delivery_id'), {
      receipt: body.receipt ?? null,
      retry: Boolean(body.retry),
      reason: body.reason || '',
    });
  });

  app.post('/api/host/deliveries/{delivery_id}/release', { body: { required: true } }, ({ request, body }: BodyCtx) => {
    const releaseFn = scheduler.releaseDelivery as (id: string, token: string, reason: string) => unknown;
    return releaseFn(pathParam(request, 'delivery_id'), String(body.token || ''), String(body.reason || ''));
  });
}

export function registerUnknownRoute(app: RouteApp): void {
  app.get('/api/{rest:path}', () => {
    throw new HttpException(404, '没有这个接口');
  });
}
