// Initialize, inspect and transfer one complete external data root without replacing program files.
import { textOrEmpty } from './core/text.mts';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databasePath, hasTable, transaction, withConnection } from './database.mts';
import { resolve as resolveDataRef, UnmappedPathError } from './data-refs.mts';
import * as dataRuntime from './data-runtime.mts';
import * as dataTransfer from './data-transfer.mts';
import { hexId, isDirectory, isFile, isInside, isRecord } from './files.mts';
import { withNamedLock } from './locking.mts';
import * as maintenance from './maintenance.mts';
import { caseSkill, defaultWorkspace, localPath, SKILL, workspace } from './paths.mts';
import * as runtimeIdentity from './runtime-identity.mts';
import * as taskState from './task-state.mts';
import { BadZipError } from './zip.mts';

export interface PathMapping {
  source: string;
  destination: string;
}
export interface DataMetadata extends Record<string, unknown> {
  schema_version?: number;
  data_id?: string;
  created_at?: string;
  legacy_roots?: string[];
  locations?: string[];
  path_mappings?: PathMapping[];
  legacy_dashboard_import_eligible?: boolean;
}
export class DataError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function stamp(): string {
  return new Date().toISOString().replace(/Z$/, '+00:00');
}

export function readMetadata(root: unknown): DataMetadata {
  const file = join(String(root), 'data-root.json');
  if (!isFile(file)) return {};
  const value = dataTransfer.readJson(file);
  const rec = isRecord(value) ? (value as Record<string, unknown>) : null;
  if (!rec || rec.schema_version !== 1 || typeof rec.data_id !== 'string' || !rec.data_id) {
    throw new DataError('invalid_data', '数据根标识无效，未覆盖原文件');
  }
  return rec as DataMetadata;
}

export function selectedWorkspace<T = string | null>(
  expected?: string | null | ((identity: string | null) => T),
  callback?: (identity: string | null) => T,
): T | string | null {
  const fn = typeof expected === 'function' ? expected : callback;
  const expectedId = typeof expected === 'function' ? null : expected;
  const root = workspace();
  return maintenance.access(root, () => {
    const dataId = readMetadata(root).data_id;
    const identity = dataId ? `${dataId}:${runtimeIdentity.locationId(root)}` : null;
    if (expectedId !== null && expectedId !== undefined && expectedId !== identity) {
      throw new DataError('data_changed', '数据目录已变化，请刷新页面后重新选择');
    }
    return fn ? fn(identity) : identity;
  });
}

function findSource(source: string): [string, string | null] {
  for (const child of ['', 'workspace', 'autoskill/workspace', 'skills/autoskill/workspace']) {
    const folder = child ? join(source, child) : source;
    if (isDirectory(folder) && ['data-root.json', 'projects', '.local'].some((n) => existsSync(join(folder, n)))) {
      const skill = basename(folder) === 'workspace' ? dirname(folder) : null;
      return [resolve(folder), skill];
    }
  }
  throw new DataError('invalid_data', '没有找到完整数据目录；请选择数据根、旧 workspace、旧安装目录或 autoSkill 数据 ZIP');
}

function checkIdle(root: string): void {
  const active = dataRuntime.activities(root);
  if (active.length) {
    throw new DataError('data_busy', '以下录制、回放或浏览器仍在使用源数据，请结束后重试，原数据未修改', { activities: active });
  }
}

function withGate<T>(root: string, callback: () => T): T {
  checkIdle(root);
  try {
    return maintenance.exclusive(root, () => {
      checkIdle(root);
      return callback();
    });
  } catch (error) {
    if (error instanceof DataError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new DataError('data_busy', message, { activities: dataRuntime.activities(root) });
  }
}

function originalPath(path: string, origin: [string, string] | null): string {
  if (!origin || !isInside(origin[0], path)) return path;
  const rel = posix.join(...path.slice(origin[0].length).replaceAll('\\', '/').split('/').filter(Boolean));
  const orig = origin[1];
  const isWin = win32.isAbsolute(orig);
  return isWin ? win32.join(orig, ...rel.split('/')) : posix.join(orig, ...rel.split('/'));
}

function transportPath(value: string, origin: [string, string] | null): string {
  if (origin) {
    const orig = origin[1];
    const isWin = win32.isAbsolute(orig);
    const mod = isWin ? win32 : posix;
    const rel = mod.relative(orig, value);
    if (rel !== '..' && !rel.startsWith(`..${mod.sep}`) && !mod.isAbsolute(rel)) {
      return join(origin[0], ...rel.split(/[\\/]/).filter(Boolean));
    }
  }
  return value;
}

function uuid5Url(name: unknown): string {
  // Deterministic UUIDv5 using URL namespace 6ba7b811-9dad-11d1-80b4-00c04fd430c8.
  const ns = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');
  const hash = createHash('sha1').update(ns).update(String(name), 'utf8').digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  return hash.subarray(0, 16).toString('hex');
}

function planSources(root: string, skill: string | null, { origin = null }: { origin?: [string, string] | null } = {}): string[] {
  const found: string[] = [];
  if (skill) found.push(join(dirname(skill), 'autoskill-cases'));
  if (process.env.AUTOSKILL_CASE_SKILL) {
    try {
      found.push(resolveDataRef(process.env.AUTOSKILL_CASE_SKILL, root));
    } catch (err) {
      if (err instanceof UnmappedPathError) {
        found.push(resolve(transportPath(process.env.AUTOSKILL_CASE_SKILL, origin)));
      } else {
        throw err;
      }
    }
  }
  const database = join(root, '.local/autoskill.db');
  if (isFile(database)) {
    const conn = new DatabaseSync(database, { readOnly: true, timeout: 30_000 });
    try {
      const tables = new Set((conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
      for (const table of ['runs', 'tasks']) {
        if (!tables.has(table)) continue;
        const cols = new Set((conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name));
        if (!cols.has('plan_path')) continue;
        for (const row of conn.prepare(`SELECT DISTINCT plan_path FROM ${table} WHERE plan_path!=''`).all() as Array<{ plan_path: string }>) {
          try {
            found.push(resolveDataRef(row.plan_path, root));
          } catch (err) {
            if (err instanceof UnmappedPathError) {
              found.push(transportPath(row.plan_path, origin));
            } else {
              throw err;
            }
          }
        }
      }
    } finally {
      conn.close();
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of found) {
    const folder = resolve(raw);
    if (isDirectory(folder) && !isInside(root, folder) && !seen.has(folder)) {
      seen.add(folder);
      out.push(folder);
    }
  }
  return out;
}

function collectPlans(
  source: string,
  destination: string,
  metadata: DataMetadata,
  skill: string | null,
  { origin = null }: { origin?: [string, string] | null } = {},
): Array<{ source: string; destination: string; files: number }> {
  const copied: Array<{ source: string; destination: string; files: number }> = [];
  const mappings: PathMapping[] = [...(metadata.path_mappings ?? [])];
  for (const folder of planSources(source, skill, { origin })) {
    const canonical = originalPath(folder, origin);
    const existing = mappings.find((item) => item.source === canonical);
    if (existing && isDirectory(join(destination, existing.destination))) continue;
    const isDefault = skill !== null && folder === resolve(join(dirname(skill), 'autoskill-cases'));
    const relative = isDefault
      ? '.local/case-plans/default/autoskill-cases'
      : `.local/case-plans/imported/${uuid5Url(canonical)}/autoskill-cases`;
    const target = join(destination, relative);
    if (existsSync(target)) {
      throw new DataError('target_not_empty', '归集用例表的目标已存在，未覆盖', { root: target });
    }
    const inv = withGate(folder, () => dataTransfer.snapshot(folder, target));
    mappings.push({ source: canonical, destination: relative });
    copied.push({ source: canonical, destination: relative, files: Object.keys(inv.files).length });
  }
  metadata.path_mappings = mappings;
  return copied;
}

function copyRuntimeSettings(skill: string | null, destination: string): string[] {
  const copied: string[] = [];
  if (!skill) return copied;
  const vendor = join(skill, 'vendor');
  if (!isDirectory(vendor)) return copied;
  for (const targetName of readdirSync(vendor)) {
    const file = join(vendor, targetName, 'runtime-settings.json');
    if (!isFile(file)) continue;
    const dest = join(destination, '.local/runtime-settings', `${targetName}.json`);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file, dest);
      copied.push(`.local/runtime-settings/${targetName}.json`);
    }
  }
  return copied;
}

function newMetadata(root: string, existing: DataMetadata | null = null, { legacy = false }: { legacy?: boolean } = {}): DataMetadata {
  const value: DataMetadata = { ...existing, schema_version: 1, data_id: existing?.data_id || hexId() };
  if (!value.created_at) value.created_at = stamp();
  if (!value.legacy_roots) value.legacy_roots = [];
  value.locations = [...new Set([...(value.locations ?? []), String(root)])];
  if (!Object.hasOwn(value, 'legacy_dashboard_import_eligible')) {
    value.legacy_dashboard_import_eligible = legacy;
  }
  return value;
}

export function status(rootDir: string = workspace()): Record<string, unknown> {
  const root = resolve(rootDir);
  const metadata = readMetadata(root);
  const legacy = join(SKILL, 'workspace');
  const external = process.env.AUTOSKILL_CASE_SKILL ?? null;
  const selected = caseSkill(root);
  return {
    root,
    data_id: metadata.data_id ?? null,
    initialized: Boolean(Object.keys(metadata).length),
    legacy_source: isDirectory(legacy) && resolve(legacy) !== root ? legacy : null,
    external_case_skill: {
      path: external,
      resolved: selected,
      exists: isDirectory(selected),
      inside_data_root: isInside(root, selected),
    },
    activity: dataRuntime.activities(root),
    suggested_import_target: join(dirname(root), `${basename(root)}-imported`),
    legacy_dashboard_import_eligible: Boolean(metadata.legacy_dashboard_import_eligible),
    note: '数据目录包含用例、凭据、登录态、工作流、执行记录和证据；程序更新只替换程序目录。',
  };
}

function isEmptyDir(target: string): boolean {
  if (!existsSync(target)) return true;
  if (!isDirectory(target)) return false;
  return readdirSync(target).length === 0;
}

function ensureEmptyTarget(target: string): void {
  if (!isEmptyDir(target)) {
    throw new DataError('target_not_empty', '导入目标必须是新的或空的数据目录；原数据未合并、覆盖或删除', { root: target });
  }
}

export function ensureInitialized(rootDir: string = workspace()): Record<string, unknown> {
  const root = resolve(rootDir);
  let metadata = readMetadata(root);
  const marker = dataTransfer.readJson(join(root, '.local/runtime-location.json'));
  if (!Object.keys(metadata).length && runtimeIdentity.isLocal(marker, root)) {
    maintenance.access(root, () => {
      withNamedLock('data-root', 'metadata', () => {
        metadata = readMetadata(root);
        if (!Object.keys(metadata).length) {
          metadata = newMetadata(root);
          dataTransfer.writeJson(join(root, 'data-root.json'), metadata);
        }
      }, root);
    });
  }
  if (
    Object.keys(metadata).length
    && runtimeIdentity.isLocal(marker, root)
    && !isFile(join(root, '.local/relocation-pending.json'))
    && !planSources(root, null).length
  ) {
    return { status: 'ready', root, data_id: metadata.data_id };
  }
  const legacy = join(SKILL, 'workspace');
  if (isEmptyDir(root) && !process.env.AUTOSKILL_WORKSPACE && root === defaultWorkspace() && isDirectory(legacy) && resolve(legacy) !== root) {
    return importData(legacy, root);
  }
  return withGate(root, () => {
    mkdirSync(root, { recursive: true });
    const [meaningful] = dataTransfer.inventory(root);
    const meta = newMetadata(root, readMetadata(root), { legacy: Boolean(Object.keys(meaningful).length) });
    const collected = collectPlans(root, root, meta, null);
    dataTransfer.writeJson(join(root, 'data-root.json'), meta);
    const attachment = dataRuntime.attach(root);
    return { status: 'ready', root, data_id: meta.data_id, collected_case_plans: collected, ...attachment };
  });
}

export function importData(
  source: unknown,
  target: unknown = null,
  { originalSource = null }: { originalSource?: unknown } = {},
): Record<string, unknown> {
  const src = resolve(String(source));
  const dst = target !== null && target !== undefined ? resolve(String(target)) : workspace();
  ensureEmptyTarget(dst);
  if (src === dst || isInside(src, dst) || isInside(dst, src)) {
    throw new DataError('invalid_data', '导入源与目标不能相同或互相包含');
  }
  mkdirSync(dirname(dst), { recursive: true });
  return maintenance.exclusive(dst, () => {
    const tempBase = mkdtempSync(join(dirname(dst), '.autoskill-data-import-'));
    let metadata: DataMetadata;
    try {
      const stage = join(tempBase, 'data');
      mkdirSync(stage);
      let manifest: dataTransfer.DataManifest | dataTransfer.SnapshotResult;
      if (isFile(src)) {
        try {
          manifest = dataTransfer.extract(src, stage);
        } catch (err) {
          const errCode = (err as { code?: unknown } | null)?.code;
          const errMessage = err instanceof Error ? err.message : String(err);
          if (err instanceof BadZipError || errCode === 'ERR_INVALID_ARG_TYPE') {
            throw new DataError('invalid_data', `ZIP 无法完整读取或校验失败，未发布数据：${errMessage}`);
          }
          throw err;
        }
        const stageMeta = readMetadata(stage);
        metadata = newMetadata(dst, stageMeta, { legacy: !Object.keys(stageMeta).length });
      } else {
        const [actual, skill] = findSource(src);
        const imported = withGate(actual, () => {
          const snap = dataTransfer.snapshot(actual, stage);
          const origin: [string, string] | null = originalSource !== null ? [src, String(originalSource)] : null;
          const canonical = originalPath(actual, origin);
          const stageMeta = readMetadata(stage);
          const metadata = newMetadata(dst, stageMeta, { legacy: !Object.keys(stageMeta).length });
          metadata.legacy_roots = [...new Set([...(metadata.legacy_roots ?? []), canonical])];
          dataTransfer.writeJson(join(stage, 'data-root.json'), metadata);
          collectPlans(stage, stage, metadata, skill, { origin });
          copyRuntimeSettings(skill, stage);
          return { snap, metadata };
        });
        manifest = imported.snap;
        metadata = imported.metadata;
      }
      metadata.legacy_roots = [...new Set([...(metadata.legacy_roots ?? []), ...(metadata.locations ?? [])])];
      metadata.locations = [...new Set([...(metadata.locations ?? []), dst])];
      dataTransfer.writeJson(join(stage, 'data-root.json'), metadata);
      dataRuntime.attach(stage, { force: true, locationRoot: dst });
      dataTransfer.writeJson(join(stage, '.local/data-import.json'), {
        source: String(originalSource || src),
        root: dst,
        at: stamp(),
        source_manifest: manifest,
        original_source_retained: true,
      });
      dataTransfer.syncTree(stage);
      ensureEmptyTarget(dst);
      try {
        if (existsSync(dst)) rmdirSync(dst);
        dataTransfer.publishDirectory(stage, dst);
      } catch (error) {
        const errCode = (error as { code?: unknown } | null)?.code;
        if (typeof errCode === 'string' && ['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(errCode)) {
          throw new DataError('target_not_empty', '导入发布时目标目录发生变化，未覆盖或删除其中的数据，请选择空目录重试', { root: dst });
        }
        throw error;
      }
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
    const [files] = dataTransfer.inventory(dst);
    const fileCount = Object.keys(files).length;
    return {
      status: 'imported',
      source: String(originalSource || src),
      root: dst,
      data_id: metadata.data_id,
      files: fileCount,
      requires_restart: dst !== workspace(),
      manifest: { files: fileCount, verified: true },
      note: '已导入，原目录保留；导入到另一目录时尚未启用，请修改 workspace 配置并重启。',
    };
  });
}

export function exportData(destination: unknown = null, rootDir: string = workspace()): Record<string, unknown> {
  ensureInitialized(rootDir);
  const root = resolve(rootDir);
  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const dest = destination !== null && destination !== undefined
    ? resolve(String(destination))
    : join(dirname(root), `${basename(root)}-${nowStamp}-${hexId('', 8)}.zip`);
  if (isInside(root, dest)) {
    throw new DataError('invalid_data', '完整数据包请保存到数据目录之外，避免把导出文件再次收入自身');
  }
  let inv: dataTransfer.SnapshotResult | undefined;
  let meta: DataMetadata | undefined;
  withGate(root, () => {
    const tempParent = existsSync(dirname(root)) ? dirname(root) : tmpdir();
    const tempBase = mkdtempSync(join(tempParent, '.autoskill-data-export-'));
    try {
      const stage = join(tempBase, 'data');
      mkdirSync(stage);
      inv = dataTransfer.snapshot(root, stage);
      meta = readMetadata(stage);
      const manifest: dataTransfer.DataManifest = { format: 'autoskill-data', schema_version: 1, data_id: meta.data_id, created_at: stamp(), ...inv };
      dataTransfer.archive(stage, dest, manifest);
    } finally {
      rmSync(tempBase, { recursive: true, force: true });
    }
  });
  if (!inv || !meta) {
    throw new DataError('invalid_data', '导出快照未生成');
  }
  const exportId = hexId();
  const fileCount = Object.keys(inv.files).length;
  const result = {
    status: 'exported',
    root,
    data_id: meta.data_id,
    archive: dest,
    files: fileCount,
    export_id: exportId,
    download_url: `/api/data/exports/${exportId}`,
    sha256: dataTransfer.digest(dest),
    size: statSync(dest).size,
    manifest: { files: fileCount, verified: true, sqlite: inv.sqlite, omitted_runtime: inv.omitted_runtime },
  };
  dataTransfer.writeJson(join(root, '.local/data-exports', `${exportId}.json`), {
    ...result,
    location: { machine_id: runtimeIdentity.machineId(), location_id: runtimeIdentity.locationId(root) },
  });
  return result;
}

export function downloadFile(exportId: unknown, rootDir: string = workspace()): string {
  if (typeof exportId !== 'string' || !/^[a-f0-9]{32}$/.test(exportId)) {
    throw new DataError('not_found', '数据导出标识无效');
  }
  const receipt = dataTransfer.readJson(join(rootDir, '.local/data-exports', `${exportId}.json`), {}) as Record<string, unknown>;
  if (!Object.keys(receipt).length || receipt.export_id !== exportId || !runtimeIdentity.isLocal(receipt.location, rootDir)) {
    throw new DataError('not_found', '当前数据位置没有可下载的这份导出，请重新导出');
  }
  const file = textOrEmpty(receipt.archive);
  if (!isFile(file) || statSync(file).size !== receipt.size || dataTransfer.digest(file) !== receipt.sha256) {
    throw new DataError('invalid_data', '导出文件不存在或已变化，不能交付为原数据包');
  }
  return file;
}

const CLEAR_CASE_TABLES = [
  'results',
  'runs',
  'deleted_runs',
  'cases',
  'case_definitions',
  'deleted_cases',
  'execution_requests',
  'schedule_occurrences',
  'schedule_requests',
  'host_outbox',
  'host_task_requests',
  'host_task_selections',
  'host_task_bindings',
  'workflow_requests',
  'workflow_items',
  'workflow_attempts',
  'workflow_operations',
  'workflow_runtime',
];

const CLEAR_CACHE_SUBDIRS = [
  'case-candidates',
  'browser-drafts',
  'browser-control',
  'runs',
  'error-packs',
  'execution-inputs',
  'deliveries',
  'agent-io',
  'host-operations',
  'observed-testids',
  'sessions',
  'task-report-locations',
  'case-plans',
  'data-exports',
  'patches',
  'recordings',
  'host-deliveries',
  'logs',
  'locks',
];

function removePathTree(target: string): void {
  // Node 24 on Windows silently leaves non-ASCII paths behind under fs.rmSync({ recursive: true }).
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of readdirSync(target)) {
      removePathTree(join(target, entry));
    }
    rmdirSync(target);
  } else {
    unlinkSync(target);
  }
}

function clearDirectoryEntries(dir: string): number {
  if (!isDirectory(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    try {
      removePathTree(join(dir, name));
      removed += 1;
    } catch {
      // Skip files locked by an active OS handle such as runtime.jsonl.
    }
  }
  return removed;
}

function tableCount(connection: DatabaseSync, table: string): number {
  if (!hasTable(connection, table)) return 0;
  const row = connection.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count?: unknown } | undefined;
  return Number(row?.count ?? 0);
}

function clearDatabaseRecords(root: string, includeProjects: boolean): { cases: number; runs: number; results: number; projects: number } {
  const counts = { cases: 0, runs: 0, results: 0, projects: 0 };
  if (!isFile(databasePath(root))) return counts;
  withConnection((connection) => transaction(connection, () => {
    counts.cases = tableCount(connection, 'cases');
    counts.runs = tableCount(connection, 'runs');
    counts.results = tableCount(connection, 'results');
    if (includeProjects) counts.projects = tableCount(connection, 'projects');
    for (const table of CLEAR_CASE_TABLES) {
      if (hasTable(connection, table)) connection.exec(`DELETE FROM "${table}"`);
    }
    if (includeProjects) {
      for (const table of ['tasks', 'project_documents', 'projects', 'kb_files', 'kb_fts']) {
        if (hasTable(connection, table)) connection.exec(`DELETE FROM "${table}"`);
      }
    } else if (hasTable(connection, 'tasks')) {
      connection.exec("UPDATE tasks SET case_ids = '[]', last_run_id = NULL");
    }
    if (hasTable(connection, 'state_revision')) {
      connection.exec('UPDATE state_revision SET revision = revision + 1 WHERE id = 1');
    }
  }), { root });
  return counts;
}

function clearProjectArtifacts(root: string, includeProjects: boolean): number {
  const projRoot = join(root, 'projects');
  if (!isDirectory(projRoot)) return 0;
  if (includeProjects) return clearDirectoryEntries(projRoot);
  let touched = 0;
  for (const name of readdirSync(projRoot)) {
    const dir = join(projRoot, name);
    if (!isDirectory(dir)) continue;
    for (const rel of ['testcases/functional-cases.json', 'testcases/api-cases.json']) {
      const file = join(dir, rel);
      if (isFile(file)) {
        dataTransfer.writeJson(file, []);
        touched += 1;
      }
    }
    const reservedFile = join(dir, 'deleted-case-ids.json');
    if (isFile(reservedFile)) {
      removePathTree(reservedFile);
      touched += 1;
    }
    for (const sub of ['reports', 'versions']) {
      const folder = join(dir, sub);
      if (isDirectory(folder)) {
        removePathTree(folder);
        touched += 1;
      }
    }
  }
  return touched;
}

function clearMaintenanceLocks(dir: string, activeGateFile: string): number {
  if (!isDirectory(dir)) return 0;
  const activeKey = process.platform === 'win32' ? resolve(activeGateFile).toLowerCase() : resolve(activeGateFile);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    const key = process.platform === 'win32' ? resolve(file).toLowerCase() : resolve(file);
    if (key === activeKey) continue;
    try {
      removePathTree(file);
      removed += 1;
    } catch {
      // Skip lock files currently held by another process.
    }
  }
  return removed;
}

export interface ClearDataOptions {
  includeProjects?: boolean;
  includeCredentials?: boolean;
  includeMaintenanceLocks?: boolean;
  expectedDataId?: string | null;
  maintenanceDir?: string;
}

export function clearData({
  includeProjects = false,
  includeCredentials = false,
  includeMaintenanceLocks = false,
  expectedDataId = null,
  maintenanceDir = join(homedir(), '.autoskill', 'maintenance'),
}: ClearDataOptions = {}, rootDir: string = workspace()): Record<string, unknown> {
  ensureInitialized(rootDir);
  const root = resolve(rootDir);
  const metadata = readMetadata(root);
  if (expectedDataId !== null && expectedDataId !== undefined && expectedDataId !== metadata.data_id) {
    throw new DataError('data_changed', '数据目录已变化，请刷新页面后重试');
  }
  return withGate(root, () => {
    const latestMeta = readMetadata(root);
    if (expectedDataId !== null && expectedDataId !== undefined && expectedDataId !== latestMeta.data_id) {
      throw new DataError('data_changed', '数据目录已变化，请刷新页面后重试');
    }
    const dbCounts = clearDatabaseRecords(root, Boolean(includeProjects));
    const local = localPath(root);
    let cacheEntries = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      const evFile = join(local, `evidence-checks.sqlite${suffix}`);
      if (isFile(evFile)) {
        try {
          removePathTree(evFile);
          cacheEntries += 1;
        } catch {
          // Best-effort cleanup if SQLite handle is momentarily busy.
        }
      }
    }
    taskState.clearCaches(root);
    for (const sub of CLEAR_CACHE_SUBDIRS) {
      cacheEntries += clearDirectoryEntries(join(local, sub));
    }
    let credentialsDeleted = false;
    if (includeCredentials) {
      const credFile = join(local, 'credentials.json');
      if (isFile(credFile)) {
        removePathTree(credFile);
        credentialsDeleted = true;
      }
    }
    const maintenanceLocks = includeMaintenanceLocks
      ? clearMaintenanceLocks(maintenanceDir, maintenance.gatePath(root))
      : 0;
    const deliveries = clearDirectoryEntries(join(root, 'autoSkill交付'));
    const projectArtifacts = clearProjectArtifacts(root, Boolean(includeProjects));
    return {
      status: 'cleared',
      root,
      data_id: latestMeta.data_id ?? null,
      include_projects: Boolean(includeProjects),
      include_credentials: Boolean(includeCredentials),
      include_maintenance_locks: Boolean(includeMaintenanceLocks),
      cleared: {
        ...dbCounts,
        cache_entries: cacheEntries,
        deliveries,
        project_artifacts: projectArtifacts,
        credentials_deleted: credentialsDeleted,
        maintenance_locks: maintenanceLocks,
      },
      preserved: [
        'settings.json',
        'data-root.json',
        ...(includeCredentials ? [] : ['credentials.json']),
        ...(includeProjects ? [] : ['projects']),
      ],
    };
  });
}

