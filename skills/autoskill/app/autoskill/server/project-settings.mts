// Local credential, platform account, environment context and preflight endpoints.
import * as browserConfig from '../browser-config.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as platformAccounts from '../platform-accounts.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as runner from '../runner.mts';
import * as secrets from '../secrets.mts';
import * as sessions from '../sessions.mts';
import * as jobs from './jobs.mts';

interface CaseRecord {
  id: string;
  lifecycle?: string;
  extensions?: { auth_override?: { mode?: string } };
  [key: string]: unknown;
}

interface AuthConfig {
  ui_case?: string | null;
  api_case?: string | null;
  [key: string]: unknown;
}

interface EnvironmentConfig {
  id?: string;
  platform_id?: string;
  login_required?: boolean;
  [key: string]: unknown;
}

interface AccountRecord {
  id?: string;
  platform_id?: string;
  [key: string]: unknown;
}

interface SettingsRequest {
  path_params: Record<string, string>;
  json(): Promise<unknown>;
  body(): Promise<Buffer>;
}

interface SettingsRouteApp {
  get(path: string, handler: () => unknown): unknown;
  delete(path: string, handler: (ctx: { request: SettingsRequest }) => unknown): unknown;
  post(path: string, handler: (request: SettingsRequest) => unknown): unknown;
  put(path: string, handler: (request: SettingsRequest) => unknown): unknown;
  put(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { request: SettingsRequest; body: unknown }) => unknown): unknown;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function authCases(auth: AuthConfig | null | undefined, activeCases: Record<string, CaseRecord>): string[] {
  return ['ui_case', 'api_case']
    .map((k) => auth?.[k])
    .filter((id): id is string => typeof id === 'string' && Boolean(id && activeCases[id]));
}

function loadScopedSession(projectId: string, platformId: string, environmentId: string, accountId: string) {
  if (platformId || accountId) {
    return sessions.load(projectId, { platform_id: platformId, environment_id: environmentId, account_id: accountId });
  }
  return sessions.load(projectId);
}

export function _preflightCheck(projectId: string, body: Record<string, unknown>) {
  const caseIds = body.case_ids;
  if (caseIds !== undefined && caseIds !== null && (!Array.isArray(caseIds) || caseIds.some((item) => typeof item !== 'string'))) {
    throw new Error('case_ids 必须是用例标识数组');
  }
  const inputs = body.inputs;
  if (inputs !== undefined && inputs !== null && (typeof inputs !== 'object' || Array.isArray(inputs))) {
    throw new Error('inputs 必须是 JSON 对象');
  }
  const environmentId = body.environment_id;
  const accountId = body.account_id;
  const cfg = projects.config(projectId);
  const environment = projects.environment_of(cfg, typeof environmentId === 'string' && environmentId ? environmentId : null);
  const config = projects.with_environment(cfg, environment) as { base_url?: string; [key: string]: unknown };
  const baseUrlMissing = !config.base_url;
  const activeList = projects.cases(projectId) as CaseRecord[];
  const active: Record<string, CaseRecord> = Object.fromEntries(activeList.map((c) => [c.id, c]));
  const selected = [...new Set((caseIds as string[] | null | undefined)?.length
    ? (caseIds as string[])
    : Object.entries(active).filter(([, c]) => ir.is_replayable(c)).map(([k]) => k))];
  const missingCases = selected.filter((key) => active[key]?.lifecycle !== 'active');
  if (missingCases.length) {
    throw new Error(`这些用例不存在或已归档：${missingCases.join('、')}`);
  }
  const auth = projects.auth(projectId) as AuthConfig;
  const extras = authCases(auth, active);
  const includedIds = selected.length
    ? (executionInputs.buildPlan([...new Set([...selected, ...extras])], active) as Array<[string, ...unknown[]]>).map(([id]) => id)
    : [];
  const cases: Record<string, CaseRecord | undefined> = Object.fromEntries(includedIds.map((key) => [key, active[key]]));

  let accountFull: AccountRecord | null = null;
  let accountMissing = false;
  if (accountId) {
    accountFull = platformAccounts.getAccount(String(accountId).trim(), { includePassword: true }) as AccountRecord | null;
    if (accountFull === null) accountMissing = true;
  } else if (environment?.login_required) {
    accountFull = (projects.account_of as unknown as (...args: unknown[]) => AccountRecord | null)(cfg, environment, null, true, true);
    const needsLogin = selected.length
      ? selected.some((cid) => (
        (cases[cid]?.extensions?.auth_override?.mode ?? 'inherit') === 'inherit'
        && cid !== auth.ui_case
        && cid !== auth.api_case
      ))
      : true;
    accountMissing = accountFull === null && needsLogin;
  }

  const envId = String(environment?.id || '');
  const platformId = String(accountFull?.platform_id || environment?.platform_id || '');
  const resolvedAccountId = String(accountFull?.id || '');
  const savedSession = loadScopedSession(projectId, platformId, envId, resolvedAccountId);
  const varResult = selected.length
    ? ((executionInputs.findMissingVariables as unknown as (...args: unknown[]) => { missing: string[]; by_case: Record<string, unknown> })(cases, selected, config, inputs ?? null, { auth, account: accountFull, savedSession }))
    : { missing: [] as string[], by_case: {} };
  const missingVariables = varResult.missing;
  const byCase = varResult.by_case;

  const problems: string[] = [];
  if (baseUrlMissing) problems.push('当前环境未配置目标地址');
  if (accountMissing) problems.push('当前环境需要登录，但未配置可用账号');
  if (missingVariables.length) problems.push(`缺少变量：${missingVariables.join('、')}`);
  return {
    ok: problems.length === 0,
    missing_variables: missingVariables,
    by_case: byCase,
    account_missing: accountMissing,
    base_url_missing: baseUrlMissing,
    message: problems.join('；'),
  };
}

export function sessionSummaryForProject(projectId: string, info: { environment?: EnvironmentConfig | null; account?: AccountRecord | null }) {
  const env = info.environment || {};
  const acc = info.account || {};
  const platformId = String(acc.platform_id || env.platform_id || '');
  const envId = String(env.id || '');
  const accountId = String(acc.id || '');
  if (platformId || envId || accountId) {
    return sessions.summary(projectId, { platform_id: platformId, environment_id: envId, account_id: accountId });
  }
  return sessions.summary(projectId);
}

export function register(app: SettingsRouteApp): void {
  app.get('/api/secrets', () => ({
    items: (secrets.names() as string[]).map((name) => ({ name, value: secrets.getSecret(name) })),
  }));

  app.delete('/api/secrets/{name}', ({ request }) => {
    const name = request.path_params.name ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error('凭据名称格式不正确');
    }
    secrets.deleteSecret(name);
    return { deleted: name };
  });

  app.post('/api/projects/{project_id}/login', async (request) => {
    const projectId = request.path_params.project_id ?? '';
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('登录参数需要是对象');
    }
    const payload = body as Record<string, unknown>;
    const force = payload.force ?? false;
    const headed = payload.headed ?? browserConfig.headed();
    if (typeof force !== 'boolean' || typeof headed !== 'boolean') {
      throw new Error('强制登录与显示浏览器窗口必须是布尔值');
    }
    const auth = projects.auth(projectId) as AuthConfig;
    const chosen = [...new Set(['ui_case', 'api_case'].map((k) => auth[k]).filter((v): v is string => typeof v === 'string' && Boolean(v)))];
    if (!chosen.length) {
      throw new Error('项目还没有登录用例；请让 AI 录制一次登录流程并保存');
    }
    const run = await (runner.create as unknown as (...args: unknown[]) => Promise<{ id: string; status: string; headed?: unknown }>)(projectId, chosen, payload.engine ?? 'playwright', {
      trigger: 'login',
      forceLogin: force,
      headed,
      environmentId: payload.environment_id || null,
      accountId: payload.account_id || null,
    });
    return { id: run.id, status: run.status, headed: Boolean(run.headed), queue_dispatcher: jobs.ensureWorker() };
  });

  app.put('/api/projects/{project_id}/environments', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['environments', 'active_environment_id', 'active_account_id']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('环境设置只接受 environments、active_environment_id 和 active_account_id');
    }
    if (!Array.isArray(payload.environments)) {
      throw new Error('environments 必须是数组');
    }
    return projects.updateProject(request.path_params.project_id ?? '', {
      environments: payload.environments,
      active_environment_id: payload.active_environment_id,
      active_account_id: payload.active_account_id,
    });
  });

  app.put('/api/projects/{project_id}/active-context', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['environment_id', 'account_id']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('运行上下文只接受 environment_id 和 account_id');
    }
    const fields: Record<string, unknown> = {};
    if (Object.hasOwn(payload, 'environment_id')) fields.active_environment_id = payload.environment_id || '';
    if (Object.hasOwn(payload, 'account_id')) fields.active_account_id = payload.account_id || '';
    return projects.updateProject(request.path_params.project_id ?? '', fields);
  });

  app.post('/api/projects/{project_id}/preflight', async (request) => {
    const raw = await request.body();
    const body: unknown = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('运行前检查参数必须是对象');
    }
    return _preflightCheck(request.path_params.project_id ?? '', body as Record<string, unknown>);
  });

  app.get('/api/platform-accounts', () => ({
    platforms: platformAccounts.listPlatforms(),
    accounts: platformAccounts.listAccounts({ includePassword: true, includeShared: true }),
  }));

  app.put('/api/platform-accounts/{account_id}', async (request) => {
    const body = await request.json();
    const account = platformAccounts.upsertAccount(request.path_params.account_id ?? '', body) as AccountRecord;
    const shared = platformAccounts.sharedProjectsFor(String(account.id ?? ''));
    return { account: { ...account, shared_projects: shared }, shared_projects: shared };
  });

  app.delete('/api/platform-accounts/{account_id}', ({ request }) => {
    const accountId = request.path_params.account_id ?? '';
    platformAccounts.deleteAccount(accountId);
    return { deleted: accountId };
  });

  app.put('/api/platforms/{platform_id}', async (request) => {
    const body = await request.json();
    return platformAccounts.upsertPlatform(request.path_params.platform_id ?? '', body);
  });
}
