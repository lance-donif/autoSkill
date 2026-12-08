// Detect, store, merge, and resolve project sync conflicts without leaking passwords.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { now } from './database.mjs';
import { atomicWrite, isDirectory, isFile, isRecord, readJson, stableJson, writeJson } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { localPath, workspace } from './paths.mjs';
import {
  getAccount,
  putAccount,
  putPlatform,
  upsertAccount,
  upsertPlatform,
  edit as editPlatformStore,
  load as loadPlatformAccounts,
} from './platform-accounts.mjs';
import {
  cases as projectCases,
  projectDocuments,
  saveCases,
  setConfig,
  validateSyncCaseSave,
} from './projects.mjs';
import { packZip } from './zip.mjs';

export const CONFLICT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SENSITIVE_KEYS = new Set([
  'password',
  'passwords',
  'secret',
  'secrets',
  'token',
  'access_token',
  'refresh_token',
  'authorization',
  'cookie',
  'cookies',
  'origins',
  'headers',
]);

export class ConflictNotFoundError extends Error {}

function conflictDir(rootDir = workspace()) {
  return join(localPath(rootDir), 'sync-conflicts');
}

function conflictFile(conflictId, rootDir = workspace()) {
  const clean = String(conflictId || '').trim();
  if (!CONFLICT_ID.test(clean)) throw new Error('冲突标识无效');
  return join(conflictDir(rootDir), `${clean}.json`);
}

export function stripPasswords(value) {
  if (Array.isArray(value)) return value.map((item) => stripPasswords(item));
  if (isRecord(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(String(k).toLowerCase())) continue;
      out[k] = stripPasswords(v);
    }
    return out;
  }
  return value;
}

export function loadPlatformStore(rootDir = workspace()) {
  return loadPlatformAccounts(rootDir);
}

export function savePlatformEntry(platformId, payload, rootDir = workspace()) {
  return upsertPlatform(platformId, payload, rootDir);
}

export function saveAccountEntry(accountId, payload, rootDir = workspace()) {
  return upsertAccount(accountId, payload, rootDir);
}

export function saveConflict(conflict, rootDir = workspace()) {
  if (!isRecord(conflict)) throw new Error('冲突记录必须是 JSON 对象');
  const id = String(conflict.id || '').trim() || `conflict-${createHash('sha256').update(stableJson(conflict)).digest('hex').slice(0, 12)}`;
  if (!CONFLICT_ID.test(id)) throw new Error('冲突标识无效');
  const payload = {
    ...structuredClone(conflict),
    id,
    updated_at: conflict.updated_at || now(),
    created_at: conflict.created_at || now(),
  };
  const file = conflictFile(id, rootDir);
  return withNamedLock('sync-conflict', id, () => {
    mkdirSync(dirname(file), { recursive: true });
    writeJson(file, payload);
    return payload;
  }, rootDir);
}

export function getConflict(conflictId, rootDir = workspace()) {
  const file = conflictFile(conflictId, rootDir);
  return withNamedLock('sync-conflict', String(conflictId).trim(), () => {
    if (!isFile(file)) throw new ConflictNotFoundError(`同步冲突不存在：${conflictId}`);
    return readJson(file);
  }, rootDir);
}

export function listConflicts({ status = '', projectId = '' } = {}, rootDir = workspace()) {
  const dir = conflictDir(rootDir);
  if (!isDirectory(dir)) return [];
  const items = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const item = readJson(join(dir, name));
      if (!isRecord(item)) continue;
      if (status && item.status !== status) continue;
      if (projectId && item.project_id !== projectId) continue;
      items.push(item);
    } catch {
      // Ignore corrupt conflict entries.
    }
  }
  return items.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

export function ensureInternalId(caseObj) {
  if (!isRecord(caseObj)) return '';
  if (typeof caseObj.extensions?.internal_id === 'string' && caseObj.extensions.internal_id.trim()) {
    return caseObj.extensions.internal_id.trim();
  }
  if (typeof caseObj.internal_id === 'string' && caseObj.internal_id.trim()) return caseObj.internal_id.trim();
  const seed = `${caseObj.id || ''}:${caseObj.title || caseObj.name || ''}:${caseObj.kind || ''}`;
  const digest = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 16);
  return `uid-${digest}`;
}

function withInternalId(caseObj, internalId) {
  const copy = structuredClone(caseObj);
  if (!isRecord(copy.extensions)) copy.extensions = {};
  copy.extensions.internal_id = internalId;
  return copy;
}

function allocateNextId(existingCases, kind = 'ui') {
  const prefix = kind === 'api' ? 'TC-API-' : 'TC-UI-';
  const used = new Set(existingCases.map((c) => c.id));
  const nums = existingCases
    .map((c) => c.id)
    .filter((id) => typeof id === 'string' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)))
    .map((id) => Number.parseInt(id.slice(prefix.length), 10));
  let idx = (nums.length ? Math.max(...nums) : 0) + 1;
  while (used.has(`${prefix}${String(idx).padStart(3, '0')}`)) idx += 1;
  return `${prefix}${String(idx).padStart(3, '0')}`;
}

export function comparableCase(caseObj) {
  const copy = structuredClone(isRecord(caseObj) ? caseObj : {});
  for (const field of ['id', 'internal_id', 'updated_at', 'created_at', 'last_run_at', 'last_result', 'edit_revision']) {
    Reflect.deleteProperty(copy, field);
  }
  return stripPasswords(copy);
}

export function caseContentHash(caseObj) {
  return createHash('sha256').update(stableJson(comparableCase(caseObj)), 'utf8').digest('hex');
}

export function diffFields(left, right) {
  const a = isRecord(left) ? left : {};
  const b = isRecord(right) ? right : {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs = [];
  for (const key of [...keys].sort()) {
    const lv = Object.hasOwn(a, key) ? a[key] : undefined;
    const rv = Object.hasOwn(b, key) ? b[key] : undefined;
    if (stableJson(lv ?? null) !== stableJson(rv ?? null)) {
      diffs.push({ field: key, local: lv ?? null, incoming: rv ?? null });
    }
  }
  return diffs;
}

export function referencedAccountIds(configPayload = {}, casesList = []) {
  const ids = new Set();
  if (isRecord(configPayload)) {
    for (const env of configPayload.environments ?? []) {
      if (!isRecord(env)) continue;
      if (typeof env.default_account_id === 'string' && env.default_account_id.trim()) ids.add(env.default_account_id.trim());
      for (const accountId of env.account_ids ?? []) {
        if (typeof accountId === 'string' && accountId.trim()) ids.add(accountId.trim());
      }
    }
  }
  for (const item of casesList ?? []) {
    if (isRecord(item) && typeof item.account_id === 'string' && item.account_id.trim()) ids.add(item.account_id.trim());
  }
  return [...ids].sort();
}

function comparablePlatform(platform) {
  const copy = stripPasswords(isRecord(platform) ? platform : {});
  Reflect.deleteProperty(copy, 'updated_at');
  return copy;
}

function comparableAccount(account) {
  const copy = stripPasswords(isRecord(account) ? account : {});
  Reflect.deleteProperty(copy, 'updated_at');
  return copy;
}

export function mergePlatformAccounts(importedPlatforms = {}, importedAccounts = {}, { strategy = 'prefer_local', root = workspace() } = {}) {
  const importedPlatList = Array.isArray(importedPlatforms)
    ? importedPlatforms
    : Object.entries(importedPlatforms || {}).map(([id, item]) => ({ id, ...(isRecord(item) ? item : {}) }));
  const importedAcctList = Array.isArray(importedAccounts)
    ? importedAccounts
    : Object.entries(importedAccounts || {}).map(([id, item]) => ({ id, ...(isRecord(item) ? item : {}) }));

  const summary = {
    platforms_added: [],
    platforms_updated: [],
    accounts_added: [],
    accounts_updated: [],
    platform_conflicts: [],
    account_conflicts: [],
  };

  editPlatformStore((store) => {
    for (const item of importedPlatList) {
      if (!isRecord(item) || !item.id) continue;
      const pid = String(item.id).trim();
      const existing = store.platforms[pid];
      if (!existing) {
        putPlatform(store, pid, stripPasswords(item));
        summary.platforms_added.push(pid);
        continue;
      }
      if (stableJson(comparablePlatform(existing)) === stableJson(comparablePlatform(item))) continue;
      if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
        putPlatform(store, pid, stripPasswords(item));
        summary.platforms_updated.push(pid);
      } else {
        summary.platform_conflicts.push({
          id: pid,
          local: comparablePlatform(existing),
          incoming: comparablePlatform(item),
          diffs: diffFields(comparablePlatform(existing), comparablePlatform(item)),
        });
      }
    }

    for (const item of importedAcctList) {
      if (!isRecord(item) || !item.id) continue;
      const aid = String(item.id).trim();
      const existing = store.accounts[aid];
      const safeIncoming = stripPasswords(item);
      if (!existing) {
        putAccount(store, aid, safeIncoming);
        summary.accounts_added.push(aid);
        continue;
      }
      if (stableJson(comparableAccount(existing)) === stableJson(comparableAccount(item))) continue;
      if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
        const preservedPassword = typeof existing.password === 'string' ? existing.password : '';
        putAccount(store, aid, { ...safeIncoming, password: preservedPassword });
        summary.accounts_updated.push(aid);
      } else {
        summary.account_conflicts.push({
          id: aid,
          local: comparableAccount(existing),
          incoming: comparableAccount(item),
          diffs: diffFields(comparableAccount(existing), comparableAccount(item)),
        });
      }
    }
  }, root);

  return summary;
}

function mergeEnvironments(localConfig, incomingConfig, strategy) {
  const localEnvs = Array.isArray(localConfig?.environments) ? localConfig.environments : [];
  const incomingEnvs = Array.isArray(incomingConfig?.environments) ? incomingConfig.environments : [];
  const byKey = new Map();
  for (const env of localEnvs) {
    if (isRecord(env) && env.id) byKey.set(String(env.id), structuredClone(env));
  }
  const envConflicts = [];
  const envAdded = [];
  const envUpdated = [];

  for (const env of incomingEnvs) {
    if (!isRecord(env) || !env.id) continue;
    const eid = String(env.id);
    const existing = byKey.get(eid);
    if (!existing) {
      byKey.set(eid, stripPasswords(env));
      envAdded.push(eid);
      continue;
    }
    if (stableJson(stripPasswords(existing)) === stableJson(stripPasswords(env))) continue;
    if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
      byKey.set(eid, { ...existing, ...stripPasswords(env) });
      envUpdated.push(eid);
    } else {
      envConflicts.push({
        id: eid,
        local: stripPasswords(existing),
        incoming: stripPasswords(env),
        diffs: diffFields(stripPasswords(existing), stripPasswords(env)),
      });
    }
  }

  return {
    environments: [...byKey.values()],
    envAdded,
    envUpdated,
    envConflicts,
  };
}

function planSyncCases(localCases, incomingCases, effectiveStrategy) {
  const byInternal = new Map();
  const byId = new Map();
  const mergedCases = localCases.map((item) => {
    const internalId = ensureInternalId(item);
    const clone = withInternalId(item, internalId);
    byInternal.set(internalId, clone);
    byId.set(clone.id, clone);
    return clone;
  });

  const added = [];
  const updated = [];
  const skipped = [];
  const renumbered = [];
  const caseConflicts = [];
  const usedIds = new Set(mergedCases.map((item) => item.id));

  for (const rawIncoming of incomingCases) {
    if (!isRecord(rawIncoming)) continue;
    const incomingId = ensureInternalId(rawIncoming);
    const incoming = withInternalId(rawIncoming, incomingId);

    const existing = byInternal.get(incomingId) || byId.get(incoming.id);
    if (!existing) {
      let assignedId = String(incoming.id || '').trim();
      if (!assignedId || usedIds.has(assignedId)) {
        const previousId = assignedId;
        assignedId = allocateNextId(mergedCases, incoming.kind);
        usedIds.add(assignedId);
        renumbered.push({ from: previousId, to: assignedId, internal_id: incomingId });
        incoming.id = assignedId;
      } else {
        usedIds.add(assignedId);
      }
      mergedCases.push(incoming);
      byInternal.set(incomingId, incoming);
      byId.set(incoming.id, incoming);
      added.push(incoming.id);
      continue;
    }

    if (caseContentHash(existing) === caseContentHash(incoming)) {
      skipped.push(existing.id);
      continue;
    }

    if (effectiveStrategy === 'overwrite' || effectiveStrategy === 'prefer_incoming') {
      const replacement = withInternalId({ ...incoming, id: existing.id }, ensureInternalId(existing));
      const idx = mergedCases.findIndex((c) => c.id === existing.id);
      if (idx >= 0) mergedCases[idx] = replacement;
      byInternal.set(ensureInternalId(replacement), replacement);
      byId.set(replacement.id, replacement);
      updated.push(replacement.id);
    } else {
      caseConflicts.push({
        case_id: existing.id,
        internal_id: ensureInternalId(existing),
        incoming_id: incoming.id,
        local: existing,
        incoming,
        diffs: diffFields(comparableCase(existing), comparableCase(incoming)),
      });
    }
  }

  return { mergedCases, added, updated, skipped, renumbered, caseConflicts };
}

// Selection must match the eventual merge, including locally retained conflicts and prerequisite definitions.
export function validateProjectSyncCases(projectId, incomingCases, {
  existing, overwrite = false, strategy = 'prefer_local', root = workspace(), requirementRecords = null,
}) {
  const localCases = existing ? projectCases(projectId, { root }) : [];
  const planned = planSyncCases(localCases, incomingCases, overwrite ? 'overwrite' : strategy);
  if (planned.added.length || planned.updated.length) {
    validateSyncCaseSave(projectId, planned.mergedCases, {
      existing, requirementRecords: Array.isArray(requirementRecords) ? requirementRecords : null, root,
    });
  }
}

export function mergeProjectSync(
  projectId,
  incomingPayload,
  { overwrite = false, strategy = 'prefer_local', root = workspace(), source = '', requirementRecords = null } = {},
) {
  const docs = projectDocuments(projectId, root);
  const localConfig = docs.config || {};
  const localCases = projectCases(projectId, { root });
  const incomingConfig = isRecord(incomingPayload?.config) ? incomingPayload.config : {};
  const incomingCases = Array.isArray(incomingPayload?.cases) ? incomingPayload.cases : [];
  const effectiveStrategy = overwrite ? 'overwrite' : strategy;

  const envMerge = mergeEnvironments(localConfig, incomingConfig, effectiveStrategy);
  const nextConfig = { ...localConfig, environments: envMerge.environments };
  if (effectiveStrategy === 'overwrite' && Object.keys(incomingConfig).length > 0) {
    Object.assign(nextConfig, stripPasswords(incomingConfig), { environments: envMerge.environments });
  }

  const { mergedCases, added, updated, skipped, renumbered, caseConflicts } =
    planSyncCases(localCases, incomingCases, effectiveStrategy);

  if (added.length > 0 || updated.length > 0) {
    saveCases(projectId, mergedCases, {
      requirementRecords: Array.isArray(requirementRecords) ? requirementRecords : null,
      root,
    });
  }

  if (envMerge.envAdded.length > 0 || envMerge.envUpdated.length > 0 || overwrite) {
    setConfig(projectId, nextConfig, root);
  }

  const platformSummary = mergePlatformAccounts(
    incomingPayload?.platforms || {},
    incomingPayload?.accounts || {},
    { strategy: effectiveStrategy, root },
  );

  let conflictRecord = null;
  const totalConflicts =
    caseConflicts.length
    + envMerge.envConflicts.length
    + platformSummary.platform_conflicts.length
    + platformSummary.account_conflicts.length;

  if (totalConflicts > 0) {
    const idSeed = stableJson({ projectId, source, ts: now(), cases: caseConflicts.map((c) => c.case_id) });
    const conflictId = `sync-${createHash('sha256').update(idSeed).digest('hex').slice(0, 12)}`;
    conflictRecord = saveConflict({
      id: conflictId,
      project_id: projectId,
      status: 'pending',
      source: String(source || ''),
      case_conflicts: caseConflicts,
      environment_conflicts: envMerge.envConflicts,
      platform_conflicts: platformSummary.platform_conflicts,
      account_conflicts: platformSummary.account_conflicts,
    }, root);
  }

  return {
    project_id: projectId,
    added,
    updated,
    skipped,
    renumbered,
    environments_added: envMerge.envAdded,
    environments_updated: envMerge.envUpdated,
    platform_summary: platformSummary,
    conflict_id: conflictRecord?.id || null,
    conflicts: conflictRecord,
  };
}

export function resolve(conflictId, decisions = {}, { root = workspace() } = {}) {
  const conflict = getConflict(conflictId, root);
  if (conflict.status === 'resolved') return { conflict_id: conflictId, status: 'resolved', already_resolved: true };
  const projectId = conflict.project_id;
  const docs = projectDocuments(projectId, root);
  const currentCases = projectCases(projectId, { root });
  const nextCases = currentCases.map((item) => structuredClone(item));
  const caseChoices = isRecord(decisions.cases) ? decisions.cases : {};
  const envChoices = isRecord(decisions.environments) ? decisions.environments : {};
  const platChoices = isRecord(decisions.platforms) ? decisions.platforms : {};
  const acctChoices = isRecord(decisions.accounts) ? decisions.accounts : {};
  const defaultChoice = typeof decisions.default === 'string' ? decisions.default : 'local';

  let casesChanged = false;
  const applied = { cases: [], environments: [], platforms: [], accounts: [] };

  for (const item of conflict.case_conflicts ?? []) {
    const choice = caseChoices[item.case_id] ?? caseChoices[item.internal_id] ?? defaultChoice;
    if (choice === 'local' || choice === 'keep_local') {
      applied.cases.push({ case_id: item.case_id, resolution: 'local' });
      continue;
    }
    if (choice === 'incoming' || choice === 'use_incoming') {
      const idx = nextCases.findIndex((c) => c.id === item.case_id || (item.internal_id && ensureInternalId(c) === item.internal_id));
      const replacement = withInternalId({ ...structuredClone(item.incoming), id: item.case_id }, item.internal_id || ensureInternalId(item.incoming));
      if (idx >= 0) nextCases[idx] = replacement;
      else nextCases.push(replacement);
      casesChanged = true;
      applied.cases.push({ case_id: item.case_id, resolution: 'incoming' });
      continue;
    }
    if (choice === 'split' || choice === 'keep_both') {
      const freshId = allocateNextId(nextCases, item.incoming?.kind);
      const freshInternal = `uid-${createHash('sha256').update(`${freshId}:${now()}:${Math.random()}`).digest('hex').slice(0, 32)}`;
      const baseTitle = item.incoming?.title || item.incoming?.name || item.case_id;
      const splitCase = withInternalId({
        ...structuredClone(item.incoming),
        id: freshId,
        title: `${baseTitle}（同步分支）`,
      }, freshInternal);
      nextCases.push(splitCase);
      casesChanged = true;
      applied.cases.push({ case_id: item.case_id, new_case_id: freshId, resolution: 'split' });
      continue;
    }
    throw new Error(`不支持的用例冲突处理策略：${choice}`);
  }

  if (casesChanged) saveCases(projectId, nextCases, { root });

  if ((conflict.environment_conflicts ?? []).length > 0) {
    const config = structuredClone(docs.config || {});
    const envs = Array.isArray(config.environments) ? config.environments : [];
    let envChanged = false;
    for (const item of conflict.environment_conflicts) {
      const choice = envChoices[item.id] ?? defaultChoice;
      if (choice === 'incoming' || choice === 'use_incoming') {
        const idx = envs.findIndex((e) => e?.id === item.id);
        const mergedEnv = idx >= 0 ? { ...envs[idx], ...stripPasswords(item.incoming) } : stripPasswords(item.incoming);
        if (idx >= 0) envs[idx] = mergedEnv;
        else envs.push(mergedEnv);
        envChanged = true;
        applied.environments.push({ id: item.id, resolution: 'incoming' });
      } else {
        applied.environments.push({ id: item.id, resolution: 'local' });
      }
    }
    if (envChanged) setConfig(projectId, { ...config, environments: envs }, root);
  }

  for (const item of conflict.platform_conflicts ?? []) {
    const choice = platChoices[item.id] ?? defaultChoice;
    if (choice === 'incoming' || choice === 'use_incoming') {
      upsertPlatform(item.id, stripPasswords(item.incoming), root);
      applied.platforms.push({ id: item.id, resolution: 'incoming' });
    } else {
      applied.platforms.push({ id: item.id, resolution: 'local' });
    }
  }

  for (const item of conflict.account_conflicts ?? []) {
    const choice = acctChoices[item.id] ?? defaultChoice;
    if (choice === 'incoming' || choice === 'use_incoming') {
      const existing = getAccount(item.id, { includePassword: true, root });
      const preserved = typeof existing?.password === 'string' ? existing.password : '';
      upsertAccount(item.id, { ...stripPasswords(item.incoming), password: preserved }, root);
      applied.accounts.push({ id: item.id, resolution: 'incoming' });
    } else {
      applied.accounts.push({ id: item.id, resolution: 'local' });
    }
  }

  const updated = {
    ...conflict,
    status: 'resolved',
    resolved_at: now(),
    applied,
  };
  saveConflict(updated, root);
  return { conflict_id: conflictId, status: 'resolved', applied };
}

export function exportBoth(conflictId, targetPath = null, { root = workspace() } = {}) {
  const conflict = getConflict(conflictId, root);
  const destination = targetPath
    ? resolvePath(String(targetPath))
    : join(localPath(root), 'exports', `${conflict.id}-both.zip`);
  const entries = [
    { name: 'conflict.json', data: stableJson(stripPasswords(conflict)) },
    {
      name: 'local.json',
      data: stableJson({
        cases: (conflict.case_conflicts ?? []).map((c) => stripPasswords(c.local)),
        environments: (conflict.environment_conflicts ?? []).map((e) => stripPasswords(e.local)),
        platforms: (conflict.platform_conflicts ?? []).map((p) => stripPasswords(p.local)),
        accounts: (conflict.account_conflicts ?? []).map((a) => stripPasswords(a.local)),
      }),
    },
    {
      name: 'incoming.json',
      data: stableJson({
        cases: (conflict.case_conflicts ?? []).map((c) => stripPasswords(c.incoming)),
        environments: (conflict.environment_conflicts ?? []).map((e) => stripPasswords(e.incoming)),
        platforms: (conflict.platform_conflicts ?? []).map((p) => stripPasswords(p.incoming)),
        accounts: (conflict.account_conflicts ?? []).map((a) => stripPasswords(a.incoming)),
      }),
    },
  ];
  const bytes = packZip(entries, { deterministic: true });
  mkdirSync(dirname(destination), { recursive: true });
  atomicWrite(destination, bytes);
  return { conflict_id: conflict.id, path: destination, size: bytes.length };
}

export const load_platform_store = loadPlatformStore;
export const save_platform_entry = savePlatformEntry;
export const save_account_entry = saveAccountEntry;
export const strip_passwords = stripPasswords;
export const save_conflict = saveConflict;
export const get_conflict = getConflict;
export const list_conflicts = listConflicts;
export const ensure_internal_id = ensureInternalId;
export const comparable_case = comparableCase;
export const case_content_hash = caseContentHash;
export const diff_fields = diffFields;
export const merge_platform_accounts = mergePlatformAccounts;
export const merge_project_sync = mergeProjectSync;
export const export_both = exportBoth;
export const _referenced_account_ids = referencedAccountIds;
export const _referencedAccountIds = referencedAccountIds;
