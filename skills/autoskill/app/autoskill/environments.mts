import { isRecord } from './files.mts';
import { normalizePageGuards, type PageGuardRule } from './page-guards.mts';
import { ACCOUNT_ID, AUTH_MODES, cleanVariables, getAccount, getPlatform, resolveAccounts } from './platform-accounts.mts';
import { _check_locator, check_origin, origin_of } from './replay/ir.mts';
import { workspace } from './paths.mts';

type Rec = Record<string, unknown>;
export interface EnvironmentRecord extends Rec {
  id: string;
  name: string;
  base_url: string;
  variables: Rec;
  is_default: boolean;
  login_required?: boolean;
  auth_mode?: string;
  platform_id?: string;
  platform_name?: string;
  entry?: Rec;
  account_ids?: string[];
  default_account_id?: string;
  page_guards?: PageGuardRule[];
}
interface ProjectConfigLike extends Rec {
  environments?: unknown[];
  active_environment_id?: string;
  active_account_id?: string;
  base_url?: string;
  recorded_origins?: unknown[];
  allowed_origins?: unknown[];
}

const ENV_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const EXTENDED = ['login_required', 'auth_mode', 'platform_id', 'platform_name', 'entry', 'account_ids', 'default_account_id'];
const ENTRY_MODES = ['direct', 'redirect', 'nav'];

function toOriginOnly(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const origin = origin_of(value.trim());
    return origin && !origin.endsWith('://') ? origin : '';
  } catch {
    return '';
  }
}

export function baseAddress(value: string | null | undefined, label = '目标地址'): string {
  const url = (value || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error(label + '需要是完整网址，例如 https://app.example.test');
  const authMatch = /^https?:\/\/([^/?#]*)/i.exec(url);
  const rawAuthority = authMatch?.[1] ?? '';
  if (!rawAuthority || rawAuthority.includes('@')) {
    throw new Error(label + '格式无效或含内嵌凭据');
  }
  const hostPort = rawAuthority.startsWith('[')
    ? rawAuthority.slice(rawAuthority.indexOf(']') + 1)
    : rawAuthority.slice(rawAuthority.indexOf(':') === -1 ? rawAuthority.length : rawAuthority.indexOf(':'));
  if (hostPort.startsWith(':')) {
    const rawPort = hostPort.slice(1);
    if (!rawPort || !/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
      throw new Error(label + '端口无效');
    }
  }
  check_origin(url);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new Error(label + '格式无效', { cause: error });
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error(label + '格式无效或含内嵌凭据');
  }
  const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
  return `${parsed.origin}${path}`;
}

export function originAddress(value: string | null | undefined, label = '目标地址'): string {
  const url = (value || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error(label + '需要是完整网址，例如 https://app.example.test');
  const origin = origin_of(url);
  if (origin.endsWith('://')) throw new Error(label + '需要是完整网址，例如 https://app.example.test');
  check_origin(url);
  return origin;
}

function entry(value: unknown, where: string): Rec {
  const config = value ?? {};
  if (!isRecord(config)) throw new Error(where + '的入口配置必须是对象');
  const mode = String(config.mode || 'direct').trim();
  if (!ENTRY_MODES.includes(mode)) throw new Error(where + '的入口模式只能是 direct、redirect 或 nav');
  const nav = Object.hasOwn(config, 'nav_locators') ? config.nav_locators : [];
  const verify = Object.hasOwn(config, 'verify_locators') ? config.verify_locators : [];
  if (!Array.isArray(nav) || !Array.isArray(verify)) throw new Error(where + '的入口定位必须是数组');
  for (const locator of nav) {
    _check_locator(locator, where + '导航入口');
  }
  for (const locator of verify) {
    _check_locator(locator, where + '核对元素');
  }
  return { mode, login_url: String(config.login_url || '').trim(), target_url: String(config.target_url || '').trim(),
    nav_label: String(config.nav_label || '').trim(), nav_locators: structuredClone(nav),
    verify_url_contains: String(config.verify_url_contains || '').trim(), verify_locators: structuredClone(verify) };
}

function accountIds(value: unknown, where: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(where + '的 account_ids 必须是数组');
  const ids = new Set<string>();
  for (const item of value) {
    const id = String(item || '').trim();
    if (!id) continue;
    if (!ACCOUNT_ID.test(id)) throw new Error(where + '的账号标识格式不正确：' + id);
    ids.add(id);
  }
  return [...ids];
}

function extended(item: Rec, where: string): Partial<EnvironmentRecord> {
  const login = Boolean(item.login_required);
  const mode = String(item.auth_mode || (login ? 'account_password' : 'none')).trim();
  if (!(AUTH_MODES as readonly string[]).includes(mode)) throw new Error(where + '的登录方式只能是 none 或 account_password');
  const platformId = String(item.platform_id || '').trim();
  if (platformId && !ACCOUNT_ID.test(platformId)) throw new Error(where + '的平台标识格式不正确');
  const ids = accountIds(item.account_ids, where);
  const defaultId = String(item.default_account_id || '').trim();
  if (defaultId && !ids.includes(defaultId)) throw new Error(where + '的默认账号必须在账号列表中');
  return { login_required: login, auth_mode: mode, platform_id: platformId,
    platform_name: String(item.platform_name || '').trim(), entry: entry(item.entry, where), account_ids: ids, default_account_id: defaultId };
}

function normalize(item: unknown, number: number): EnvironmentRecord {
  if (!isRecord(item)) throw new Error('第 ' + number + ' 个环境必须是对象');
  const id = item.id || 'env-' + number;
  if (typeof id !== 'string' || !ENV_ID.test(id)) throw new Error('环境标识只能使用小写字母、数字、短横线和下划线');
  const name = String(item.name || '').trim();
  if (!name) throw new Error('第 ' + number + ' 个环境需要填写名称');
  const url = String(item.base_url || '').trim();
  const where = '环境「' + name + '」';
  return { id, name, base_url: url ? baseAddress(url, where + '的地址') : '',
    variables: cleanVariables(item.variables, '环境') as Rec, is_default: Boolean(item.is_default),
    ...(EXTENDED.some((key) => Object.hasOwn(item, key)) ? extended(item, where) : {}),
    ...(Object.hasOwn(item, 'page_guards')
      ? { page_guards: item.page_guards == null ? [] : normalizePageGuards(item.page_guards, where + '的页面守卫') }
      : {}) };
}

export function normalizeEnvironments(value: unknown): EnvironmentRecord[] {
  if (!Array.isArray(value)) throw new Error('环境必须是对象数组');
  const seen = new Set<string>();
  const environments = value.map((item, index) => {
    const record = normalize(item, index + 1);
    if (seen.has(record.id)) throw new Error('环境标识 ' + record.id + ' 重复');
    seen.add(record.id);
    return record;
  });
  if (environments.filter((item) => item.is_default).length > 1) throw new Error('只能有一个默认环境');
  return environments;
}

export function environmentList(config: ProjectConfigLike): EnvironmentRecord[] {
  return (Array.isArray(config.environments) ? config.environments : []).filter((item): item is EnvironmentRecord => isRecord(item) && Boolean(item.id));
}

export function environmentOf(config: ProjectConfigLike, id: string | null = null, { useActive = true }: { useActive?: boolean } = {}): EnvironmentRecord | null {
  const environments = environmentList(config);
  if (id) {
    const found = environments.find((item) => item.id === id);
    if (!found) throw new Error('环境 ' + id + ' 不存在');
    return structuredClone(found);
  }
  const active = useActive && environments.find((item) => item.id === config.active_environment_id);
  const selected = active || environments.find((item) => item.is_default);
  return selected ? structuredClone(selected) : null;
}

export function accountOf(
  config: ProjectConfigLike,
  environment: EnvironmentRecord | null | undefined,
  id: string | null = null,
  { useActive = true, includePassword = true, root = workspace() }: { useActive?: boolean; includePassword?: boolean; root?: string } = {},
) {
  const explicit = id == null ? '' : String(id).trim();
  if (explicit) {
    const account = getAccount(explicit, { includePassword, root });
    if (!account) throw new Error('账号 ' + explicit + ' 不存在');
    return account;
  }
  if (!environment?.login_required) return null;
  const ids = (environment.account_ids ?? []).filter((key): key is string => typeof key === 'string' && Boolean(key));
  const candidates = new Set([useActive ? String(config.active_account_id ?? '') : '', String(environment.default_account_id ?? ''), ...ids]);
  for (const candidate of candidates) {
    if (!ids.includes(candidate)) continue;
    const account = getAccount(candidate, { includePassword, root });
    if (account) return account;
  }
  return null;
}

export function environmentView(
  environment: EnvironmentRecord,
  { includePassword = false, includeShared = false, root = workspace() }: { includePassword?: boolean; includeShared?: boolean; root?: string } = {},
) {
  const id = String(environment.platform_id || '');
  const label = String(environment.platform_name || getPlatform(id, root)?.name || '');
  const ids = [...(environment.account_ids ?? [])];
  const login = Boolean(environment.login_required);
  return { id: environment.id, name: environment.name, base_url: environment.base_url ?? '',
    variables: structuredClone(environment.variables ?? {}), is_default: Boolean(environment.is_default),
    login_required: login, auth_mode: environment.auth_mode || (login ? 'account_password' : 'none'),
    platform_id: id, platform_name: label, entry: entry(environment.entry, '环境「' + (environment.name || environment.id) + '」'),
    account_ids: ids, default_account_id: String(environment.default_account_id || ''),
    page_guards: Array.isArray(environment.page_guards) ? structuredClone(environment.page_guards) : [],
    accounts: resolveAccounts(ids, { includePassword, includeShared, platformName: label, environmentName: environment.name, root }) };
}

export function withEnvironment(
  config: ProjectConfigLike,
  environment: EnvironmentRecord | null | undefined,
  { recordedStartUrl = '' }: { recordedStartUrl?: string } = {},
): Rec {
  const omitted = new Set(['environments', 'active_environment_id', 'active_account_id']);
  const selected = structuredClone(Object.fromEntries(Object.entries(config).filter(([key]) => !omitted.has(key)))) as Rec;
  const envOrigins = environmentList(config).map((item) => item.base_url).filter(Boolean);
  let startUrlBase = '';
  if (recordedStartUrl && typeof recordedStartUrl === 'string' && recordedStartUrl.trim()) {
    try {
      startUrlBase = baseAddress(recordedStartUrl);
    } catch {
      startUrlBase = '';
    }
  }
  const recordedOrigins = [...new Set([
    config.base_url,
    startUrlBase,
    ...(Array.isArray(config.recorded_origins) ? config.recorded_origins : []),
    ...envOrigins,
  ].filter(Boolean))];
  const existingAllowed = Array.isArray(selected.allowed_origins) ? selected.allowed_origins : [];
  if (!environment) {
    if (recordedOrigins.length) {
      selected.recorded_origins = recordedOrigins;
      selected.allowed_origins = [...new Set([
        toOriginOnly(selected.base_url),
        ...existingAllowed.map(toOriginOnly),
        ...recordedOrigins.map(toOriginOnly),
      ].filter(Boolean))].sort();
    }
    return selected;
  }
  selected.base_url = environment.base_url || selected.base_url || '';
  selected.recorded_origins = recordedOrigins;
  selected.allowed_origins = [...new Set([
    toOriginOnly(selected.base_url),
    ...existingAllowed.map(toOriginOnly),
    ...recordedOrigins.map(toOriginOnly),
  ].filter(Boolean))].sort();
  const envPayload: Rec = {
    id: environment.id,
    name: environment.name,
    variables: structuredClone(environment.variables ?? {}),
    recorded_base_url: config.base_url || '',
    recorded_origins: recordedOrigins,
  };
  for (const key of ['login_required', 'auth_mode', 'platform_id', 'platform_name', 'entry', 'page_guards']) {
    if (Object.hasOwn(environment, key)) envPayload[key] = structuredClone(environment[key]);
  }
  selected._environment = envPayload;
  return selected;
}

function reconcileAccount(config: ProjectConfigLike): void {
  const environment = environmentOf(config);
  const active = String(config.active_account_id || '').trim();
  if (!environment?.login_required) {
    if (!active) Reflect.deleteProperty(config, 'active_account_id');
    return;
  }
  const ids = environment.account_ids ?? [];
  if (!active || ids.includes(active)) return;
  if (environment.default_account_id && ids.includes(environment.default_account_id)) config.active_account_id = environment.default_account_id;
  else {
    Reflect.deleteProperty(config, 'active_account_id');
  }
}

export function updateEnvironmentSelection(config: ProjectConfigLike, fields: Rec, root: string): void {
  if (fields.environments != null) {
    const previousOrigins = [
      typeof config.base_url === 'string' ? config.base_url : '',
      ...environmentList(config).map((item) => item.base_url),
    ].filter(Boolean);
    const normalized = normalizeEnvironments(fields.environments);
    config.environments = normalized;
    if (previousOrigins.length) {
      const existingRecorded = Array.isArray(config.recorded_origins) ? config.recorded_origins : [];
      config.recorded_origins = [...new Set([...existingRecorded, ...previousOrigins].filter(Boolean))];
    }
    if (!normalized.some((item) => item.id === config.active_environment_id)) Reflect.deleteProperty(config, 'active_environment_id');
    reconcileAccount(config);
  }
  if (fields.active_environment_id != null) {
    const id = String(fields.active_environment_id).trim();
    if (id) {
      environmentOf(config, id);
      config.active_environment_id = id;
    } else {
      Reflect.deleteProperty(config, 'active_environment_id');
    }
    reconcileAccount(config);
  }
  if (fields.active_account_id == null) return;
  const id = String(fields.active_account_id).trim();
  if (!id) {
    Reflect.deleteProperty(config, 'active_account_id');
    return;
  }
  const environment = environmentOf(config);
  if (!(environment?.account_ids ?? []).includes(id) && !getAccount(id, { includePassword: false, root })) {
    throw new Error('账号 ' + id + ' 不存在');
  }
  config.active_account_id = id;
}
