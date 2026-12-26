import { textOrEmpty } from './core/text.mts';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { dependsOn, validatePostconditionClosure } from './case-graph.mts';
import * as catalog from './catalog.mts';
import * as store from './core/store.mts';
import { databasePath, now, storage, transaction } from './database.mts';
import { accountOf, baseAddress, environmentList, environmentOf, environmentView, originAddress, updateEnvironmentSelection, withEnvironment } from './environments.mts';
import { canonicalPath, hexId, isDirectory, isFile, isInside, isRecord, sha256, stableJson } from './files.mts';
import { withNamedLock } from './locking.mts';
import { normalizePageGuards } from './page-guards.mts';
import { workspace } from './paths.mts';
import { sharedProjects } from './platform-accounts.mts';
import { publishExports, readRequirementRecords, seedProject } from './project-files.mts';
import { ignore_https_errors, origin_of, validate as validateIr } from './replay/ir.mts';
import { elapsedMs, info as logInfo } from './runtime-log.mts';
import { getSecret, getSecrets, references } from './secrets.mts';

export const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

type JsonRecord = Record<string, unknown>;
type SqliteConnection = DatabaseSync;

interface ProjectDocuments {
  metadata: JsonRecord;
  config: JsonRecord;
  auth: JsonRecord;
}

interface ProjectDocumentRow {
  id: string;
  name?: string;
  base_url?: string;
  metadata?: string | JsonRecord;
  config?: string | JsonRecord;
  auth?: string | JsonRecord;
}

interface CaseRecord extends JsonRecord {
  id: string;
  kind?: string;
  lifecycle?: string;
  requirement_ids?: string[];
  extensions?: JsonRecord;
}

interface CaseCounts {
  total: number;
  ui: number;
  api: number;
}

interface ProjectViewOptions {
  includePassword?: boolean;
  includeShared?: boolean;
  root: string;
  sharedMap?: Map<string, unknown> | null;
}

interface ProjectSummary {
  id: string;
  name: string;
  base_url: string;
  start_url: string;
}

interface UpdateProjectFields extends JsonRecord {
  name?: unknown;
  category?: unknown;
  base_url?: unknown;
  allowed_origins?: unknown;
  ignore_https_errors?: unknown;
  page_load_seconds?: unknown;
  timeout_seconds?: unknown;
  page_guards?: unknown;
}

interface CaseSaveState {
  folder?: string;
  current: CaseRecord[];
  priorRequirements: JsonRecord[];
  identities: string[];
}

interface CaseSaveOptions {
  expectedHashes?: Record<string, unknown> | null;
  requirementRecords?: unknown;
  caseOrder?: string[] | null;
}

function asRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

function toOriginOnly(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const origin = origin_of(value.trim());
    return origin && !origin.endsWith('://') ? origin : '';
  } catch {
    return '';
  }
}

function safeBaseAddress(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return baseAddress(value.trim());
  } catch {
    return '';
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function countFromRow(row: unknown): number {
  if (!asRecord(row)) return 0;
  const n = row.count;
  return typeof n === 'number' ? n : Number(n ?? 0);
}

function hasCatalog(root: string): boolean {
  return isFile(databasePath(root)) || isDirectory(join(root, 'projects'));
}

function withProject<T>(id: string, callback: () => T, root: string): T {
  catalog.checkProjectId(id);
  return withNamedLock('project', id, callback, root) as T;
}

export function projectExists(id: unknown, root: string = workspace()): boolean {
  if (typeof id !== 'string' || !ID.test(id) || !hasCatalog(root)) return false;
  return Boolean(storage(2, (connection: SqliteConnection) => catalog.projectExists(connection, id), { root }));
}

export function projectPath(id: string, root: string = workspace()): string {
  catalog.checkProjectId(id);
  if (!hasCatalog(root) || !storage(2, (connection: SqliteConnection) => catalog.projectExists(connection, id), { root })) {
    throw new Error('项目 ' + id + ' 不存在');
  }
  return join(root, 'projects', id);
}

export function siteOf(url: unknown): string {
  const origin = origin_of(typeof url === 'string' ? url : '');
  const parts = origin.split('://');
  return parts[1] ? parts[1].toLowerCase().replace(/^www\./, '') : '';
}

function projectOriginsAndSites(row: ProjectDocumentRow | null | undefined, parsedDocs: Partial<ProjectDocuments> | null = null): { origins: Set<string>; sites: Set<string> } {
  const origins = new Set<string>();
  const sites = new Set<string>();
  const addUrl = (raw: unknown): void => {
    if (!raw || typeof raw !== 'string' || !raw.trim()) return;
    try {
      const origin = origin_of(raw);
      if (origin) {
        origins.add(origin.toLowerCase());
        const site = siteOf(origin);
        if (site) sites.add(site);
      }
    } catch {
      // Ignore malformed candidate URLs when scanning project sites.
    }
  };
  addUrl(row?.base_url);
  try {
    const rawCfg = parsedDocs?.config ?? (typeof row?.config === 'string' ? JSON.parse(row.config) : row?.config);
    const cfg = isRecord(rawCfg) ? rawCfg : null;
    addUrl(cfg?.base_url);
    if (Array.isArray(cfg?.recorded_origins)) {
      for (const origin of cfg.recorded_origins) {
        addUrl(origin);
      }
    }
    if (Array.isArray(cfg?.allowed_origins)) {
      for (const origin of cfg.allowed_origins) {
        addUrl(origin);
      }
    }
    if (Array.isArray(cfg?.environments)) {
      for (const env of cfg.environments) {
        if (isRecord(env) && env.base_url) addUrl(env.base_url);
      }
    }
    const rawMeta = parsedDocs?.metadata ?? (typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : null);
    const meta = isRecord(rawMeta) ? rawMeta : null;
    addUrl(meta?.start_url);
  } catch {
    // Ignore malformed metadata when scanning sites.
  }
  return { origins, sites };
}

function siteOwner(connection: SqliteConnection, url: string, except = ''): string | null {
  const target = siteOf(url);
  if (!target) return null;
  const rows = catalog.listProjectDocuments(connection) as ProjectDocumentRow[];
  return rows.find((row) => row.id !== except && projectOriginsAndSites(row).sites.has(target))?.id ?? null;
}

function slug(name: string, url: string, root: string, connection: SqliteConnection): string {
  const clean = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const host = url ? new URL(url).hostname : '';
  const base = clean(name) || clean(host) || 'project';
  let id = base;
  for (let i = 2; catalog.projectExists(connection, id) || isDirectory(join(root, 'projects', id)) || isFile(join(root, 'projects', id)); i++) {
    id = base + '-' + i;
  }
  return id;
}

function initialDocuments(id: string, name: string, category: string, url: string, origin: string): ProjectDocuments {
  const environments = [{
    id: 'default',
    name: '默认环境',
    base_url: origin,
    variables: {},
    is_default: true,
  }];
  return { metadata: { id, name, category: category.trim(), start_url: url, schema_version: '1.1.0', created_at: now() },
    config: { mode: 'auto', execution_authorized: true, base_url: origin, allowed_origins: origin ? [origin] : [],
      environments, active_environment_id: 'default',
      approvals: [], timeout_seconds: 20, cleanup_status: '未执行；未创建数据' }, auth: {} };
}

function chooseExisting(connection: SqliteConnection, origin: string, { exactOrigin = '' }: { exactOrigin?: string } = {}): string | null {
  const target = siteOf(origin);
  const exact = exactOrigin ? exactOrigin.toLowerCase() : '';
  const stored = connection.prepare("SELECT COUNT(*) AS count FROM cases WHERE project_id=? AND lifecycle='active'");
  const rows = catalog.listProjectDocuments(connection) as ProjectDocumentRow[];
  if (exact) {
    const exactMatches = rows
      .filter((probe) => projectOriginsAndSites(probe).origins.has(exact))
      .map((probe) => ({
        ...probe,
        count: countFromRow(stored.get(probe.id)),
        primaryBase: origin_of(probe.base_url ?? '').toLowerCase() === exact ? 1 : 0,
      }));
    if (exactMatches.length > 0) {
      exactMatches.sort((left, right) => right.count - left.count || right.primaryBase - left.primaryBase || left.id.localeCompare(right.id, 'en'));
      return exactMatches[0]?.id ?? null;
    }
  }
  if (!target) return null;
  const matching = rows
    .filter((probe) => projectOriginsAndSites(probe).sites.has(target))
    .map((probe) => ({ ...probe, count: countFromRow(stored.get(probe.id)), primaryBase: siteOf(probe.base_url) === target ? 1 : 0 }));
  // Prefer most active cases, then direct base_url match, then canonical non-suffixed ID.
  matching.sort((left, right) => right.count - left.count || right.primaryBase - left.primaryBase || left.id.localeCompare(right.id, 'en'));
  return matching[0]?.id ?? null;
}

function createDirectory(root: string, id: string, documents: ProjectDocuments): void {
  const parent = join(root, 'projects');
  if (!isInside(canonicalPath(root), canonicalPath(parent))) throw new Error('项目目录指向数据根以外的链接目标');
  mkdirSync(parent, { recursive: true });
  const folder = join(parent, id);
  try {
    mkdirSync(folder);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('项目 ' + id + ' 已存在', { cause: error });
    }
    throw error;
  }
  try {
    seedProject(folder);
    publishExports(folder, documents as unknown as Parameters<typeof publishExports>[1], [], []);
    storage(3, (connection: SqliteConnection) => transaction(connection, () => catalog.putProject(connection, id, documents, now())), { root });
  } catch (error) {
    const target = canonicalPath(folder);
    if (target === join(canonicalPath(parent), id) && isInside(canonicalPath(root), target)) {
      rmSync(target, { recursive: true, force: true });
    }
    throw error;
  }
}

export function createProject(name: string, url = '', category = '', projectId: string | null = null, root: string = workspace()): JsonRecord {
  const started = performance.now();
  const title = (name || '').trim();
  if (!title) throw new Error('请填写项目名称');
  const origin = url.trim() ? originAddress(url) : '';
  return withNamedLock('projects', 'catalog', () => {
    const existing = !projectId && origin ? (storage(3, (connection: SqliteConnection) => chooseExisting(connection, origin), { root }) as string | null) : null;
    if (existing) return { ...getProject(existing, { root }), reused: true };
    const id = projectId || (storage(3, (connection: SqliteConnection) => slug(title, origin, root, connection), { root }) as string);
    return withProject(id, () => {
      if (storage(2, (connection: SqliteConnection) => catalog.projectExists(connection, id), { root })) throw new Error('项目 ' + id + ' 已存在');
      createDirectory(root, id, initialDocuments(id, title, category, url, origin));
      const created = getProject(id, { root });
      logInfo('task', 'project.create', { project_id: id, ms: elapsedMs(started), meta: { has_url: Boolean(origin) } });
      return created;
    }, root);
  }, root) as JsonRecord;
}

function activeCases(connection: SqliteConnection, id: string): CaseRecord[] {
  return (catalog.listCases(connection, id) as CaseRecord[]).filter((item) => item.lifecycle === 'active');
}

function projectCount(casesList: CaseRecord[]): CaseCounts {
  const ui = casesList.filter((item) => item.kind === 'ui').length;
  return { total: casesList.length, ui, api: casesList.length - ui };
}

function credentialsNeeded(casesList: CaseRecord[], root: string): string[] {
  const names = [...(references(casesList) as Iterable<string>)].sort();
  if (!names.length) return [];
  const resolved = getSecrets(names, root) as Record<string, string | null>;
  return names.filter((name) => resolved[name] === null);
}

function buildProjectView(
  id: string,
  documents: ProjectDocuments,
  caseCounts: CaseCounts,
  missing: string[],
  options: ProjectViewOptions,
): JsonRecord {
  const { includePassword = false, includeShared = false, root, sharedMap = null } = options;
  const { metadata, config, auth } = documents;
  const views = (environmentList(config) as JsonRecord[]).map((item) => environmentView(item as unknown as Parameters<typeof environmentView>[0], options) as JsonRecord);
  const selected = environmentOf(config) as JsonRecord | null;
  const environment = views.find((item) => item.id === selected?.id) ?? null;
  const account = accountOf(config, selected as unknown as Parameters<typeof accountOf>[1], null, { root, includePassword }) as JsonRecord | null;
  if (account && includeShared) {
    const lookup = (sharedMap ?? sharedProjects(root)) as Map<string, unknown>;
    account.shared_projects = lookup.get(String(account.id)) ?? [];
  }
  return { id, name: metadata.name || id, category: metadata.category ?? '', base_url: config.base_url ?? '',
    start_url: metadata.start_url || config.base_url || '', allowed_origins: config.allowed_origins ?? [], environments: views,
    active_environment_id: config.active_environment_id || environment?.id || '', active_account_id: account?.id || '',
    environment, account, timeout_seconds: config.timeout_seconds ?? 20, page_load_seconds: config.page_load_seconds ?? 90,
    ignore_https_errors: ignore_https_errors(withEnvironment(config, selected as unknown as Parameters<typeof withEnvironment>[1], {
      recordedStartUrl: typeof metadata.start_url === 'string' ? metadata.start_url : '',
    })), cases: caseCounts,
    page_guards: Array.isArray(config.page_guards) ? structuredClone(config.page_guards) : [],
    login: { ui_case: auth.ui_case ?? null, api_case: auth.api_case ?? null }, missing_secrets: missing };
}

function projectView(id: string, documents: ProjectDocuments, casesList: CaseRecord[], options: ProjectViewOptions): JsonRecord {
  return buildProjectView(id, documents, projectCount(casesList), credentialsNeeded(casesList, options.root), options);
}

export function getProject(id: string, { root = workspace(), ...options }: Partial<ProjectViewOptions> = {}): JsonRecord {
  return withProject(id, () => {
    const { documents, cases: caseList } = storage(3, (connection: SqliteConnection) => ({
      documents: catalog.getProject(connection, id) as ProjectDocuments, cases: activeCases(connection, id),
    }), { root }) as { documents: ProjectDocuments; cases: CaseRecord[] };
    return projectView(id, documents, caseList, { ...options, root });
  }, root);
}

export function listProjects(root: string = workspace()): JsonRecord[] {
  if (!hasCatalog(root)) return [];
  const { rows, countsByProject, envRefsByProject } = storage(3, (connection: SqliteConnection) => {
    const docRows = catalog.listProjectDocuments(connection) as ProjectDocumentRow[];
    const counts = new Map<string, CaseCounts>();
    const rawCounts = connection.prepare("SELECT project_id, kind, COUNT(*) AS n FROM cases WHERE lifecycle = 'active' GROUP BY project_id, kind").all();
    for (const rawRow of rawCounts) {
      if (!asRecord(rawRow)) continue;
      const pid = String(rawRow.project_id);
      const n = typeof rawRow.n === 'number' ? rawRow.n : Number(rawRow.n ?? 0);
      const bucket = counts.get(pid) ?? { total: 0, ui: 0, api: 0 };
      if (rawRow.kind === 'ui') bucket.ui += n;
      else {
        bucket.api += n;
      }
      bucket.total += n;
      counts.set(pid, bucket);
    }
    const envRefs = new Map<string, Set<string>>();
    const secretPayloads = connection.prepare(
      `SELECT d.project_id, d.payload FROM case_definitions d
       JOIN cases c ON c.project_id = d.project_id AND c.case_id = d.case_id
       WHERE c.lifecycle = 'active' AND (instr(d.payload, '\${ENV:') > 0 OR instr(d.payload, '\${TOTP:') > 0)`,
    ).all();
    for (const rawItem of secretPayloads) {
      if (!asRecord(rawItem)) continue;
      const pid = String(rawItem.project_id);
      let names = envRefs.get(pid);
      if (!names) {
        names = new Set<string>();
        envRefs.set(pid, names);
      }
      for (const name of references(rawItem.payload) as Iterable<string>) {
        names.add(name);
      }
    }
    return { rows: docRows, countsByProject: counts, envRefsByProject: envRefs };
  }, { root }) as { rows: ProjectDocumentRow[]; countsByProject: Map<string, CaseCounts>; envRefsByProject: Map<string, Set<string>> };

  const allWanted = new Set<string>();
  for (const names of envRefsByProject.values()) {
    for (const name of names) {
      allWanted.add(name);
    }
  }
  const secretValues = allWanted.size > 0 ? (getSecrets(allWanted, root) as Record<string, string | null>) : {};

  return rows.map(({ id, name, metadata, config, auth }) => {
    try {
      const documents = {
        metadata: JSON.parse(String(metadata)),
        config: JSON.parse(String(config)),
        auth: JSON.parse(String(auth)),
      };
      if (!isRecord(documents.metadata) || !isRecord(documents.config) || !isRecord(documents.auth)) {
        throw new Error('项目配置文档必须是 JSON 对象');
      }
      const counts = countsByProject.get(id) ?? { total: 0, ui: 0, api: 0 };
      const wanted = [...(envRefsByProject.get(id) ?? [])].sort();
      const missing = wanted.filter((secretName) => secretValues[secretName] === null);
      return buildProjectView(id, documents as ProjectDocuments, counts, missing, { root });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { id, name, broken: msg.slice(0, 200) };
    }
  });
}

export function listProjectSummaries(root: string = workspace()): ProjectSummary[] {
  if (!hasCatalog(root)) return [];
  const rows = storage(2, catalog.listProjectDocuments, { root }) as ProjectDocumentRow[];
  const summaries: ProjectSummary[] = [];
  for (const row of rows) {
    try {
      const metadata = JSON.parse(String(row.metadata));
      const config = JSON.parse(String(row.config));
      if (!isRecord(metadata) || !isRecord(config)) continue;
      summaries.push({
        id: row.id,
        name: String(metadata.name || row.name || row.id),
        base_url: textOrEmpty(config.base_url),
        start_url: String(metadata.start_url || config.base_url || ''),
      });
    } catch {
      // Skip broken project rows in lightweight summary listings.
    }
  }
  return summaries;
}

export function countProjects(root: string = workspace()): number {
  if (!hasCatalog(root)) return 0;
  return Number(storage(2, (connection: SqliteConnection) => countFromRow(connection.prepare('SELECT COUNT(*) AS count FROM project_documents').get()), { root }));
}

function updateAddress(config: JsonRecord, fields: UpdateProjectFields, connection: SqliteConnection, id: string): void {
  if (fields.base_url != null) {
    const previousBase = String(config.base_url || '').trim();
    const url = String(fields.base_url).trim();
    const origin = url ? originAddress(url) : '';
    const owner = origin ? siteOwner(connection, origin, id) : null;
    if (owner) throw new Error('该地址已属于项目 ' + owner + '；一个站点对应一个项目');
    if (previousBase && previousBase !== origin) {
      config.recorded_origins = [...new Set([...asStringArray(config.recorded_origins), previousBase].filter(Boolean))];
    }
    config.base_url = origin;
    if (fields.environments == null && Array.isArray(config.environments) && config.environments.length === 1) {
      const sole = config.environments[0];
      if (isRecord(sole)) {
        const prevEnvUrl = typeof sole.base_url === 'string' ? sole.base_url.trim() : '';
        if (prevEnvUrl && prevEnvUrl !== origin) {
          config.recorded_origins = [...new Set([...asStringArray(config.recorded_origins), prevEnvUrl].filter(Boolean))];
        }
        sole.base_url = origin;
      }
    }
    config.allowed_origins = origin
      ? [...new Set([origin, ...asStringArray(config.recorded_origins).map(toOriginOnly), ...asStringArray(config.allowed_origins).map(toOriginOnly)].filter(Boolean))].sort()
      : [];
  }
  if (fields.allowed_origins != null) {
    const origins = asStringArray(fields.allowed_origins).map((value) => originAddress(value, '「' + value + '」'));
    config.allowed_origins = [...new Set([
      toOriginOnly(config.base_url),
      ...asStringArray(config.recorded_origins).map(toOriginOnly),
      ...origins,
    ].filter(Boolean))].sort();
  }
}

function updateTimeouts(config: JsonRecord, fields: UpdateProjectFields): void {
  if (fields.ignore_https_errors != null) {
    if (typeof fields.ignore_https_errors !== 'boolean') throw new Error('忽略 HTTPS 证书错误必须是布尔值');
    config.ignore_https_errors = fields.ignore_https_errors;
  }
  const entries: ReadonlyArray<readonly [string, string]> = [['page_load_seconds', '页面加载超时'], ['timeout_seconds', '操作超时']];
  for (const [key, label] of entries) {
    const value = fields[key];
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(label + '需要是大于零的秒数');
    config[key] = value;
  }
}

function updateDocuments(id: string, root: string, update: (current: ProjectDocuments, connection: SqliteConnection) => ProjectDocuments): void {
  const folder = projectPath(id, root);
  storage(3, (connection: SqliteConnection) => transaction(connection, () => {
    const current = catalog.getProject(connection, id) as ProjectDocuments;
    const changed = update(current, connection);
    catalog.putProject(connection, id, changed, now());
    publishExports(folder, changed as unknown as Parameters<typeof publishExports>[1], catalog.listCases(connection, id), catalog.reservedIds(connection, id), { includeCases: false });
  }), { root });
}

export function updateProject(id: string, fields: UpdateProjectFields, root: string = workspace()): JsonRecord {
  const started = performance.now();
  return withProject(id, () => {
    updateDocuments(id, root, (documents, connection) => {
      for (const key of ['name', 'category']) {
        if (fields[key] != null) documents.metadata[key] = String(fields[key]).trim();
      }
      if (!documents.metadata.name) throw new Error('请填写项目名称');
      const priorStartUrl = typeof documents.metadata.start_url === 'string' ? documents.metadata.start_url : '';
      updateAddress(documents.config, fields, connection, id);
      if (fields.base_url != null) documents.metadata.start_url = String(fields.base_url).trim();
      updateEnvironmentSelection(documents.config, fields, root);
      if (fields.environments != null || fields.base_url != null) {
        const priorStartBase = safeBaseAddress(priorStartUrl);
        if (priorStartBase) {
          documents.config.recorded_origins = [...new Set([...asStringArray(documents.config.recorded_origins), priorStartBase].filter(Boolean))];
        }
      }
      updateTimeouts(documents.config, fields);
      if (fields.page_guards !== undefined) {
        if (fields.page_guards === null) Reflect.deleteProperty(documents.config, 'page_guards');
        else {
          documents.config.page_guards = normalizePageGuards(fields.page_guards, '项目页面守卫');
        }
      }
      return documents;
    });
    const updated = getProject(id, { root });
    logInfo('task', 'project.update', { project_id: id, ms: elapsedMs(started) });
    return updated;
  }, root);
}

export function setConfig(id: string, cfg: JsonRecord, root: string = workspace()): void {
  withProject(id, () => updateDocuments(id, root, (documents) => ({ ...documents, config: cfg })), root);
}

export function setAuth(id: string, authDoc: JsonRecord, root: string = workspace()): void {
  withProject(id, () => updateDocuments(id, root, (documents) => ({ ...documents, auth: authDoc })), root);
}

export function projectDocuments(id: string, root: string = workspace()): ProjectDocuments {
  return storage(2, (connection: SqliteConnection) => catalog.getProject(connection, id) as ProjectDocuments, { root }) as ProjectDocuments;
}

export function cases(id: string, { activeOnly = true, root = workspace() }: { activeOnly?: boolean; root?: string } = {}): CaseRecord[] {
  return storage(3, (connection: SqliteConnection) => {
    if (!catalog.projectExists(connection, id)) throw new Error('项目 ' + id + ' 不存在');
    return activeOnly ? activeCases(connection, id) : (catalog.listCases(connection, id) as CaseRecord[]);
  }, { root }) as CaseRecord[];
}

export function getCase(projectId: string, caseId: string, root: string = workspace()): CaseRecord {
  return storage(3, (connection: SqliteConnection) => {
    if (!catalog.projectExists(connection, projectId)) throw new Error('项目 ' + projectId + ' 不存在');
    return catalog.getCase(connection, projectId, caseId) as CaseRecord;
  }, { root }) as CaseRecord;
}

export function findCase(projectId: string, caseId: unknown, root: string = workspace()): CaseRecord | null {
  if (typeof caseId !== 'string' || !caseId) return null;
  return storage(3, (connection: SqliteConnection) => {
    if (!catalog.projectExists(connection, projectId)) throw new Error('项目 ' + projectId + ' 不存在');
    return catalog.findActiveCase(connection, projectId, caseId) as CaseRecord | null;
  }, { root }) as CaseRecord | null;
}

export function meta(projectId: string, root: string = workspace()): JsonRecord {
  return projectDocuments(projectId, root).metadata;
}

export function config(projectId: string, root: string = workspace()): JsonRecord {
  return projectDocuments(projectId, root).config;
}

export function auth(projectId: string, root: string = workspace()): JsonRecord {
  return projectDocuments(projectId, root).auth;
}

export function credentials(projectId: string, root: string = workspace()): Record<string, string | null> {
  const active = cases(projectId, { root });
  const wanted = [...(references(active) as Iterable<string>)].sort();
  if (!wanted.length) return {};
  const resolved = getSecrets(wanted, root) as Record<string, string | null>;
  return Object.fromEntries(wanted.map((name) => [name, resolved[name] ?? (getSecret(name, root) as string | null)]));
}

export function missingSecrets(projectId: string, root: string = workspace()): string[] {
  return Object.entries(credentials(projectId, root)).filter(([, val]) => val === null).map(([name]) => name);
}

export function sameSite(url: string, root: string = workspace()): string | null {
  if (!hasCatalog(root)) return null;
  const origin = originAddress(url);
  return storage(3, (connection: SqliteConnection) => chooseExisting(connection, origin, { exactOrigin: origin }), { root }) as string | null;
}

export function resolveSiteUrl({ origin = '', site = '' }: { origin?: string; site?: string }, root: string = workspace()): string | null {
  if (!hasCatalog(root)) return null;
  const probeUrl = origin || (site ? `https://${site}` : '');
  if (!probeUrl) return null;
  return storage(3, (connection: SqliteConnection) => chooseExisting(connection, originAddress(probeUrl), { exactOrigin: origin }), { root }) as string | null;
}

export class CaseConflictError extends Error {
  case_id: string;
  expected_hash: unknown;
  actual_hash: string | null;

  constructor(caseId: string, expectedHash: unknown, actualHash: string | null) {
    super(`用例 ${caseId} 已被其他任务更新，请读取最新版本后重新合并`);
    this.case_id = caseId;
    this.expected_hash = expectedHash;
    this.actual_hash = actualHash;
  }
}

function caseContentHash(value: unknown): string {
  return sha256(Buffer.from(stableJson(value), 'utf8'));
}

function checkCaseHashes(merged: Record<string, CaseRecord>, incoming: CaseRecord[], expectedHashes: unknown): void {
  if (!asRecord(expectedHashes) || incoming.some((item) => !Object.hasOwn(expectedHashes, item.id))) {
    throw new Error('条件保存必须提供每个待更新用例的原内容哈希');
  }
  for (const [caseId, expected] of Object.entries(expectedHashes)) {
    const current = Object.hasOwn(merged, caseId) ? caseContentHash(merged[caseId]) : null;
    if (current !== expected) throw new CaseConflictError(caseId, expected, current);
  }
}

function mergeRequirementRecords(requirements: JsonRecord[], requirementRecords: unknown): JsonRecord[] {
  let reqs = requirements;
  if (requirementRecords !== null && requirementRecords !== undefined) {
    const errors: string[] = [];
    if (!Array.isArray(requirementRecords) || requirementRecords.some((r) => !asRecord(r))) {
      throw new Error('需求记录必须是对象数组');
    }
    const records = requirementRecords as JsonRecord[];
    store.validationRequirementIds(records, errors);
    if (errors.length) throw new Error(errors.join('；'));
    const byReq = new Map(reqs.map((r) => [r.id, r]));
    for (const r of records) {
      byReq.set(r.id, r);
    }
    reqs = [...byReq.values()];
  }
  return reqs;
}

export function syncRequirementRecords(
  projectId: string,
  requirementRecords: unknown,
  { root = workspace() }: { candidateCases?: CaseRecord[] | null; root?: string } = {},
): JsonRecord[] {
  return withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    const file = join(folder, 'analysis', 'requirements.json');
    const before = readRequirementRecords(folder) as JsonRecord[];
    const merged = mergeRequirementRecords(before, requirementRecords);
    if (stableJson(merged) !== stableJson(before)) store.write(file, merged);
    return merged;
  }, root);
}

function writeJsonExports(folder: string, documents: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(documents)) {
    const file = join(folder, name);
    const raw = store.jsonBytes(value, { sortKeys: true }) as Buffer;
    if (isFile(file) && Buffer.compare(readFileSync(file), raw) === 0) continue;
    store.writeBytes(file, raw);
  }
}

function snapshotCaseExports(folder: string, documents: ProjectDocuments, items: CaseRecord[], requirements: JsonRecord[]): void {
  const snapshot = join(folder, 'versions', hexId('SNAPSHOT-'));
  const versions = {
    'project.json': documents.metadata,
    'analysis/requirements.json': requirements,
    ...(catalog.caseDocuments(items as unknown as Parameters<typeof catalog.caseDocuments>[0], []) as Record<string, unknown>),
  };
  writeJsonExports(snapshot, versions);
}

function caseSaveState(projectId: string, root: string, { readOnly = false }: { readOnly?: boolean } = {}): CaseSaveState & { folder: string } {
  const folder = projectPath(projectId, root);
  return {
    folder,
    current: cases(projectId, { activeOnly: false, root }),
    priorRequirements: readOnly && !isFile(join(folder, 'analysis', 'requirements.json')) ? [] : (readRequirementRecords(folder) as JsonRecord[]),
    identities: storage(3, (connection: SqliteConnection) => catalog.reservedIds(connection, projectId), { root }) as string[],
  };
}

function prepareCaseSave(
  { current, priorRequirements, identities }: CaseSaveState,
  incoming: CaseRecord[],
  { expectedHashes = null, requirementRecords = null, caseOrder = null }: CaseSaveOptions = {},
): { saved: CaseRecord[]; requirements: JsonRecord[] } {
  const merged: Record<string, CaseRecord> = Object.fromEntries(current.map((item) => [item.id, item]));
  if (expectedHashes !== null && expectedHashes !== undefined) {
    checkCaseHashes(merged, incoming, expectedHashes);
  }
  const requirements = mergeRequirementRecords(priorRequirements, requirementRecords);
  for (const incomingItem of incoming) {
    const item: CaseRecord = { ...incomingItem };
    if (!Array.isArray(item.requirement_ids)) item.requirement_ids = [];
    if (expectedHashes === null || expectedHashes === undefined) {
      const prior = merged[item.id];
      const extensions: JsonRecord = asRecord(item.extensions) ? structuredClone(item.extensions) : {};
      const existingInternal = prior && asRecord(prior.extensions) ? prior.extensions.internal_id : null;
      if (typeof existingInternal === 'string' && existingInternal.trim()) {
        extensions.internal_id = existingInternal;
      } else if (typeof extensions.internal_id !== 'string' || !extensions.internal_id.trim()) {
        extensions.internal_id = hexId('uid-');
      }
      item.extensions = extensions;
    }
    merged[item.id] = item;
  }
  const ids = new Set(Object.keys(merged));
  const incomingIds = new Set(incoming.map((item) => item.id));
  const removedIds = new Set(identities);
  for (const item of Object.values(merged)) {
    const unknown = (dependsOn(item) as string[]).filter((d) => !ids.has(d));
    if (unknown.length && (incomingIds.has(item.id) || !unknown.every((d) => removedIds.has(d)))) {
      throw new Error(`${item.id} 依赖的前置用例不存在：${unknown.join('、')}`);
    }
    if (item.kind === 'ui' && Object.hasOwn(item.extensions ?? {}, 'automation')) {
      validateIr(item.extensions?.automation);
    }
  }
  if (Object.values(merged).some((item) => Object.hasOwn(item.extensions ?? {}, 'postconditions'))) {
    const activeIds = Object.keys(merged).filter((id) => merged[id]?.lifecycle === 'active');
    validatePostconditionClosure(activeIds, merged);
  }
  let ordered: CaseRecord[] = Object.values(merged);
  if (caseOrder?.length) {
    const selected = new Set(caseOrder.filter((id) => ids.has(id)));
    const replacements = [...new Set(caseOrder)]
      .filter((id) => selected.has(id))
      .map((id) => merged[id])
      .filter((item): item is CaseRecord => item !== undefined);
    let idx = 0;
    ordered = ordered.map((item) => (selected.has(item.id) ? (replacements[idx++] ?? item) : item));
  }
  const saved = store.prepareCases(
    current as unknown as Parameters<typeof store.prepareCases>[0],
    ordered as unknown as Parameters<typeof store.prepareCases>[1],
    requirements,
    { preserveRevisions: expectedHashes !== null && expectedHashes !== undefined },
  ) as unknown as CaseRecord[];
  return { saved, requirements };
}

// This runs the same validation as a real save, with no project creation, snapshots or catalog writes.
export function validateSyncCaseSave(
  projectId: string,
  incoming: CaseRecord[],
  { existing, requirementRecords = null, root = workspace() }: { existing: boolean; requirementRecords?: unknown; root?: string },
): void {
  withProject(projectId, () => {
    const state: CaseSaveState = existing ? caseSaveState(projectId, root, { readOnly: true }) : { current: [], priorRequirements: [], identities: [] };
    prepareCaseSave(state, incoming, { requirementRecords });
  }, root);
}

export function saveCases(
  projectId: string,
  incoming: CaseRecord[],
  { expectedHashes = null, requirementRecords = null, caseOrder = null, root = workspace() }: CaseSaveOptions & { root?: string } = {},
): CaseRecord[] {
  return withProject(projectId, () => {
    const state = caseSaveState(projectId, root);
    const { current, folder, priorRequirements, identities } = state;
    const { saved, requirements } = prepareCaseSave(state, incoming, { expectedHashes, requirementRecords, caseOrder });
    storage(3, (connection: SqliteConnection) => transaction(connection, () => {
      const documents = catalog.getProject(connection, projectId) as ProjectDocuments;
      if (stableJson(current) !== stableJson(saved) || stableJson(priorRequirements) !== stableJson(requirements)) {
        snapshotCaseExports(folder, documents, current, priorRequirements);
      }
      catalog.replaceCases(connection, projectId, saved as unknown as Parameters<typeof catalog.replaceCases>[2], now());
      writeJsonExports(folder, catalog.caseDocuments(saved as unknown as Parameters<typeof catalog.caseDocuments>[0], identities) as Record<string, unknown>);
      if (stableJson(requirements) !== stableJson(priorRequirements)) {
        store.write(join(folder, 'analysis', 'requirements.json'), requirements);
      }
      store.syncSkills(folder, { documents, definitions: saved } as unknown as NonNullable<Parameters<typeof store.syncSkills>[1]>);
    }), { root });
    return saved;
  }, root);
}

export function nextCaseId(projectId: string, kind: string, root: string = workspace()): string {
  return withProject(projectId, () => {
    const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
    const current = cases(projectId, { activeOnly: false, root }).map((item) => item.id);
    const reserved = storage(3, (connection: SqliteConnection) => catalog.reservedIds(connection, projectId), { root }) as string[];
    const numbers = [...current, ...reserved]
      .filter((id) => id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)))
      .map((id) => Number.parseInt(id.slice(prefix.length), 10));
    const maxNum = numbers.length ? Math.max(...numbers) : 0;
    return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
  }, root);
}

export function deleteCase(projectId: string, caseId: unknown, root: string = workspace()): {
  project_id: string;
  case_id: string;
  already_deleted: boolean;
  dependent_cases: string[];
} {
  if (typeof caseId !== 'string' || !caseId) throw new Error('用例标识不能为空');
  return withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    return storage(3, (connection: SqliteConnection) => transaction(connection, () => {
      let documents = catalog.getProject(connection, projectId) as ProjectDocuments;
      const current = catalog.listCases(connection, projectId) as CaseRecord[];
      const remaining = current.filter((item) => item.id !== caseId);
      const found = remaining.length !== current.length;
      const stamp = now();
      if (found) {
        const requirements = readRequirementRecords(folder) as JsonRecord[];
        snapshotCaseExports(folder, documents, current, requirements);
        catalog.reserveIds(connection, projectId, [caseId], stamp);
        catalog.replaceCases(connection, projectId, remaining as unknown as Parameters<typeof catalog.replaceCases>[2], stamp);
      }
      const login = documents.auth;
      const kept = Object.fromEntries(
        Object.entries(login).filter(([k, v]) => !['ui_case', 'api_case', 'api_check_case'].includes(k) || v !== caseId),
      );
      if (stableJson(kept) !== stableJson(login)) {
        documents = { ...documents, auth: kept };
        catalog.putProject(connection, projectId, documents, stamp);
        writeJsonExports(folder, { 'project.json': documents.metadata, 'qa-config.json': documents.config, 'auth.json': documents.auth });
      }
      const reserved = catalog.reservedIds(connection, projectId);
      writeJsonExports(folder, catalog.caseDocuments(remaining as unknown as Parameters<typeof catalog.caseDocuments>[0], reserved) as Record<string, unknown>);
      store.syncSkills(folder, { documents, definitions: remaining } as unknown as NonNullable<Parameters<typeof store.syncSkills>[1]>);
      return {
        project_id: projectId,
        case_id: caseId,
        already_deleted: !found,
        dependent_cases: remaining.filter((item) => (dependsOn(item) as string[]).includes(caseId)).map((item) => item.id),
      };
    }), { root }) as { project_id: string; case_id: string; already_deleted: boolean; dependent_cases: string[] };
  }, root);
}

export function deleteProject(projectId: string, root: string = workspace()): void {
  withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    storage(3, (connection: SqliteConnection) => transaction(connection, () => {
      connection.prepare('DELETE FROM case_definitions WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM deleted_cases WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM project_documents WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM cases WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      connection.prepare('DELETE FROM tasks WHERE project_id = ?').run(projectId);
    }), { root });
    rmSync(folder, { recursive: true, force: true });
  }, root);
}

export {
  dependsOn,
  projectExists as exists,
  projectPath as path,
  getCase as case,
  dependsOn as depends_on,
  createProject as create,
  getProject as get,
  listProjects as list_all,
  countProjects as count,
  updateProject as update,
  missingSecrets as missing_secrets,
  saveCases as save_cases,
  nextCaseId as next_case_id,
  deleteProject as delete,
  environmentOf as environment_of,
  accountOf as account_of,
  withEnvironment as with_environment,
};
