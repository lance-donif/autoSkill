// Detect, store, merge, and resolve project sync conflicts without leaking passwords.
import { mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { now } from './database.mts';
import { atomicWrite, isDirectory, isFile, isRecord, readJson, sha256, shortSha256, stableJson, writeJson } from './files.mts';
import { withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import {
  getAccount,
  putAccount,
  putPlatform,
  upsertAccount,
  upsertPlatform,
  edit as editPlatformStore,} from './platform-accounts.mts';
import {
  cases as projectCases,
  projectDocuments,
  saveCases,
  setConfig,
  validateSyncCaseSave,
} from './projects.mts';
import { SENSITIVE_KEYS as BASE_SENSITIVE_KEYS, sanitizeSecrets } from './runtime-log.mts';
import { packZip } from './zip.mts';

type JsonRecord = Record<string, unknown>;
type CaseRecord = Parameters<typeof saveCases>[1][number];
interface FieldDiff {
  field: string;
  local: unknown;
  incoming: unknown;
}
interface IdConflict {
  id: string;
  local: JsonRecord;
  incoming: JsonRecord;
  diffs: FieldDiff[];
}
interface CaseConflict {
  case_id: string;
  internal_id: string;
  incoming_id: string;
  local: JsonRecord;
  incoming: JsonRecord;
  diffs: FieldDiff[];
}
interface ConflictRecord extends JsonRecord {
  id: string;
  project_id?: string;
  status?: string;
  source?: string;
  created_at?: string;
  updated_at?: string;
  case_conflicts?: CaseConflict[];
  environment_conflicts?: IdConflict[];
  platform_conflicts?: IdConflict[];
  account_conflicts?: IdConflict[];
}
interface PlatformStoreShape {
  platforms: Record<string, JsonRecord>;
  accounts: Record<string, JsonRecord>;
}

export const CONFLICT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SENSITIVE_KEYS = new Set([
  ...BASE_SENSITIVE_KEYS,
  'origins',
  'headers',
]);

export class ConflictNotFoundError extends Error {}

function conflictDir(rootDir: string = workspace()): string {
  return join(localPath(rootDir), 'sync-conflicts');
}

function conflictFile(conflictId: unknown, rootDir: string = workspace()): string {
  const clean = String(conflictId || '').trim();
  if (!CONFLICT_ID.test(clean)) throw new Error('冲突标识无效');
  return join(conflictDir(rootDir), `${clean}.json`);
}

export function stripPasswords(value: unknown): unknown {
  return sanitizeSecrets(value, { mode: 'strip', keys: SENSITIVE_KEYS });
}

function stripPasswordsRecord(value: unknown): JsonRecord {
  const stripped = stripPasswords(value);
  return isRecord(stripped) ? (stripped as JsonRecord) : {};
}


export function saveConflict(conflict: JsonRecord, rootDir: string = workspace()): ConflictRecord {
  if (!isRecord(conflict)) throw new Error('冲突记录必须是 JSON 对象');
  const id = String(conflict.id || '').trim() || `conflict-${shortSha256(stableJson(conflict), 12)}`;
  if (!CONFLICT_ID.test(id)) throw new Error('冲突标识无效');
  const payload: ConflictRecord = {
    ...structuredClone(conflict),
    id,
    updated_at: String(conflict.updated_at || now()),
    created_at: String(conflict.created_at || now()),
  };
  const file = conflictFile(id, rootDir);
  return withNamedLock('sync-conflict', id, () => {
    mkdirSync(dirname(file), { recursive: true });
    writeJson(file, payload);
    return payload;
  }, rootDir);
}

export function getConflict(conflictId: unknown, rootDir: string = workspace()): ConflictRecord {
  const file = conflictFile(conflictId, rootDir);
  return withNamedLock('sync-conflict', String(conflictId).trim(), () => {
    if (!isFile(file)) throw new ConflictNotFoundError(`同步冲突不存在：${String(conflictId)}`);
    return readJson(file) as ConflictRecord;
  }, rootDir);
}

export function listConflicts({ status = '', projectId = '' }: { status?: string; projectId?: string } = {}, rootDir: string = workspace()): ConflictRecord[] {
  const dir = conflictDir(rootDir);
  if (!isDirectory(dir)) return [];
  const items: ConflictRecord[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const item = readJson(join(dir, name));
      if (!isRecord(item)) continue;
      if (status && item.status !== status) continue;
      if (projectId && item.project_id !== projectId) continue;
      items.push(item as ConflictRecord);
    } catch {
      // Ignore corrupt conflict entries.
    }
  }
  return items.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

export function ensureInternalId(caseObj: unknown): string {
  if (!isRecord(caseObj)) return '';
  const rec = caseObj as JsonRecord;
  const extensions = isRecord(rec.extensions) ? (rec.extensions as JsonRecord) : null;
  if (extensions && typeof extensions.internal_id === 'string' && extensions.internal_id.trim()) {
    return extensions.internal_id.trim();
  }
  if (typeof rec.internal_id === 'string' && rec.internal_id.trim()) return rec.internal_id.trim();
  const seed = `${String(rec.id || '')}:${String(rec.title || rec.name || '')}:${String(rec.kind || '')}`;
  const digest = shortSha256(seed, 16);
  return `uid-${digest}`;
}

function withInternalId(caseObj: JsonRecord, internalId: string): JsonRecord {
  const copy = structuredClone(caseObj);
  if (!isRecord(copy.extensions)) copy.extensions = {};
  (copy.extensions as JsonRecord).internal_id = internalId;
  return copy;
}

function allocateNextId(existingCases: JsonRecord[], kind: unknown = 'ui'): string {
  const prefix = kind === 'api' ? 'TC-API-' : 'TC-UI-';
  const used = new Set(existingCases.map((c) => c.id));
  const nums = existingCases
    .map((c) => c.id)
    .filter((id): id is string => typeof id === 'string' && id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)))
    .map((id) => Number.parseInt(id.slice(prefix.length), 10));
  let idx = (nums.length ? Math.max(...nums) : 0) + 1;
  while (used.has(`${prefix}${String(idx).padStart(3, '0')}`)) {
    idx += 1;
  }
  return `${prefix}${String(idx).padStart(3, '0')}`;
}

function redactComparableRecord(value: unknown): JsonRecord {
  const redacted = sanitizeSecrets(value, { mode: 'strip', keys: BASE_SENSITIVE_KEYS });
  return isRecord(redacted) ? (redacted as JsonRecord) : {};
}

export function comparableCase(caseObj: unknown): JsonRecord {
  const copy = structuredClone(isRecord(caseObj) ? (caseObj as JsonRecord) : {});
  for (const field of ['id', 'internal_id', 'updated_at', 'created_at', 'last_run_at', 'last_result', 'edit_revision']) {
    Reflect.deleteProperty(copy, field);
  }
  return redactComparableRecord(copy);
}

export function caseContentHash(caseObj: unknown): string {
  return sha256(stableJson(comparableCase(caseObj)));
}

export function diffFields(left: unknown, right: unknown): FieldDiff[] {
  const a = isRecord(left) ? (left as JsonRecord) : {};
  const b = isRecord(right) ? (right as JsonRecord) : {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: FieldDiff[] = [];
  for (const key of [...keys].sort()) {
    const lv = Object.hasOwn(a, key) ? a[key] : undefined;
    const rv = Object.hasOwn(b, key) ? b[key] : undefined;
    if (stableJson(lv ?? null) !== stableJson(rv ?? null)) {
      diffs.push({ field: key, local: lv ?? null, incoming: rv ?? null });
    }
  }
  return diffs;
}

export function referencedAccountIds(configPayload: unknown = {}, casesList: unknown[] = []): string[] {
  const ids = new Set<string>();
  const cfg = isRecord(configPayload) ? (configPayload as JsonRecord) : null;
  if (cfg && Array.isArray(cfg.environments)) {
    for (const rawEnv of cfg.environments) {
      if (!isRecord(rawEnv)) continue;
      const env = rawEnv as JsonRecord;
      if (typeof env.default_account_id === 'string' && env.default_account_id.trim()) ids.add(env.default_account_id.trim());
      if (Array.isArray(env.account_ids)) {
        for (const accountId of env.account_ids) {
          if (typeof accountId === 'string' && accountId.trim()) ids.add(accountId.trim());
        }
      }
    }
  }
  for (const item of casesList ?? []) {
    if (!isRecord(item)) continue;
    const rec = item as JsonRecord;
    if (typeof rec.account_id === 'string' && rec.account_id.trim()) ids.add(rec.account_id.trim());
    const authOverride = isRecord(rec.extensions) && isRecord(rec.extensions.auth_override)
      ? rec.extensions.auth_override
      : null;
    if (authOverride && typeof authOverride.account_id === 'string' && authOverride.account_id.trim()) {
      ids.add(authOverride.account_id.trim());
    }
  }
  return [...ids].sort();
}

function comparablePlatform(platform: unknown): JsonRecord {
  const copy = stripPasswordsRecord(isRecord(platform) ? platform : {});
  Reflect.deleteProperty(copy, 'updated_at');
  return copy;
}

function comparableAccount(account: unknown): JsonRecord {
  const copy = stripPasswordsRecord(isRecord(account) ? account : {});
  Reflect.deleteProperty(copy, 'updated_at');
  return copy;
}

export function mergePlatformAccounts(
  importedPlatforms: unknown = {},
  importedAccounts: unknown = {},
  { strategy = 'prefer_local', root = workspace() }: { strategy?: string; root?: string } = {},
): {
  platforms_added: string[];
  platforms_updated: string[];
  accounts_added: string[];
  accounts_updated: string[];
  platform_conflicts: IdConflict[];
  account_conflicts: IdConflict[];
} {
  const platMap = isRecord(importedPlatforms) ? (importedPlatforms as JsonRecord) : {};
  const acctMap = isRecord(importedAccounts) ? (importedAccounts as JsonRecord) : {};
  const importedPlatList: unknown[] = Array.isArray(importedPlatforms)
    ? importedPlatforms
    : Object.entries(platMap).map(([id, item]) => ({ id, ...(isRecord(item) ? (item as JsonRecord) : {}) }));
  const importedAcctList: unknown[] = Array.isArray(importedAccounts)
    ? importedAccounts
    : Object.entries(acctMap).map(([id, item]) => ({ id, ...(isRecord(item) ? (item as JsonRecord) : {}) }));

  const summary = {
    platforms_added: [] as string[],
    platforms_updated: [] as string[],
    accounts_added: [] as string[],
    accounts_updated: [] as string[],
    platform_conflicts: [] as IdConflict[],
    account_conflicts: [] as IdConflict[],
  };

  editPlatformStore((rawStore: unknown) => {
    const store = rawStore as PlatformStoreShape;
    for (const rawItem of importedPlatList) {
      if (!isRecord(rawItem)) continue;
      const item = rawItem as JsonRecord;
      if (!item.id) continue;
      const pid = String(item.id).trim();
      const existing = store.platforms[pid];
      if (!existing) {
        putPlatform(store as unknown as Parameters<typeof putPlatform>[0], pid, stripPasswordsRecord(item));
        summary.platforms_added.push(pid);
        continue;
      }
      if (stableJson(comparablePlatform(existing)) === stableJson(comparablePlatform(item))) continue;
      if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
        putPlatform(store as unknown as Parameters<typeof putPlatform>[0], pid, stripPasswordsRecord(item));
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

    for (const rawItem of importedAcctList) {
      if (!isRecord(rawItem)) continue;
      const item = rawItem as JsonRecord;
      if (!item.id) continue;
      const aid = String(item.id).trim();
      const existing = store.accounts[aid];
      const safeIncoming = stripPasswordsRecord(item);
      if (!existing) {
        putAccount(store as unknown as Parameters<typeof putAccount>[0], aid, safeIncoming);
        summary.accounts_added.push(aid);
        continue;
      }
      if (stableJson(comparableAccount(existing)) === stableJson(comparableAccount(item))) continue;
      if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
        const preservedPassword = typeof existing.password === 'string' ? existing.password : '';
        putAccount(store as unknown as Parameters<typeof putAccount>[0], aid, { ...safeIncoming, password: preservedPassword });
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

function mergeEnvironments(localConfig: JsonRecord, incomingConfig: JsonRecord, strategy: string): {
  environments: JsonRecord[];
  envAdded: string[];
  envUpdated: string[];
  envConflicts: IdConflict[];
} {
  const localEnvs = Array.isArray(localConfig?.environments) ? localConfig.environments : [];
  const incomingEnvs = Array.isArray(incomingConfig?.environments) ? incomingConfig.environments : [];
  const byKey = new Map<string, JsonRecord>();
  for (const env of localEnvs) {
    if (isRecord(env) && env.id) byKey.set(String(env.id), structuredClone(env) as JsonRecord);
  }
  const envConflicts: IdConflict[] = [];
  const envAdded: string[] = [];
  const envUpdated: string[] = [];

  for (const env of incomingEnvs) {
    if (!isRecord(env) || !env.id) continue;
    const eid = String(env.id);
    const existing = byKey.get(eid);
    if (!existing) {
      byKey.set(eid, stripPasswordsRecord(env));
      envAdded.push(eid);
      continue;
    }
    if (stableJson(stripPasswords(existing)) === stableJson(stripPasswords(env))) continue;
    if (strategy === 'prefer_incoming' || strategy === 'overwrite') {
      byKey.set(eid, { ...existing, ...stripPasswordsRecord(env) });
      envUpdated.push(eid);
    } else {
      envConflicts.push({
        id: eid,
        local: stripPasswordsRecord(existing),
        incoming: stripPasswordsRecord(env),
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

function planSyncCases(localCases: JsonRecord[], incomingCases: unknown[], effectiveStrategy: string): {
  mergedCases: JsonRecord[];
  added: string[];
  updated: string[];
  skipped: string[];
  renumbered: Array<{ from: string; to: string; internal_id: string }>;
  caseConflicts: CaseConflict[];
} {
  const byInternal = new Map<string, JsonRecord>();
  const byId = new Map<string, JsonRecord>();
  const mergedCases = localCases.map((item) => {
    const internalId = ensureInternalId(item);
    const clone = withInternalId(item, internalId);
    byInternal.set(internalId, clone);
    byId.set(String(clone.id), clone);
    return clone;
  });

  const added: string[] = [];
  const updated: string[] = [];
  const skipped: string[] = [];
  const renumbered: Array<{ from: string; to: string; internal_id: string }> = [];
  const caseConflicts: CaseConflict[] = [];
  const usedIds = new Set(mergedCases.map((item) => String(item.id)));

  for (const rawIncoming of incomingCases) {
    if (!isRecord(rawIncoming)) continue;
    const incomingId = ensureInternalId(rawIncoming);
    const incoming = withInternalId(rawIncoming as JsonRecord, incomingId);

    const existing = byInternal.get(incomingId) || byId.get(String(incoming.id));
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
      byId.set(String(incoming.id), incoming);
      added.push(String(incoming.id));
      continue;
    }

    if (caseContentHash(existing) === caseContentHash(incoming)) {
      skipped.push(String(existing.id));
      continue;
    }

    if (effectiveStrategy === 'overwrite' || effectiveStrategy === 'prefer_incoming') {
      const replacement = withInternalId({ ...incoming, id: existing.id }, ensureInternalId(existing));
      const idx = mergedCases.findIndex((c) => c.id === existing.id);
      if (idx >= 0) mergedCases[idx] = replacement;
      byInternal.set(ensureInternalId(replacement), replacement);
      byId.set(String(replacement.id), replacement);
      updated.push(String(replacement.id));
    } else {
      caseConflicts.push({
        case_id: String(existing.id),
        internal_id: ensureInternalId(existing),
        incoming_id: String(incoming.id),
        local: existing,
        incoming,
        diffs: diffFields(comparableCase(existing), comparableCase(incoming)),
      });
    }
  }

  return { mergedCases, added, updated, skipped, renumbered, caseConflicts };
}

// Selection must match the eventual merge, including locally retained conflicts and prerequisite definitions.
export function validateProjectSyncCases(
  projectId: string,
  incomingCases: unknown[],
  {
    existing,
    overwrite = false,
    strategy = 'prefer_local',
    root = workspace(),
    requirementRecords = null,
  }: {
    existing: boolean;
    overwrite?: boolean;
    strategy?: string;
    root?: string;
    requirementRecords?: unknown[] | null;
  },
): void {
  const localCases = (existing ? projectCases(projectId, { root }) : []) as JsonRecord[];
  const planned = planSyncCases(localCases, incomingCases, overwrite ? 'overwrite' : strategy);
  if (planned.added.length || planned.updated.length) {
    validateSyncCaseSave(projectId, planned.mergedCases as CaseRecord[], {
      existing, requirementRecords: Array.isArray(requirementRecords) ? requirementRecords : null, root,
    });
  }
}

export function mergeProjectSync(
  projectId: string,
  incomingPayload: unknown,
  {
    overwrite = false,
    strategy = 'prefer_local',
    root = workspace(),
    source = '',
    requirementRecords = null,
  }: {
    overwrite?: boolean;
    strategy?: string;
    root?: string;
    source?: string;
    requirementRecords?: unknown[] | null;
  } = {},
): Record<string, unknown> {
  const incomingObj = isRecord(incomingPayload) ? (incomingPayload as JsonRecord) : {};
  const docs = projectDocuments(projectId, root) as { config?: JsonRecord };
  const localConfig = docs.config || {};
  const localCases = projectCases(projectId, { root }) as JsonRecord[];
  const incomingConfig = isRecord(incomingObj.config) ? (incomingObj.config as JsonRecord) : {};
  const incomingCases = Array.isArray(incomingObj.cases) ? incomingObj.cases : [];
  const effectiveStrategy = overwrite ? 'overwrite' : strategy;

  const envMerge = mergeEnvironments(localConfig, incomingConfig, effectiveStrategy);
  const nextConfig: JsonRecord = { ...localConfig, environments: envMerge.environments };
  if (effectiveStrategy === 'overwrite' && Object.keys(incomingConfig).length > 0) {
    Object.assign(nextConfig, stripPasswordsRecord(incomingConfig), { environments: envMerge.environments });
  }

  const { mergedCases, added, updated, skipped, renumbered, caseConflicts } =
    planSyncCases(localCases, incomingCases, effectiveStrategy);

  if (added.length > 0 || updated.length > 0) {
    saveCases(projectId, mergedCases as CaseRecord[], {
      requirementRecords: Array.isArray(requirementRecords) ? requirementRecords : null,
      root,
    });
  }

  if (envMerge.envAdded.length > 0 || envMerge.envUpdated.length > 0 || effectiveStrategy === 'overwrite') {
    setConfig(projectId, nextConfig, root);
  }

  const platformSummary = mergePlatformAccounts(
    incomingObj.platforms || {},
    incomingObj.accounts || {},
    { strategy: effectiveStrategy, root },
  );

  let conflictRecord: ConflictRecord | null = null;
  const totalConflicts =
    caseConflicts.length
    + envMerge.envConflicts.length
    + platformSummary.platform_conflicts.length
    + platformSummary.account_conflicts.length;

  if (totalConflicts > 0) {
    const idSeed = stableJson({ projectId, source, ts: now(), cases: caseConflicts.map((c) => c.case_id) });
    const conflictId = `sync-${shortSha256(idSeed, 12)}`;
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

export function resolve(
  conflictId: unknown,
  decisions: JsonRecord = {},
  { root = workspace() }: { root?: string } = {},
): Record<string, unknown> {
  const conflict = getConflict(conflictId, root);
  if (conflict.status === 'resolved') return { conflict_id: conflictId, status: 'resolved', already_resolved: true };
  const projectId = String(conflict.project_id ?? '');
  const docs = projectDocuments(projectId, root) as { config?: JsonRecord };
  const currentCases = projectCases(projectId, { root }) as JsonRecord[];
  const nextCases = currentCases.map((item) => structuredClone(item));
  const caseChoices = isRecord(decisions.cases) ? (decisions.cases as JsonRecord) : {};
  const envChoices = isRecord(decisions.environments) ? (decisions.environments as JsonRecord) : {};
  const platChoices = isRecord(decisions.platforms) ? (decisions.platforms as JsonRecord) : {};
  const acctChoices = isRecord(decisions.accounts) ? (decisions.accounts as JsonRecord) : {};
  const defaultChoice = typeof decisions.default === 'string' ? decisions.default : 'local';

  let casesChanged = false;
  const applied: {
    cases: Array<{ case_id: string; resolution: string; new_case_id?: string }>;
    environments: Array<{ id: string; resolution: string }>;
    platforms: Array<{ id: string; resolution: string }>;
    accounts: Array<{ id: string; resolution: string }>;
  } = { cases: [], environments: [], platforms: [], accounts: [] };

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
      else {
        nextCases.push(replacement);
      }
      casesChanged = true;
      applied.cases.push({ case_id: item.case_id, resolution: 'incoming' });
      continue;
    }
    if (choice === 'split' || choice === 'keep_both') {
      const freshId = allocateNextId(nextCases, item.incoming?.kind);
      const freshInternal = `uid-${shortSha256(`${freshId}:${now()}:${Math.random()}`, 32)}`;
      const baseTitle = String(item.incoming?.title || item.incoming?.name || item.case_id);
      const clonedIncoming = structuredClone(item.incoming);
      Reflect.deleteProperty(clonedIncoming, 'case_key');
      if (isRecord(clonedIncoming.extensions)) {
        Reflect.deleteProperty(clonedIncoming.extensions, 'case_key');
      }
      const splitCase = withInternalId({
        ...clonedIncoming,
        id: freshId,
        title: `${baseTitle}（同步分支）`,
      }, freshInternal);
      nextCases.push(splitCase);
      casesChanged = true;
      applied.cases.push({ case_id: item.case_id, new_case_id: freshId, resolution: 'split' });
      continue;
    }
    throw new Error(`不支持的用例冲突处理策略：${String(choice)}`);
  }

  if (casesChanged) saveCases(projectId, nextCases as CaseRecord[], { root });

  const envConflicts = conflict.environment_conflicts ?? [];
  if (envConflicts.length > 0) {
    const config = structuredClone(docs.config || {});
    const envs = (Array.isArray(config.environments) ? config.environments : []) as JsonRecord[];
    let envChanged = false;
    for (const item of envConflicts) {
      const choice = envChoices[item.id] ?? defaultChoice;
      if (choice === 'incoming' || choice === 'use_incoming') {
        const idx = envs.findIndex((e) => e?.id === item.id);
        const existingEnv = idx >= 0 ? envs[idx] : undefined;
        const mergedEnv = existingEnv ? { ...existingEnv, ...stripPasswordsRecord(item.incoming) } : stripPasswordsRecord(item.incoming);
        if (idx >= 0) envs[idx] = mergedEnv;
        else {
          envs.push(mergedEnv);
        }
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
      upsertPlatform(item.id, stripPasswordsRecord(item.incoming), root);
      applied.platforms.push({ id: item.id, resolution: 'incoming' });
    } else {
      applied.platforms.push({ id: item.id, resolution: 'local' });
    }
  }

  for (const item of conflict.account_conflicts ?? []) {
    const choice = acctChoices[item.id] ?? defaultChoice;
    if (choice === 'incoming' || choice === 'use_incoming') {
      const existing = getAccount(item.id, { includePassword: true, root }) as JsonRecord | null;
      const preserved = typeof existing?.password === 'string' ? existing.password : '';
      upsertAccount(item.id, { ...stripPasswordsRecord(item.incoming), password: preserved }, root);
      applied.accounts.push({ id: item.id, resolution: 'incoming' });
    } else {
      applied.accounts.push({ id: item.id, resolution: 'local' });
    }
  }

  const updated: ConflictRecord = {
    ...conflict,
    status: 'resolved',
    resolved_at: now(),
    applied,
  };
  saveConflict(updated, root);
  return { conflict_id: conflictId, status: 'resolved', applied };
}

export function exportBoth(
  conflictId: unknown,
  targetPath: unknown = null,
  { root = workspace() }: { root?: string } = {},
): { conflict_id: string; path: string; size: number } {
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

export const case_content_hash = caseContentHash;
export const diff_fields = diffFields;
