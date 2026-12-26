// Export and import portable full/sync project share archives without secret leaks.
import { textOrEmpty } from './core/text.mts';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { RESERVED as DELETED_CASE_IDS_FILE } from './case-catalog.mts';
import { hasRealAssertion, ROOT, validateWithSchema } from './core/store.mts';
import { newId, now, storage, transaction } from './database.mts';
import { validateProject as validateDomainProject } from './domain.mts';
import { resultCurrent } from './execution-inputs.mts';
import { atomicWrite, isDirectory, isFile, isInside, isRecord, sha256, stableJson } from './files.mts';
import { localPath, projectsDir, workspace } from './paths.mts';
import { listAccounts, listPlatforms } from './platform-accounts.mts';
import * as projectCatalog from './project-catalog.mts';
import {
  ID as PROJECT_ID,
  cases as readProjectCases,
  listProjects,
  projectDocuments,
  projectPath,
  saveCases,
  setAuth,
  setConfig,
  createProject,
  deleteProject,
} from './projects.mts';
import { latestPublishedResults } from './published-case-results.mts';
import { names as listSecretNames, references as secretReferences } from './secrets.mts';
import { ensureInternalId, mergePlatformAccounts, referencedAccountIds, stripPasswords } from './sync-conflicts.mts';
import { copyWindowsDacl } from './win32.mts';
import { openZip, packZip } from './zip.mts';

export const MANIFEST = 'manifest.json';
export const PLATFORM_ACCOUNTS = 'platform-accounts.json';
export const PASS_STATUSES = new Set(['pass', 'passed', 'ok', 'success']);
export const SKIP_DIRS = new Set(['__pycache__', '.git', 'node_modules', '.venv']);
export const DERIVED_DOCUMENTS = new Set(['cases.csv', 'cases.xlsx']);
const PROJECT_SKIP_FILES = new Set([
  'project.json',
  'config.json',
  'qa-config.json',
  'auth.json',
  'cases.json',
  'testcases/functional-cases.json',
  'testcases/api-cases.json',
  DELETED_CASE_IDS_FILE,
  'cases.csv',
  'cases.xlsx',
]);
const PROJECT_TABLES = [
  { table: 'projects', col: 'id' },
  { table: 'project_documents', col: 'project_id' },
  { table: 'cases', col: 'project_id' },
  { table: 'case_definitions', col: 'project_id' },
  { table: 'deleted_cases', col: 'project_id' },
  { table: 'tasks', col: 'project_id' },
] as const;

type TableSnapshot = { table: string; col: string; rows: Array<Record<string, SQLInputValue>> };

type JsonRecord = Record<string, unknown>;
type ZipReader = ReturnType<typeof openZip>;
type CaseItem = JsonRecord & { id: string; kind?: string; extensions?: JsonRecord; assertions?: JsonRecord; last_result?: unknown; status?: unknown };

interface PackOptions {
  syncOnly?: boolean;
  caseIds?: string[] | null;
  includeEnvironments?: boolean;
  includePlatformAccounts?: boolean;
  root?: string;
}

interface ManifestProject {
  id: string;
  name: string;
  case_count: number;
  sync_only: boolean;
  required_secrets: string[];
}

function normalizeRel(rel: unknown): string {
  return String(rel || '').replaceAll('\\', '/').replace(/^\/+/, '');
}

function isSafeRel(rel: unknown): boolean {
  const norm = normalizeRel(rel);
  if (!norm || norm.includes('\0') || /^[a-z]:/i.test(norm)) return false;
  const parts = norm.split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

function archiveFile(
  outputPath: unknown,
  suffix = '.zip',
  { mode = 'pack', root = workspace() }: { mode?: string; root?: string } = {},
): string {
  const name = () => `${mode}-${newId('share')}${suffix}`;
  if (outputPath === null || outputPath === undefined) return join(localPath(root), 'exports', name());
  const raw = String(outputPath).trim();
  if (!raw) throw new Error('归档输出路径不能为空');
  const target = resolvePath(raw);
  if (isDirectory(target) || raw.endsWith('/') || (process.platform === 'win32' && raw.endsWith('\\'))) {
    return join(target, name());
  }
  return raw.toLowerCase().endsWith(suffix) ? target : target + suffix;
}

function collectProjectExtras(projectDir: string): Array<{ arcRel: string; full: string }> {
  const files: Array<{ arcRel: string; full: string }> = [];
  const rootReal = resolvePath(projectDir);
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(current, entry.name);
      if (!isInside(rootReal, full)) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(rootReal, full).replaceAll('\\', '/');
      if (PROJECT_SKIP_FILES.has(rel) || DERIVED_DOCUMENTS.has(rel)) continue;
      if (rel.startsWith('domain/staging/')) continue;
      files.push({ arcRel: rel, full });
    }
  };
  if (isDirectory(rootReal)) walk(rootReal);
  return files.sort((a, b) => a.arcRel.localeCompare(b.arcRel));
}

function projectSecretRefs(project: { auth?: JsonRecord; config?: JsonRecord; cases?: CaseItem[] }): string[] {
  const refs = new Set<string>();
  const secretsObj = isRecord(project.auth?.secrets) ? project.auth.secrets : {};
  for (const val of Object.values(secretsObj)) {
    if (typeof val === 'string' && val.trim()) refs.add(val.trim());
  }
  for (const ref of secretReferences({ config: project.config, cases: project.cases || [] })) {
    refs.add(ref);
  }
  return [...refs].sort();
}

function passedCaseIdsFromDb(projectId: string, casesList: CaseItem[], rootDir: string): Set<string> {
  const latest = latestPublishedResults(projectId, casesList, rootDir, { includeLoad: true }) as Record<string, JsonRecord | undefined>;
  const passed = new Set<string>();
  for (const item of casesList) {
    const row = latest[item.id];
    // Imported older cases can lack local history or hashed receipts. Never let their
    // stored status override a newer verdict for the same published definition.
    const status = row ? row.status : (item.last_result || item.status);
    if (!PASS_STATUSES.has(String(status || '').toLowerCase())) continue;
    if (row?.case_content_hash && !resultCurrent(projectId, item, row, { root: rootDir })) continue;
    passed.add(item.id);
  }
  return passed;
}

function selectCasesForSync(projectId: string, casesList: CaseItem[], rootDir: string): CaseItem[] {
  const passedDb = passedCaseIdsFromDb(projectId, casesList, rootDir);
  const passed: CaseItem[] = [];
  for (const item of casesList) {
    if (!isRecord(item) || !passedDb.has(item.id)) continue;
    if (item.kind === 'api' && !hasRealAssertion(item.assertions as Parameters<typeof hasRealAssertion>[0])) continue;
    const copy = structuredClone(item) as CaseItem;
    if (!isRecord(copy.extensions)) copy.extensions = {};
    copy.extensions.internal_id = ensureInternalId(copy);
    passed.push(copy);
  }
  return passed;
}

function buildArchiveEntries(
  projectIds: string[] | null,
  { syncOnly = false, caseIds = null, includeEnvironments = true, includePlatformAccounts = true, root = workspace() }: PackOptions = {},
) {
  const selectedIds: string[] = projectIds?.length
    ? projectIds.map((id) => String(id).trim()).filter(Boolean)
    : listProjects(root).map((item) => String(item.id));
  if (!selectedIds.length) throw new Error('没有可打包的项目');

  const allowedCaseIds = Array.isArray(caseIds) && caseIds.length > 0
    ? new Set(caseIds.map((id) => String(id).trim()).filter(Boolean))
    : null;
  const entries: Array<{ name: string; data: string | Buffer }> = [];
  const manifestProjects: ManifestProject[] = [];
  const accountIdRefs = new Set<string>();

  for (const projectId of selectedIds) {
    const docs = projectDocuments(projectId, root);
    const projectDir = projectPath(projectId, root);
    const allCases = readProjectCases(projectId, { root }) as CaseItem[];
    const scopedCases = allowedCaseIds
      ? allCases.filter((item) => allowedCaseIds.has(String(item.id || '')))
      : allCases;
    const selectedCases = syncOnly
      ? selectCasesForSync(projectId, scopedCases, root)
      : scopedCases.map((c) => {
          const copy = structuredClone(c) as CaseItem;
          const extensions: JsonRecord = isRecord(copy.extensions) ? copy.extensions : {};
          extensions.internal_id = ensureInternalId(copy);
          copy.extensions = extensions;
          return copy;
        });

    const safeAuth = (stripPasswords(docs.auth || {}) ?? {}) as JsonRecord;
    const safeConfig = (stripPasswords(docs.config || {}) ?? {}) as JsonRecord;
    if (includeEnvironments === false) {
      Reflect.deleteProperty(safeConfig, 'environments');
      Reflect.deleteProperty(safeConfig, 'active_environment_id');
      Reflect.deleteProperty(safeConfig, 'active_account_id');
    }
    const safeMeta = (stripPasswords(docs.metadata || {}) ?? {}) as JsonRecord;

    entries.push({ name: `projects/${projectId}/project.json`, data: stableJson(safeMeta) });
    entries.push({ name: `projects/${projectId}/config.json`, data: stableJson(safeConfig) });
    entries.push({ name: `projects/${projectId}/auth.json`, data: stableJson(safeAuth) });
    entries.push({ name: `projects/${projectId}/cases.json`, data: stableJson(selectedCases) });

    for (const acctId of referencedAccountIds(safeConfig, selectedCases)) {
      accountIdRefs.add(acctId);
    }

    if (!syncOnly) {
      for (const extra of collectProjectExtras(projectDir)) {
        entries.push({ name: `projects/${projectId}/${extra.arcRel}`, data: readFileSync(extra.full) });
      }
    } else {
      const reqFile = join(projectDir, 'analysis', 'requirements.json');
      if (isFile(reqFile)) {
        entries.push({ name: `projects/${projectId}/analysis/requirements.json`, data: readFileSync(reqFile) });
      }
      const knowledgeDir = join(projectDir, 'knowledge');
      if (isDirectory(knowledgeDir)) {
        for (const extra of collectProjectExtras(knowledgeDir)) {
          entries.push({ name: `projects/${projectId}/knowledge/${extra.arcRel}`, data: readFileSync(extra.full) });
        }
      }
    }

    manifestProjects.push({
      id: projectId,
      name: String(safeMeta.name || projectId),
      case_count: selectedCases.length,
      sync_only: syncOnly,
      required_secrets: projectSecretRefs({ auth: safeAuth, config: safeConfig, cases: selectedCases }),
    });
  }

  if (includePlatformAccounts) {
    const allPlatforms = listPlatforms(root);
    const allAccounts = listAccounts({ includePassword: false, includeShared: false, root });
    const filteredAccounts = syncOnly
      ? allAccounts.filter((acct) => accountIdRefs.has(acct.id))
      : allAccounts;
    const platIds = new Set(filteredAccounts.map((a) => a.platform_id).filter(Boolean));
    const filteredPlatforms = syncOnly
      ? allPlatforms.filter((p) => platIds.has(p.id))
      : allPlatforms;
    const payload = {
      schema: 1,
      platforms: Object.fromEntries(filteredPlatforms.map((p) => [p.id, stripPasswords(p)])),
      accounts: Object.fromEntries(filteredAccounts.map((a) => [a.id, stripPasswords(a)])),
    };
    entries.push({ name: PLATFORM_ACCOUNTS, data: stableJson(payload) });
  }

  const manifest = {
    schema_version: 2,
    format: syncOnly ? 'autoskill-sync-pack' : 'autoskill-share-pack',
    mode: syncOnly ? 'sync' : 'full',
    created_at: now(),
    projects: manifestProjects,
  };
  entries.unshift({ name: MANIFEST, data: stableJson(manifest) });
  return { entries, manifest };
}

export function pack(
  outputPath: unknown = null,
  projectIds: string[] | null = null,
  { syncOnly = false, caseIds = null, includeEnvironments = true, includePlatformAccounts = true, root = workspace() }: PackOptions = {},
) {
  const destination = archiveFile(outputPath, '.zip', { mode: syncOnly ? 'sync' : 'full', root });
  const { entries, manifest } = buildArchiveEntries(projectIds, {
    syncOnly,
    caseIds,
    includeEnvironments,
    includePlatformAccounts,
    root,
  });
  const bytes = packZip(entries, { deterministic: true });
  mkdirSync(dirname(destination), { recursive: true });
  atomicWrite(destination, bytes);
  return {
    path: destination,
    size: bytes.length,
    mode: manifest.mode,
    projects: manifest.projects,
    sha256: sha256(bytes),
  };
}

export function packFull(outputPath: unknown, projectIds: string[] | null = null, options: PackOptions = {}) {
  return pack(outputPath, projectIds, { ...options, syncOnly: false });
}

export function packSync(outputPath: unknown, projectIds: string[] | null = null, options: PackOptions = {}) {
  return pack(outputPath, projectIds, { ...options, syncOnly: true });
}

export function _safeMembers(zip: ZipReader): string[] {
  const members: string[] = [];
  for (const name of zip.namelist()) {
    const clean = normalizeRel(name);
    if (!isSafeRel(clean)) throw new Error(`归档成员路径不安全：${name}`);
    members.push(clean);
  }
  return members;
}

export function _manifestErrors(manifest: unknown, members: string[]): string[] {
  const errors: string[] = [];
  if (!isRecord(manifest)) return ['归档 manifest.json 必须是 JSON 对象'];
  if (!Array.isArray(manifest.projects)) errors.push('归档 manifest.json 缺少 projects 数组');
  const memberSet = new Set(members);
  const projects = Array.isArray(manifest.projects) ? manifest.projects : [];
  for (const item of projects) {
    if (!isRecord(item) || typeof item.id !== 'string' || !PROJECT_ID.test(item.id)) {
      errors.push(`项目标识无效：${isRecord(item) ? textOrEmpty(item.id) : ''}`);
      continue;
    }
    if (!memberSet.has(`projects/${item.id}/project.json`)) {
      errors.push(`缺少项目元文件：projects/${item.id}/project.json`);
    }
  }
  return errors;
}

function readJsonMember(zip: ZipReader, name: string): unknown {
  const raw = zip.read(name).toString('utf8');
  return JSON.parse(raw);
}

function snapshotProjectDb(projectId: string, rootDir: string): TableSnapshot[] {
  return storage(3, (connection: DatabaseSync) => PROJECT_TABLES.map(({ table, col }) => ({
    table,
    col,
    rows: connection.prepare(`SELECT * FROM ${table} WHERE ${col} = ?`).all(projectId) as Array<Record<string, SQLInputValue>>,
  })), { root: rootDir }) as TableSnapshot[];
}

function restoreProjectDb(projectId: string, snapshots: TableSnapshot[], rootDir: string): void {
  storage(3, (connection: DatabaseSync) => transaction(connection, () => {
    for (let i = PROJECT_TABLES.length - 1; i >= 0; i -= 1) {
      const { table, col } = PROJECT_TABLES[i]!;
      connection.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(projectId);
    }
    for (const snap of snapshots) {
      for (const row of snap.rows) {
        const cols = Object.keys(row);
        if (!cols.length) continue;
        const quotedCols = cols.map((c) => `"${c.replaceAll('"', '""')}"`).join(', ');
        const placeholders = cols.map(() => '?').join(', ');
        const values = cols.map((c) => row[c] ?? null);
        connection.prepare(`INSERT INTO ${snap.table} (${quotedCols}) VALUES (${placeholders})`).run(...values);
      }
    }
  }), { root: rootDir });
}

export function _validateImport(archivePath: string, _rootDir = workspace()) {
  const zip = openZip(archivePath);
  try {
    const members = _safeMembers(zip);
    if (!members.includes(MANIFEST)) throw new Error('分享包缺少 manifest.json');
    const manifest = readJsonMember(zip, MANIFEST) as { projects?: Array<{ id: string }> };
    const errors = _manifestErrors(manifest, members);
    if (errors.length > 0) throw new Error(errors.join('；'));
    const byProject = new Map<string, string[]>();
    for (const member of members) {
      if (!member.startsWith('projects/')) continue;
      const parts = member.split('/');
      if (parts.length < 3) continue;
      const pid = parts[1] ?? '';
      let list = byProject.get(pid);
      if (!list) {
        list = [];
        byProject.set(pid, list);
      }
      list.push(member);
    }
    return { manifest, members, byProject };
  } finally {
    zip.close();
  }
}

function _importProject(zip: ZipReader, projectId: string, members: string[], overwrite: boolean, rootDir: string) {
  const prefix = `projects/${projectId}/`;
  const hasProject = projectCatalog.exists(projectId, null, rootDir);
  if (hasProject && !overwrite) return null;

  const metaRaw = members.includes(`${prefix}project.json`) ? readJsonMember(zip, `${prefix}project.json`) : { id: projectId, name: projectId };
  const meta = isRecord(metaRaw) ? metaRaw : { id: projectId, name: projectId };
  const configRaw = members.includes(`${prefix}config.json`) ? stripPasswords(readJsonMember(zip, `${prefix}config.json`)) : {};
  const config = isRecord(configRaw) ? configRaw : {};
  const authRaw = members.includes(`${prefix}auth.json`) ? stripPasswords(readJsonMember(zip, `${prefix}auth.json`)) : {};
  const auth = isRecord(authRaw) ? authRaw : {};
  const importedCases = members.includes(`${prefix}cases.json`) ? readJsonMember(zip, `${prefix}cases.json`) : [];
  if (!Array.isArray(importedCases)) throw new Error(`项目 ${projectId} 的 cases.json 必须是数组`);
  const caseSchemaPath = join(ROOT, 'references', 'case.schema.json');
  for (const item of importedCases) {
    const errs = validateWithSchema(caseSchemaPath, item);
    if (errs.length && errs[0]) throw new Error(`导入用例 ${projectId} 结构无效：${errs[0].json_path}：${errs[0].message}`);
  }

  const normalizedCases = importedCases.map((c) => {
    const copy = structuredClone(c) as CaseItem;
    const extensions: JsonRecord = isRecord(copy.extensions) ? copy.extensions : {};
    extensions.internal_id = ensureInternalId(copy);
    copy.extensions = extensions;
    return copy;
  });
  const requirementRecords = members.includes(`${prefix}analysis/requirements.json`)
    ? readJsonMember(zip, `${prefix}analysis/requirements.json`)
    : null;
  const plannedTargetDir = join(projectsDir(rootDir), projectId);
  const extraMembers: Array<{ rel: string; data: Buffer }> = [];
  for (const member of members) {
    if (!member.startsWith(prefix)) continue;
    const rel = member.slice(prefix.length);
    if (!rel || PROJECT_SKIP_FILES.has(rel) || DERIVED_DOCUMENTS.has(rel)) {
      continue;
    }
    if (!isSafeRel(rel) || !isInside(plannedTargetDir, join(plannedTargetDir, ...rel.split('/')))) {
      throw new Error(`项目内路径越界：${rel}`);
    }
    extraMembers.push({ rel, data: zip.read(member) });
  }

  let backupDir: string | null = null;
  let originalDir: string | null = null;
  let dbSnapshot: TableSnapshot[] | null = null;
  let movedReports = false;
  let preservedReportsSrc: string | null = null;
  let preservedReportsDest: string | null = null;
  try {
    if (hasProject && overwrite) {
      dbSnapshot = snapshotProjectDb(projectId, rootDir);
      originalDir = projectPath(projectId, rootDir);
      if (existsSync(originalDir)) {
        backupDir = `${originalDir}.import-backup-${newId('bak')}`;
        renameSync(originalDir, backupDir);
      }
      deleteProject(projectId, rootDir);
    }

    createProject(
      String(meta.name || projectId),
      String(meta.start_url || meta.url || config.base_url || ''),
      String(meta.category || ''),
      projectId,
      rootDir,
    );
    setConfig(projectId, config, rootDir);
    setAuth(projectId, auth, rootDir);
    saveCases(projectId, normalizedCases, {
      requirementRecords: Array.isArray(requirementRecords) ? requirementRecords : null,
      root: rootDir,
    });

    const targetDir = projectPath(projectId, rootDir);
    for (const extra of extraMembers) {
      const target = join(targetDir, ...extra.rel.split('/'));
      if (!isInside(targetDir, target)) throw new Error(`项目内路径越界：${extra.rel}`);
      mkdirSync(dirname(target), { recursive: true });
      atomicWrite(target, extra.data);
    }

    validateDomainProject(targetDir);
    try {
      copyWindowsDacl(projectsDir(rootDir), targetDir);
    } catch {
      // Non-fatal on restricted ACL environments or POSIX.
    }

    const configured = new Set(listSecretNames(rootDir));
    const missingSecrets = projectSecretRefs({ auth, config, cases: normalizedCases }).filter((name) => !configured.has(name));

    if (backupDir && existsSync(backupDir)) {
      const oldReports = join(backupDir, 'reports');
      const nextReports = join(targetDir, 'reports');
      if (isDirectory(oldReports) && !existsSync(nextReports)) {
        renameSync(oldReports, nextReports);
        movedReports = true;
        preservedReportsSrc = oldReports;
        preservedReportsDest = nextReports;
      }
      rmSync(backupDir, { recursive: true, force: true });
    }
    return {
      id: projectId,
      name: String(meta.name || projectId),
      cases: normalizedCases.length,
      missing_secrets: missingSecrets,
    };
  } catch (err) {
    if (movedReports && preservedReportsSrc && preservedReportsDest && existsSync(preservedReportsDest) && !existsSync(preservedReportsSrc)) {
      try { renameSync(preservedReportsDest, preservedReportsSrc); } catch { /* ignore */ }
    }
    if (hasProject && overwrite) {
      if (backupDir && existsSync(backupDir)) {
        const restoreTarget = originalDir ?? join(projectsDir(rootDir), projectId);
        if (existsSync(restoreTarget)) rmSync(restoreTarget, { recursive: true, force: true });
        renameSync(backupDir, restoreTarget);
      }
      if (dbSnapshot !== null) {
        restoreProjectDb(projectId, dbSnapshot, rootDir);
      }
    } else if (!hasProject) {
      try {
        if (projectCatalog.exists(projectId, null, rootDir)) deleteProject(projectId, rootDir);
      } catch {
        // Ignore cleanup failure when rolling back a brand-new import.
      }
    }
    throw err;
  }
}

export function importPack(archivePath: string, { overwrite = false, root = workspace() }: { overwrite?: boolean; root?: string } = {}) {
  const { manifest, byProject } = _validateImport(archivePath, root);
  const zip = openZip(archivePath);
  const imported: Array<{ id: string; name: string; cases: number; missing_secrets: string[] }> = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const failed: Array<{ id: string; reason: string }> = [];
  try {
    if (zip.namelist().includes(PLATFORM_ACCOUNTS)) {
      const payload: unknown = JSON.parse(zip.read(PLATFORM_ACCOUNTS).toString('utf8'));
      if (isRecord(payload)) {
        mergePlatformAccounts(payload.platforms || {}, payload.accounts || {}, {
          strategy: overwrite ? 'overwrite' : 'prefer_local',
          root,
        });
      }
    }
    for (const item of manifest.projects ?? []) {
      const projectId = item.id;
      const members = byProject.get(projectId) ?? [];
      try {
        const info = _importProject(zip, projectId, members, overwrite, root);
        if (info === null) {
          skipped.push({ id: projectId, reason: '本机已有同名项目；加 --overwrite 用分享包里的版本替换' });
        } else {
          imported.push(info);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const issue = { id: projectId, reason: `项目导入失败，${message}` };
        failed.push(issue);
        skipped.push(issue);
      }
    }
  } finally {
    zip.close();
  }

  const missing = [...new Set(imported.flatMap((info) => info.missing_secrets))].sort();
  let hint = '';
  if (missing.length > 0) {
    hint = '还需要设置凭据：' + missing.map((name) => `autoskill secret set ${name}`).join('；');
  }
  if (failed.length > 0) {
    hint = '请处理失败项目的错误后重试。' + hint;
  } else if (skipped.length > 0 && imported.length === 0) {
    hint = '已保留本机同名项目。如需替换，请明确选择覆盖后重新导入。';
  }
  return {
    imported,
    skipped,
    errors: failed,
    secrets_restored: [],
    missing_secrets: missing,
    next: hint || '可以直接运行：autoskill run <项目>',
  };
}


