import { isRecord } from './files.mjs';
import { ACCOUNT_ID, AUTH_MODES, cleanVariables, getAccount, getPlatform, resolveAccounts } from './platform-accounts.mjs';
import { _check_locator, check_origin, origin_of } from './replay/ir.mjs';
import { workspace } from './paths.mjs';

const ENV_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const EXTENDED = ['login_required', 'auth_mode', 'platform_id', 'platform_name', 'entry', 'account_ids', 'default_account_id'];
const ENTRY_MODES = ['direct', 'redirect', 'nav'];

export function originAddress(value, label = '目标地址') {
  const url = (value || '').trim();
  if (!/^https?:\/\//.test(url)) throw new Error(label + '需要是完整网址，例如 https://app.example.test');
  const origin = origin_of(url);
  if (origin.endsWith('://')) throw new Error(label + '需要是完整网址，例如 https://app.example.test');
  check_origin(url);
  return origin;
}

function entry(value, where) {
  const config = value ?? {};
  if (!isRecord(config)) throw new Error(where + '的入口配置必须是对象');
  const mode = String(config.mode || 'direct').trim();
  if (!ENTRY_MODES.includes(mode)) throw new Error(where + '的入口模式只能是 direct、redirect 或 nav');
  const nav = Object.hasOwn(config, 'nav_locators') ? config.nav_locators : [];
  const verify = Object.hasOwn(config, 'verify_locators') ? config.verify_locators : [];
  if (!Array.isArray(nav) || !Array.isArray(verify)) throw new Error(where + '的入口定位必须是数组');
  for (const locator of nav) _check_locator(locator, where + '导航入口');
  for (const locator of verify) _check_locator(locator, where + '核对元素');
  return { mode, login_url: String(config.login_url || '').trim(), target_url: String(config.target_url || '').trim(),
    nav_label: String(config.nav_label || '').trim(), nav_locators: structuredClone(nav),
    verify_url_contains: String(config.verify_url_contains || '').trim(), verify_locators: structuredClone(verify) };
}

function accountIds(value, where) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error(where + '的 account_ids 必须是数组');
  const ids = new Set();
  for (const item of value) {
    const id = String(item || '').trim();
    if (!id) continue;
    if (!ACCOUNT_ID.test(id)) throw new Error(where + '的账号标识格式不正确：' + id);
    ids.add(id);
  }
  return [...ids];
}

function extended(item, where) {
  const login = Boolean(item.login_required);
  const mode = String(item.auth_mode || (login ? 'account_password' : 'none')).trim();
  if (!AUTH_MODES.includes(mode)) throw new Error(where + '的登录方式只能是 none 或 account_password');
  const platformId = String(item.platform_id || '').trim();
  if (platformId && !ACCOUNT_ID.test(platformId)) throw new Error(where + '的平台标识格式不正确');
  const ids = accountIds(item.account_ids, where);
  const defaultId = String(item.default_account_id || '').trim();
  if (defaultId && !ids.includes(defaultId)) throw new Error(where + '的默认账号必须在账号列表中');
  return { login_required: login, auth_mode: mode, platform_id: platformId,
    platform_name: String(item.platform_name || '').trim(), entry: entry(item.entry, where), account_ids: ids, default_account_id: defaultId };
}

function normalize(item, number) {
  if (!isRecord(item)) throw new Error('第 ' + number + ' 个环境必须是对象');
  const id = item.id || 'env-' + number;
  if (typeof id !== 'string' || !ENV_ID.test(id)) throw new Error('环境标识只能使用小写字母、数字、短横线和下划线');
  const name = String(item.name || '').trim();
  if (!name) throw new Error('第 ' + number + ' 个环境需要填写名称');
  const url = String(item.base_url || '').trim();
  const where = '环境「' + name + '」';
  return { id, name, base_url: url ? originAddress(url, where + '的地址') : '',
    variables: cleanVariables(item.variables, '环境'), is_default: Boolean(item.is_default),
    ...(EXTENDED.some((key) => Object.hasOwn(item, key)) ? extended(item, where) : {}) };
}

export function normalizeEnvironments(value) {
  if (!Array.isArray(value)) throw new Error('环境必须是对象数组');
  const seen = new Set();
  const environments = value.map((item, index) => {
    const record = normalize(item, index + 1);
    if (seen.has(record.id)) throw new Error('环境标识 ' + record.id + ' 重复');
    seen.add(record.id);
    return record;
  });
  if (environments.filter((item) => item.is_default).length > 1) throw new Error('只能有一个默认环境');
  return environments;
}

export function environmentList(config) {
  return (config.environments || []).filter((item) => isRecord(item) && item.id);
}

export function environmentOf(config, id = null, { useActive = true } = {}) {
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

export function accountOf(config, environment, id = null, { useActive = true, includePassword = true, root = workspace() } = {}) {
  const explicit = id == null ? '' : String(id).trim();
  if (explicit) {
    const account = getAccount(explicit, { includePassword, root });
    if (!account) throw new Error('账号 ' + explicit + ' 不存在');
    return account;
  }
  if (!environment?.login_required) return null;
  const ids = (environment.account_ids ?? []).filter((key) => typeof key === 'string' && key);
  const candidates = new Set([useActive ? config.active_account_id : '', environment.default_account_id, ...ids]);
  for (const candidate of candidates) {
    if (!ids.includes(candidate)) continue;
    const account = getAccount(candidate, { includePassword, root });
    if (account) return account;
  }
  return null;
}

export function environmentView(environment, { includePassword = false, includeShared = false, root = workspace() } = {}) {
  const id = String(environment.platform_id || '');
  const label = String(environment.platform_name || getPlatform(id, root)?.name || '');
  const ids = [...(environment.account_ids ?? [])];
  const login = Boolean(environment.login_required);
  return { id: environment.id, name: environment.name, base_url: environment.base_url ?? '',
    variables: structuredClone(environment.variables ?? {}), is_default: Boolean(environment.is_default),
    login_required: login, auth_mode: environment.auth_mode || (login ? 'account_password' : 'none'),
    platform_id: id, platform_name: label, entry: entry(environment.entry, '环境「' + (environment.name || environment.id) + '」'),
    account_ids: ids, default_account_id: String(environment.default_account_id || ''),
    accounts: resolveAccounts(ids, { includePassword, includeShared, platformName: label, environmentName: environment.name, root }) };
}

export function withEnvironment(config, environment) {
  const omitted = new Set(['environments', 'active_environment_id', 'active_account_id']);
  const selected = structuredClone(Object.fromEntries(Object.entries(config).filter(([key]) => !omitted.has(key))));
  const envOrigins = environmentList(config).map((item) => item.base_url).filter(Boolean);
  const recordedOrigins = [...new Set([
    config.base_url,
    ...(Array.isArray(config.recorded_origins) ? config.recorded_origins : []),
    ...envOrigins,
  ].filter(Boolean))];
  if (!environment) {
    if (recordedOrigins.length) {
      selected.recorded_origins = recordedOrigins;
      selected.allowed_origins = [...new Set([
        selected.base_url,
        ...(selected.allowed_origins ?? []),
        ...recordedOrigins,
      ].filter(Boolean))].sort();
    }
    return selected;
  }
  selected.base_url = environment.base_url || selected.base_url || '';
  selected.recorded_origins = recordedOrigins;
  selected.allowed_origins = [...new Set([
    selected.base_url,
    ...(selected.allowed_origins ?? []),
    ...recordedOrigins,
  ].filter(Boolean))].sort();
  selected._environment = {
    id: environment.id,
    name: environment.name,
    variables: structuredClone(environment.variables ?? {}),
    recorded_base_url: config.base_url || '',
    recorded_origins: recordedOrigins,
  };
  for (const key of ['login_required', 'auth_mode', 'platform_id', 'platform_name', 'entry']) {
    if (Object.hasOwn(environment, key)) selected._environment[key] = structuredClone(environment[key]);
  }
  return selected;
}

function reconcileAccount(config) {
  const environment = environmentOf(config);
  const active = String(config.active_account_id || '').trim();
  if (!environment?.login_required) {
    if (!active) Reflect.deleteProperty(config, 'active_account_id');
    return;
  }
  const ids = environment.account_ids ?? [];
  if (!active || ids.includes(active)) return;
  if (ids.includes(environment.default_account_id)) config.active_account_id = environment.default_account_id;
  else Reflect.deleteProperty(config, 'active_account_id');
}

export function updateEnvironmentSelection(config, fields, root) {
  if (fields.environments != null) {
    config.environments = normalizeEnvironments(fields.environments);
    if (!config.environments.some((item) => item.id === config.active_environment_id)) Reflect.deleteProperty(config, 'active_environment_id');
    reconcileAccount(config);
  }
  if (fields.active_environment_id != null) {
    const id = String(fields.active_environment_id).trim();
    if (id) {
      environmentOf(config, id);
      config.active_environment_id = id;
    } else Reflect.deleteProperty(config, 'active_environment_id');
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
