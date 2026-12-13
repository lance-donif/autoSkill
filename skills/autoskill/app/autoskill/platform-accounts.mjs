// Synchronize the shared platform and account catalog through its SQLite transaction.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { databasePath, now, storage, transaction } from './database.mjs';
import { listProjects } from './catalog.mjs';
import { canonicalPath, isDirectory, isFile, isRecord, stableJson } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';

export const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const AUTH_MODES = Object.freeze(['none', 'account_password']);
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const empty = () => ({ schema: 1, platforms: {}, accounts: {} });
const own = (record, key) => Object.hasOwn(record, key) ? record[key] : undefined;
const memoryLeasesByRoot = new Map();

export function cleanVariables(value, where) {
  if (value == null) return {};
  if (!isRecord(value)) throw new Error(where + '变量必须是 JSON 对象');
  for (const [name, item] of Object.entries(value)) {
    if (!VARIABLE_NAME.test(name)) throw new Error(where + '变量名只能使用字母、数字和下划线，且不能以数字开头');
    if (typeof item !== 'string' && typeof item !== 'boolean' && !Number.isFinite(item)) {
      throw new Error(where + '变量 ' + name + ' 只能是文字、数字或布尔值');
    }
  }
  return structuredClone(value);
}

function validateId(value, label) {
  const id = String(value || '').trim();
  if (!ACCOUNT_ID.test(id)) throw new Error(label + '标识只能使用字母、数字、短横线和下划线');
  return id;
}

function readRow(connection) {
  const row = connection.prepare('SELECT payload FROM platform_account_catalog WHERE id=1').get();
  return row ? JSON.parse(row.payload) : empty();
}

export function load(root = workspace()) {
  if (!isFile(databasePath(root)) && !isFile(join(localPath(root), 'platform-accounts.json'))) return empty();
  return storage(1, readRow, { root });
}

export function edit(operation, root = workspace()) {
  return storage(1, (connection) => transaction(connection, () => {
    const data = readRow(connection);
    const original = stableJson(data);
    const result = operation(data);
    if (result && typeof result.then === 'function') throw new TypeError('Platform account edits must be synchronous');
    const changed = stableJson(data);
    if (original !== changed) {
      connection.prepare('INSERT INTO platform_account_catalog(id,payload) VALUES(1,?) '
        + 'ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(changed);
    }
    return result;
  }), { root });
}

function field(supplied, stored, key, fallback) {
  return Object.hasOwn(supplied, key) ? supplied[key] : own(stored, key) ?? fallback;
}

function text(supplied, stored, key, fallback = '') {
  const value = field(supplied, stored, key, fallback);
  return (value === null ? 'None' : String(value)).trim();
}

function normalizePlatform(id, payload, previous = {}) {
  if (!isRecord(payload)) throw new Error('平台配置必须是 JSON 对象');
  const name = text(payload, previous, 'name', id);
  if (!name) throw new Error('平台名称不能为空');
  const mode = text(payload, previous, 'auth_mode', 'account_password');
  if (!AUTH_MODES.includes(mode)) throw new Error('平台登录方式只能是 none 或 account_password');
  const steps = field(payload, previous, 'login_steps', []);
  if (!Array.isArray(steps)) throw new Error('login_steps 必须是数组');
  const api = field(payload, previous, 'login_api', {});
  if (!isRecord(api)) throw new Error('login_api 必须是对象');
  return { id, name, login_url: text(payload, previous, 'login_url'), auth_mode: mode,
    login_steps: structuredClone(steps), login_api: structuredClone(api), updated_at: now() };
}

function normalizeAccount(id, payload, platforms, previous = {}) {
  if (!isRecord(payload)) throw new Error('账号配置必须是 JSON 对象');
  const platformId = text(payload, previous, 'platform_id');
  if (platformId) validateId(platformId, '平台');
  const platform = own(platforms, platformId);
  const platformName = Object.hasOwn(payload, 'platform_name') ? text(payload, previous, 'platform_name')
    : platform?.name || previous.platform_name || '';
  const username = text(payload, previous, 'username');
  const password = field(payload, previous, 'password', '') ?? '';
  if (typeof password !== 'string') throw new Error('账号密码必须是文本');
  return { id, platform_id: platformId, platform_name: platformName,
    environment_key: text(payload, previous, 'environment_key'), environment_name: text(payload, previous, 'environment_name'),
    label: text(payload, previous, 'label', username || id) || username || id, username, password,
    variables: cleanVariables(field(payload, previous, 'variables', null), '账号'), updated_at: now() };
}

export function putPlatform(data, platformId, payload) {
  const id = validateId(platformId, '平台');
  const record = normalizePlatform(id, payload, own(data.platforms, id));
  data.platforms[id] = record;
  for (const account of Object.values(data.accounts)) {
    if (isRecord(account) && account.platform_id === id) account.platform_name = record.name;
  }
  return structuredClone(record);
}

export function putAccount(data, accountId, payload) {
  const id = validateId(accountId, '账号');
  const record = normalizeAccount(id, payload, data.platforms, own(data.accounts, id));
  if (record.platform_id && !Object.hasOwn(data.platforms, record.platform_id)) {
    data.platforms[record.platform_id] = normalizePlatform(record.platform_id, { name: record.platform_name || record.platform_id });
  }
  data.accounts[id] = record;
  return structuredClone(record);
}

export function upsertPlatform(id, payload, root = workspace()) {
  return edit((data) => putPlatform(data, id, payload), root);
}

export function upsertAccount(id, payload, root = workspace()) {
  return edit((data) => putAccount(data, id, payload), root);
}

export function deleteAccount(accountId, root = workspace()) {
  const id = validateId(accountId, '账号');
  return edit((data) => Object.hasOwn(data.accounts, id) && Reflect.deleteProperty(data.accounts, id), root);
}

export function getPlatform(platformId, root = workspace()) {
  if (!platformId) return null;
  const platform = own(load(root).platforms, platformId);
  return isRecord(platform) ? platform : null;
}

export function listPlatforms(root = workspace()) {
  const { platforms } = load(root);
  return Object.keys(platforms).sort().map((id) => platforms[id]).filter(isRecord);
}

function trackReference(found, accountId, project, environmentId) {
  if (typeof accountId !== 'string' || !accountId) return;
  const projects = found.get(accountId) ?? new Map();
  const record = projects.get(project.id) ?? { id: project.id, name: project.name, environment_ids: [] };
  if (environmentId && !record.environment_ids.includes(environmentId)) record.environment_ids.push(environmentId);
  projects.set(project.id, record);
  found.set(accountId, projects);
}

export function sharedProjects(root = workspace()) {
  const found = new Map();
  if (!isFile(databasePath(root)) && !isDirectory(join(root, 'projects'))) return found;
  for (const project of storage(2, listProjects, { root })) {
    for (const env of JSON.parse(project.config).environments ?? []) {
      if (!isRecord(env)) continue;
      const accounts = new Set([...(env.account_ids ?? []), env.default_account_id]);
      for (const accountId of accounts) trackReference(found, accountId, project, env.id);
    }
  }
  return new Map([...found].map(([id, projects]) => [id, [...projects.values()]]));
}

function accountView(data, id, { includePassword = false, platformName = '', environmentName = '' } = {}) {
  const raw = own(data.accounts, id);
  if (!isRecord(raw)) return null;
  const item = structuredClone(raw);
  const platform = own(data.platforms, item.platform_id || '');
  if (!item.platform_name && (platform?.name || platformName)) item.platform_name = platform?.name || platformName;
  if (environmentName && !item.environment_name) item.environment_name = environmentName;
  if (!includePassword) Reflect.deleteProperty(item, 'password');
  return item;
}

export function getAccount(id, { includePassword = true, root = workspace() } = {}) {
  return id ? accountView(load(root), id, { includePassword }) : null;
}

function selectAccounts(data, ids, shared, options) {
  const result = [];
  for (const id of ids) {
    const account = accountView(data, id, options);
    if (!account) continue;
    if (shared) account.shared_projects = shared.get(id) ?? [];
    result.push(account);
  }
  return result;
}

export function resolveAccounts(ids, { includeShared = false, root = workspace(), ...options } = {}) {
  if (!ids.length) return [];
  return selectAccounts(load(root), ids, includeShared ? sharedProjects(root) : null, options);
}

export function listAccounts({ includePassword = true, includeShared = true, root = workspace() } = {}) {
  const data = load(root);
  return selectAccounts(data, Object.keys(data.accounts).sort(), includeShared ? sharedProjects(root) : null, { includePassword });
}

export function redactAccount(account) {
  if (!isRecord(account)) return account;
  const copy = structuredClone(account);
  Reflect.deleteProperty(copy, 'password');
  return copy;
}

export function summaryForResult(account, { mode = 'account', platformName = '', environmentName = '' } = {}) {
  if (!isRecord(account)) return null;
  const label = String(account.label || account.username || account.id || '').trim();
  const resolvedPlatform = String(account.platform_name || platformName || '').trim();
  const resolvedEnv = String(account.environment_name || environmentName || '').trim();
  return {
    account_id: String(account.id || ''),
    label,
    username: String(account.username || ''),
    platform_id: String(account.platform_id || ''),
    platform_name: resolvedPlatform,
    environment_key: String(account.environment_key || ''),
    environment_name: resolvedEnv,
    mode,
  };
}

export function sharedProjectsFor(accountId, root = workspace()) {
  return sharedProjects(root).get(accountId) ?? [];
}

function accountLeasesFile(root = workspace()) {
  return join(localPath(root), 'account-leases.json');
}

function rootCacheKey(root = workspace()) {
  const resolved = canonicalPath(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function emptyLeaseStore() {
  return { schema: 1, projects: {} };
}

function readLeaseStoreUnlocked(root) {
  const file = accountLeasesFile(root);
  const mem = memoryLeasesByRoot.get(rootCacheKey(root));
  if (isFile(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (isRecord(parsed) && isRecord(parsed.projects)) {
        memoryLeasesByRoot.set(rootCacheKey(root), structuredClone(parsed));
        return parsed;
      }
    } catch {
      // Fall back to in-memory mirror or fresh store when file is unreadable.
    }
  }
  return isRecord(mem) && isRecord(mem.projects) ? structuredClone(mem) : emptyLeaseStore();
}

function writeLeaseStoreUnlocked(root, store) {
  const normalized = isRecord(store) && isRecord(store.projects) ? store : emptyLeaseStore();
  memoryLeasesByRoot.set(rootCacheKey(root), structuredClone(normalized));
  const file = accountLeasesFile(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function pruneExpiredLeases(store, nowMs) {
  let changed = false;
  for (const [proj, leases] of Object.entries(store.projects)) {
    if (!isRecord(leases)) {
      Reflect.deleteProperty(store.projects, proj);
      changed = true;
      continue;
    }
    for (const [accId, rec] of Object.entries(leases)) {
      const expMs = Number(rec?.expires_at_ms ?? Date.parse(rec?.expires_at ?? ''));
      if (!isRecord(rec) || !Number.isFinite(expMs) || expMs <= nowMs) {
        Reflect.deleteProperty(leases, accId);
        changed = true;
      }
    }
    if (Object.keys(leases).length === 0) {
      Reflect.deleteProperty(store.projects, proj);
      changed = true;
    }
  }
  return changed;
}

function collectProjectAccountIds(projectId, data, root) {
  if (!projectId || (!isFile(databasePath(root)) && !isDirectory(join(root, 'projects')))) return [];
  let row = null;
  try {
    row = storage(2, listProjects, { root }).find((p) => p.id === projectId) ?? null;
  } catch {
    return [];
  }
  if (!row?.config) return [];
  let cfg;
  try { cfg = JSON.parse(row.config); } catch { return []; }
  if (!isRecord(cfg)) return [];
  const ids = [];
  const push = (id) => {
    const clean = typeof id === 'string' ? id.trim() : '';
    if (clean && !ids.includes(clean)) ids.push(clean);
  };
  const envs = Array.isArray(cfg.environments) ? cfg.environments.filter(isRecord) : [];
  const activeEnvId = typeof cfg.active_environment_id === 'string' ? cfg.active_environment_id.trim() : '';
  const orderedEnvs = activeEnvId
    ? [...envs.filter((e) => e.id === activeEnvId), ...envs.filter((e) => e.id !== activeEnvId)]
    : envs;
  push(cfg.active_account_id);
  const platformIds = new Set();
  let hadExplicitEnvAccounts = false;
  for (const env of orderedEnvs) {
    if (Array.isArray(env.account_ids) && env.account_ids.length > 0) {
      hadExplicitEnvAccounts = true;
      for (const accId of env.account_ids) push(accId);
    }
    push(env.default_account_id);
    if (typeof env.platform_id === 'string' && env.platform_id.trim()) platformIds.add(env.platform_id.trim());
  }
  if (!hadExplicitEnvAccounts && platformIds.size > 0) {
    for (const accId of Object.keys(data.accounts).sort()) {
      const acc = data.accounts[accId];
      if (isRecord(acc) && platformIds.has(String(acc.platform_id || '').trim())) push(accId);
    }
  }
  return ids;
}

function resolveLeaseCandidatePool(projectId, accountIds, root) {
  const data = load(root);
  if (Array.isArray(accountIds)) {
    const seen = new Set();
    const explicitPool = [];
    for (const rawId of accountIds) {
      const id = String(rawId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const account = accountView(data, id, { includePassword: true }) ?? { id, label: id, username: id };
      explicitPool.push({ id, account });
    }
    return explicitPool;
  }
  const candidateIds = collectProjectAccountIds(projectId, data, root);
  const pool = [];
  for (const id of candidateIds) {
    const account = accountView(data, id, { includePassword: true });
    if (account) pool.push({ id, account });
  }
  return pool;
}

export function acquireAccountLease(
  projectId,
  holderId,
  { accountIds = null, ttlMs = 300_000, root = workspace() } = {},
) {
  const proj = String(projectId || '').trim();
  const holder = String(holderId || '').trim();
  if (!proj) throw new Error('projectId 不能为空');
  if (!holder) throw new Error('holderId 不能为空');
  const effectiveTtl =
    Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Math.round(Number(ttlMs)) : 300_000;

  return withNamedLock('accounts', 'lease', () => {
    const nowMs = Date.now();
    const store = readLeaseStoreUnlocked(root);
    const pruned = pruneExpiredLeases(store, nowMs);
    const pool = resolveLeaseCandidatePool(proj, accountIds, root);
    if (pool.length === 0) {
      if (pruned) writeLeaseStoreUnlocked(root, store);
      return { leased: false, reason: 'no_free_account', total_accounts: 0 };
    }
    const projLeases = isRecord(store.projects[proj]) ? store.projects[proj] : {};
    store.projects[proj] = projLeases;

    let chosen = pool.find((item) => projLeases[item.id]?.holder_id === holder) ?? null;
    if (!chosen) {
      chosen = pool.find((item) => !Object.hasOwn(projLeases, item.id)) ?? null;
    }
    if (!chosen) {
      if (Object.keys(projLeases).length === 0) Reflect.deleteProperty(store.projects, proj);
      if (pruned) writeLeaseStoreUnlocked(root, store);
      return { leased: false, reason: 'no_free_account', total_accounts: pool.length };
    }

    const expiresAtMs = nowMs + effectiveTtl;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const existing = projLeases[chosen.id];
    projLeases[chosen.id] = {
      project_id: proj,
      account_id: chosen.id,
      holder_id: holder,
      acquired_at: existing?.acquired_at || new Date(nowMs).toISOString(),
      expires_at: expiresAt,
      expires_at_ms: expiresAtMs,
    };
    writeLeaseStoreUnlocked(root, store);
    return {
      leased: true,
      account_id: chosen.id,
      holder_id: holder,
      expires_at: expiresAt,
      account: chosen.account,
    };
  }, root);
}

export function releaseAccountLease(
  projectId,
  holderId,
  { accountId = null, root = workspace() } = {},
) {
  const proj = String(projectId || '').trim();
  const holder = String(holderId || '').trim();
  if (!proj || !holder) return { released: false, account_ids: [] };
  const targetAcc = accountId !== null && accountId !== undefined ? String(accountId).trim() : '';

  return withNamedLock('accounts', 'lease', () => {
    const nowMs = Date.now();
    const store = readLeaseStoreUnlocked(root);
    let dirty = pruneExpiredLeases(store, nowMs);
    const projLeases = store.projects[proj];
    const releasedIds = [];
    if (isRecord(projLeases)) {
      for (const [accId, rec] of Object.entries(projLeases)) {
        if (rec?.holder_id !== holder) continue;
        if (targetAcc && accId !== targetAcc) continue;
        Reflect.deleteProperty(projLeases, accId);
        releasedIds.push(accId);
        dirty = true;
      }
      if (Object.keys(projLeases).length === 0) {
        Reflect.deleteProperty(store.projects, proj);
        dirty = true;
      }
    }
    if (dirty) writeLeaseStoreUnlocked(root, store);
    return { released: releasedIds.length > 0, account_ids: releasedIds };
  }, root);
}

export function listAccountLeases(projectId, root = workspace()) {
  const proj = projectId !== null && projectId !== undefined ? String(projectId).trim() : '';
  return withNamedLock('accounts', 'lease', () => {
    const nowMs = Date.now();
    const store = readLeaseStoreUnlocked(root);
    if (pruneExpiredLeases(store, nowMs)) writeLeaseStoreUnlocked(root, store);
    const out = [];
    const targetProjects = proj ? [proj] : Object.keys(store.projects).sort();
    for (const pid of targetProjects) {
      const projLeases = store.projects[pid];
      if (!isRecord(projLeases)) continue;
      for (const accId of Object.keys(projLeases).sort()) {
        const rec = projLeases[accId];
        if (!isRecord(rec)) continue;
        out.push({
          project_id: pid,
          account_id: rec.account_id || accId,
          holder_id: rec.holder_id,
          acquired_at: rec.acquired_at,
          expires_at: rec.expires_at,
        });
      }
    }
    return out;
  }, root);
}

export const summary_for_result = summaryForResult;
export const redact_account = redactAccount;
export const shared_projects_for = sharedProjectsFor;
export const get_platform = getPlatform;
export const list_platforms = listPlatforms;
export const upsert_platform = upsertPlatform;
export const put_platform = putPlatform;
export const get_account = getAccount;
export const list_accounts = listAccounts;
export const upsert_account = upsertAccount;
export const put_account = putAccount;
export const delete_account = deleteAccount;
export const resolve_accounts = resolveAccounts;
export const acquire_account_lease = acquireAccountLease;
export const release_account_lease = releaseAccountLease;
export const list_account_leases = listAccountLeases;
