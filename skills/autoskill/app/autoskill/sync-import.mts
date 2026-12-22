// Import sync packs, scan sync folders, defer active writes, and track processed hashes.
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve as resolvePath } from 'node:path';
import { ROOT, validateWithSchema } from './core/store.mts';
import { now } from './database.mts';
import { atomicWrite, canonicalPath, isDirectory, isFile, isInside, isRecord, readJson, sha256File, writeJson } from './files.mts';
import { fileStamp } from './file-changes.mts';
import { withNamedLock, withProjectLock } from './locking.mts';
import { localPath, syncDir, workspace } from './paths.mts';
import * as projectCatalog from './project-catalog.mts';
import { projectPath } from './projects.mts';
import { info as logInfo, warn as logWarn } from './runtime-log.mts';
import { MANIFEST, PLATFORM_ACCOUNTS, PASS_STATUSES, _manifestErrors, _safeMembers } from './share.mts';
import { ensureInternalId, mergePlatformAccounts, mergeProjectSync, referencedAccountIds, stripPasswords, validateProjectSyncCases } from './sync-conflicts.mts';
import { validateKnowledgeTargets, withSyncProjects } from './sync-project-target.mts';
import { openZip } from './zip.mts';

type Rec = Record<string, unknown>;
interface SyncState {
  processed: Record<string, Rec>;
  last_scan: Rec | null;
  history: Rec[];
}
interface KnowledgeFileEntry {
  rel: string;
  data: Buffer;
}
interface SyncProjectEntry {
  id: string;
  meta: Rec;
  config: Rec;
  cases: Rec[];
  requirementRecords: unknown;
  knowledgeFiles: KnowledgeFileEntry[];
}
interface PlatformStoreLike {
  platforms: Record<string, Rec>;
  accounts: Record<string, Rec & { platform_id?: string }>;
}
interface ParsedSyncPack {
  manifest: Rec & { projects?: Array<{ id: string }> };
  platformStore: PlatformStoreLike;
  projects: SyncProjectEntry[];
}
interface ScanResult {
  scanned: number;
  imported: Rec[];
  deferred: Rec[];
  skipped: Rec[];
  errors: Rec[];
}
interface ScanOptions {
  stableSeconds?: number;
  overwrite?: boolean;
  strategy?: string;
  root?: string;
  nowMs?: number;
}

export const PASS = PASS_STATUSES;
export const TEMP_SUFFIXES = new Set(['.tmp', '.part', '.crdownload', '.download', '.partial']);
export const DEFAULT_STABLE_SECONDS = 3.0;
export const DEFAULT_GRACE_SECONDS = 120.0;

function stateFile(rootDir = workspace()): string {
  return join(localPath(rootDir), 'sync-import-state.json');
}

function loadState(rootDir = workspace()): SyncState {
  const file = stateFile(rootDir);
  if (!isFile(file)) return { processed: {}, last_scan: null, history: [] };
  try {
    const data = readJson(file);
    if (!isRecord(data)) return { processed: {}, last_scan: null, history: [] };
    return {
      processed: isRecord(data.processed) ? data.processed as Record<string, Rec> : {},
      last_scan: isRecord(data.last_scan) ? data.last_scan : null,
      history: Array.isArray(data.history) ? data.history as Rec[] : [],
    };
  } catch {
    return { processed: {}, last_scan: null, history: [] };
  }
}

function saveState(state: SyncState, rootDir = workspace()): void {
  const file = stateFile(rootDir);
  mkdirSync(join(localPath(rootDir)), { recursive: true });
  writeJson(file, state);
}

function isTempFilename(name: unknown): boolean {
  const lower = String(name || '').toLowerCase();
  if (lower.startsWith('~$') || lower.startsWith('.')) return true;
  for (const suffix of TEMP_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

function archiveSha256(filePath: string): string {
  return sha256File(filePath);
}

export function status(rootDir = workspace()) {
  const state = loadState(rootDir);
  return {
    processed_count: Object.keys(state.processed || {}).length,
    last_scan: state.last_scan || null,
    history: Array.isArray(state.history) ? state.history.slice(-20) : [],
  };
}

function parseSyncPack(archivePath: string): ParsedSyncPack {
  const zip = openZip(archivePath);
  try {
    const bad = zip.testZip();
    if (bad !== null) throw new Error(`同步包校验失败：${bad}`);
    const members = _safeMembers(zip);
    if (!members.includes(MANIFEST)) throw new Error('同步包缺少 manifest.json');
    const manifest = JSON.parse(zip.read(MANIFEST).toString('utf8')) as ParsedSyncPack['manifest'];
    const errors = _manifestErrors(manifest, members);
    if (errors.length > 0) throw new Error(errors.join('；'));

    const platformStore = (members.includes(PLATFORM_ACCOUNTS)
      ? JSON.parse(zip.read(PLATFORM_ACCOUNTS).toString('utf8'))
      : { platforms: {}, accounts: {} }) as PlatformStoreLike;

    const projects: SyncProjectEntry[] = [];
    for (const item of manifest.projects ?? []) {
      const pid = item.id;
      const prefix = `projects/${pid}/`;
      const meta = (members.includes(`${prefix}project.json`) ? JSON.parse(zip.read(`${prefix}project.json`).toString('utf8')) : { id: pid }) as Rec;
      const config = (members.includes(`${prefix}config.json`) ? stripPasswords(JSON.parse(zip.read(`${prefix}config.json`).toString('utf8'))) : {}) as Rec;
      const cases = JSON.parse(members.includes(`${prefix}cases.json`) ? zip.read(`${prefix}cases.json`).toString('utf8') : '[]') as unknown;
      if (!Array.isArray(cases)) throw new Error(`项目 ${pid} 的 cases.json 必须是数组`);
      const caseSchemaPath = join(ROOT, 'references', 'case.schema.json');
      for (const caseItem of cases) {
        const errs = validateWithSchema(caseSchemaPath, caseItem) as Array<{ json_path?: string; message?: string }>;
        if (errs.length) throw new Error(`同步用例 ${pid} 结构无效：${errs[0]?.json_path}：${errs[0]?.message}`);
      }
      const requirementRecords: unknown = members.includes(`${prefix}analysis/requirements.json`)
        ? JSON.parse(zip.read(`${prefix}analysis/requirements.json`).toString('utf8'))
        : null;
      const knowledgeFiles: KnowledgeFileEntry[] = [];
      for (const member of members) {
        if (member.startsWith(`${prefix}knowledge/`)) {
          knowledgeFiles.push({ rel: member.slice(prefix.length), data: zip.read(member) });
        }
      }
      projects.push({ id: pid, meta, config, cases: cases as Rec[], requirementRecords, knowledgeFiles });
    }
    return { manifest, platformStore, projects };
  } finally {
    zip.close();
  }
}

export function importFile(
  archivePath: string,
  { overwrite = false, strategy = 'prefer_local', force = false, sourceName = '', root = workspace() }: {
    overwrite?: boolean;
    strategy?: string;
    force?: boolean;
    sourceName?: string;
    root?: string;
  } = {},
): Rec {
  const resolved = resolvePath(String(archivePath));
  if (!isFile(resolved)) throw new Error(`同步包不存在：${resolved}`);
  const digest = archiveSha256(resolved);

  return withNamedLock('sync-import', 'import', () => {
    const state = loadState(root);
    if (!force && Object.hasOwn(state.processed, digest)) {
      return {
        status: 'skipped',
        reason: 'duplicate',
        sha256: digest,
        path: resolved,
        previous: state.processed[digest],
      };
    }

    const parsed = parseSyncPack(resolved);
    const applyEntry = (entry: SyncProjectEntry): Rec => {
      const acctIds = referencedAccountIds(entry.config, entry.cases) as string[];
      const filteredPlatforms: Record<string, Rec> = {};
      const filteredAccounts: Record<string, Rec> = {};
      for (const acctId of acctIds) {
        const acct = parsed.platformStore?.accounts?.[acctId];
        if (acct) {
          filteredAccounts[acctId] = acct;
          if (acct.platform_id && parsed.platformStore?.platforms?.[acct.platform_id]) {
            filteredPlatforms[acct.platform_id] = parsed.platformStore.platforms[acct.platform_id]!;
          }
        }
      }

      const mergeResult = mergeProjectSync(
        entry.id,
        {
          config: entry.config,
          cases: entry.cases.map((c) => {
            const copy = structuredClone(c) as Rec;
            const ext: Rec = isRecord(copy.extensions) ? copy.extensions : {};
            ext.internal_id = ensureInternalId(copy);
            copy.extensions = ext;
            return copy;
          }),
          platforms: filteredPlatforms,
          accounts: filteredAccounts,
        },
        {
          overwrite,
          strategy,
          root,
          source: String(sourceName || '').trim() || basename(resolved),
          requirementRecords: (Array.isArray(entry.requirementRecords) ? entry.requirementRecords : null) as unknown[] | null,
        },
      ) as Rec;

      if (entry.knowledgeFiles.length > 0) {
        const targetDir = canonicalPath(projectPath(entry.id, root));
        const preferIncoming = overwrite || strategy === 'overwrite' || strategy === 'prefer_incoming';
        const conflicts: string[] = [];
        withProjectLock(entry.id, () => {
          for (const kf of entry.knowledgeFiles) {
            const out = join(targetDir, ...kf.rel.split('/'));
            if (!isInside(targetDir, canonicalPath(out))) throw new Error('知识文件路径无效');
            if (isFile(out)) {
              if (readFileSync(out).equals(kf.data)) continue;
              if (!preferIncoming) {
                conflicts.push(kf.rel);
                continue;
              }
            }
            mkdirSync(join(out, '..'), { recursive: true });
            atomicWrite(out, kf.data);
          }
        }, root);
        if (conflicts.length) mergeResult.knowledge_conflicts = conflicts;
      }
      return mergeResult;
    };
    const results = withSyncProjects(parsed.projects, root, (applyTarget) => {
      // Check every entry in scope before the first project's metadata or notes change.
      for (const entry of parsed.projects) {
        const existing = projectCatalog.exists(entry.id, null, root);
        validateProjectSyncCases(entry.id, entry.cases, { existing, overwrite, strategy, root, requirementRecords: (Array.isArray(entry.requirementRecords) ? entry.requirementRecords : null) as unknown[] | null });
        validateKnowledgeTargets(entry, existing, root);
      }
      return parsed.projects.map((entry) => applyTarget(entry, () => applyEntry(entry) as unknown as Rec[]) as unknown as Rec);
    }) as Rec[];

    if (parsed.projects.length === 0) {
      mergePlatformAccounts(parsed.platformStore?.platforms || {}, parsed.platformStore?.accounts || {}, { strategy, root });
    }

    const record: Rec = {
      path: resolved,
      sha256: digest,
      imported_at: now(),
      projects: results,
    };
    state.processed[digest] = { path: resolved, imported_at: record.imported_at };
    state.history = [...(state.history || []).slice(-49), record];
    saveState(state, root);
    logInfo('sync_import', '同步包导入成功', { path: resolved, sha256: digest, projects: results.map((r) => r.project_id), root });
    return { status: 'imported', ...record };
  }, root);
}

export function scan(
  directory: string | null = null,
  { stableSeconds = DEFAULT_STABLE_SECONDS, overwrite = false, strategy = 'prefer_local', root = workspace(), nowMs = Date.now() }: ScanOptions = {},
): ScanResult {
  const configured = directory === null || directory === undefined ? syncDir(root) : directory;
  if (!configured) return { scanned: 0, imported: [], deferred: [], skipped: [], errors: [] };
  const folder = resolvePath(String(configured));
  if (!isDirectory(folder)) return { scanned: 0, imported: [], deferred: [], skipped: [], errors: [] };
  const imported: Rec[] = [];
  const deferred: Rec[] = [];
  const skipped: Rec[] = [];
  const errors: Rec[] = [];
  let scanned = 0;

  for (const name of readdirSync(folder).sort()) {
    const full = join(folder, name);
    if (!isFile(full)) continue;
    if (isTempFilename(name) || !name.toLowerCase().endsWith('.zip')) continue;
    scanned += 1;
    const st = statSync(full);
    const ageSeconds = (nowMs - st.mtimeMs) / 1000;
    if (stableSeconds > 0 && ageSeconds < stableSeconds) {
      deferred.push({ path: full, reason: 'mtime_unstable', age_seconds: ageSeconds });
      continue;
    }
    const stamp = fileStamp(full);
    if (!stamp[1]) {
      deferred.push({ path: full, reason: 'stamp_unavailable' });
      continue;
    }
    try {
      const outcome = importFile(full, { overwrite, strategy, root });
      if (outcome.status === 'skipped') skipped.push(outcome);
      else {
        imported.push(outcome);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logWarn('sync_import', '同步包扫描导入失败', { path: full, error: msg, root });
      errors.push({ path: full, error: msg });
    }
  }

  withNamedLock('sync-import', 'state', () => {
    const state = loadState(root);
    state.last_scan = { directory: folder, at: now(), scanned, imported: imported.length, deferred: deferred.length, skipped: skipped.length, errors: errors.length };
    saveState(state, root);
  }, root);

  return { scanned, imported, deferred, skipped, errors };
}

export function autoscan({ directories = null, ...options }: { directories?: string | string[] | null } & ScanOptions = {}): ScanResult {
  const dirs = directories === null || directories === undefined
    ? [syncDir(options.root ?? workspace())]
    : (Array.isArray(directories) ? directories : [directories]);
  const combined: ScanResult = { scanned: 0, imported: [], deferred: [], skipped: [], errors: [] };
  for (const dir of dirs) {
    if (!dir) continue;
    const res = scan(dir, options);
    combined.scanned += res.scanned;
    combined.imported.push(...res.imported);
    combined.deferred.push(...res.deferred);
    combined.skipped.push(...res.skipped);
    combined.errors.push(...res.errors);
  }
  return combined;
}

export const import_file = importFile;
