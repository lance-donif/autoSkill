// Immutable local execution inputs and content-bound receipts for replay evidence.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chrome } from './browser-config.mts';
import * as store from './core/store.mts';
import { resolve as resolveDataRef } from './data-refs.mts';
import { databasePath, one, rows as queryRows } from './database.mts';
import * as domain from './domain.mts';
import { accountOf, environmentOf, withEnvironment } from './environments.mts';
import * as fileChanges from './file-changes.mts';
import { hexId, isFile, isInside, isRecord, readJsonStrict, sha256, sha256File, stableJson } from './files.mts';
import { withNamedLock, withProjectLock } from './locking.mts';
import { localPath, SKILL, workspace } from './paths.mts';
import * as platformAccounts from './platform-accounts.mts';
import * as projects from './projects.mts';
import { buildRegressionExecutionOrder } from './regression/scheduler.mts';
import * as ir from './replay/ir.mts';
import * as runner from './runner-planning.mts';
import * as secrets from './secrets.mts';
import * as sessions from './sessions.mts';

type JsonRecord = Record<string, unknown>;
type FileStamp = readonly (string | number | null)[];
type StampTable = Map<string, FileStamp> | Record<string, FileStamp>;
type ObserveFn = (file: string) => unknown;
type SourceCheckCache = Map<string, [unknown, Map<string, FileStamp>] | [string, boolean]>;

interface PackageJsonShape {
  version?: string;
  dependencies?: Record<string, string>;
}

interface DigestRef {
  sha256: string;
  size?: number;
}

interface BinaryInfo {
  path: string;
  sha256: string;
}

interface EngineIdentity {
  adapter: string;
  autoskill: string | undefined;
  node: string;
  packages: Record<string, string | null>;
  implementation: Record<string, string | null>;
  runtime: Record<string, BinaryInfo | null>;
}

interface CaseLike extends JsonRecord {
  id: string;
  kind?: string;
  lifecycle?: string;
  extensions?: JsonRecord;
  assertions?: JsonRecord;
  source_capture?: unknown;
  source?: unknown;
  source_ref?: unknown;
}

interface SourcesSnapshot {
  head: unknown;
  files: Record<string, DigestRef>;
  scope: Record<string, DigestRef>;
}

interface RunLike extends JsonRecord {
  id?: string;
  project_id?: string;
  input_manifest?: string;
  input_hash?: string;
  case_ids?: string | string[] | null;
  engine?: string;
}

interface ResultLike extends JsonRecord {
  run_id?: string;
  case_id?: string;
  input_hash?: string;
  case_content_hash?: string;
  status?: string;
  detail?: string | JsonRecord;
}

interface ManifestLike extends JsonRecord {
  schema_version: number;
  project_id: string;
  selected: string[];
  cases: Record<string, CaseLike>;
  case_hashes: Record<string, string>;
  scope_hashes: Record<string, string>;
  config: JsonRecord;
  auth: JsonRecord;
  sources: SourcesSnapshot;
  engine: EngineIdentity;
  credentials: Record<string, string | null>;
  saved_session: unknown;
  api_only: boolean;
  ui_only: boolean;
  mixed: boolean;
  inputs: JsonRecord;
  variables: JsonRecord;
  repetition_index: number;
  repetition_total: number;
  design_version?: unknown;
  regression_schedule?: JsonRecord;
  environment?: JsonRecord;
  account?: JsonRecord;
  _account_credentials?: Record<string, JsonRecord>;
  platform?: JsonRecord;
  override_accounts?: Record<string, unknown>;
  override_sessions?: Record<string, unknown>;
  load?: unknown;
}

function asRecord(value: unknown): value is JsonRecord {
  return isRecord(value);
}

function readPackageJson(): PackageJsonShape {
  const candidates = [
    join(SKILL, '..', 'package.json'),
    join(SKILL, '..', '..', 'package.json'),
    join(SKILL, 'app', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = readJsonStrict(candidate);
      if (asRecord(parsed)) return parsed as PackageJsonShape;
    } catch {
      // Try next package manifest location.
    }
  }
  return { version: '0.0.0' };
}

const packageJson = readPackageJson();
const onTargetStartScope = new AsyncLocalStorage<(() => void) | null>();
const stampCacheScope = new AsyncLocalStorage<StampTable>();

const SOURCE_OBJECT_LIMIT = 4096;
const EVIDENCE_CACHE_LIMIT = 1024;
const sourceObjectCache = new Map<string, [string, boolean]>();
const evidenceCache = new Map<string, [FileStamp[], boolean]>();

export function withTargetStart<T>(handler: (() => void) | null | undefined, callback: () => T): T {
  return onTargetStartScope.run(handler ?? null, callback);
}

export function markTargetStarted(): void {
  const handler = onTargetStartScope.getStore();
  if (typeof handler === 'function') handler();
}

export function stampScope<T>(stamps: StampTable | ((table: StampTable) => T) | null, callback?: (table: StampTable) => T): T {
  const fn = (typeof stamps === 'function' ? stamps : callback) as (table: StampTable) => T;
  const initialStamps = typeof stamps === 'function' ? null : stamps;
  const existing = stampCacheScope.getStore();
  if (existing) return fn(existing);
  const table: StampTable = initialStamps ?? new Map<string, FileStamp>();
  return stampCacheScope.run(table, () => fn(table));
}

export function cachedFileStamp(file: string): FileStamp {
  fileChanges.observe(file);
  const table = stampCacheScope.getStore();
  if (!table) return fileChanges.fileStamp(file) as FileStamp;
  const name = String(file);
  if (table instanceof Map) {
    if (!table.has(name)) table.set(name, fileChanges.fileStamp(file) as FileStamp);
    return table.get(name) as FileStamp;
  }
  if (!Object.hasOwn(table, name)) table[name] = fileChanges.fileStamp(file) as FileStamp;
  return table[name] as FileStamp;
}

export class MissingVariablesError extends Error {
  code: string;
  missing_variables: string[];
  by_case: Record<string, string[]>;
  details: { missing_variables: string[]; by_case: Record<string, string[]> };

  constructor(missingVariables: Iterable<string>, byCase: Record<string, string[]> = {}) {
    const list = [...missingVariables];
    super(`缺少必需变量：${list.join('、')}；请在环境变量或运行参数中补齐后再执行`);
    this.code = 'missing_variables';
    this.missing_variables = list;
    this.by_case = structuredClone(byCase || {});
    this.details = { missing_variables: this.missing_variables, by_case: this.by_case };
  }
}

export function canonical(value: unknown): Buffer {
  return Buffer.from(stableJson(value), 'utf8');
}

export function contentHash(value: unknown): string {
  return sha256(canonical(value));
}

function folder(root: string = workspace()): string {
  return join(localPath(root), 'execution-inputs');
}

export function writeJson(file: unknown, value: unknown): void {
  const f = String(file);
  mkdirSync(dirname(f), { recursive: true });
  const baseName = dirname(f) ? f.split(/[\\/]/).pop() : 'file';
  const tmp = join(dirname(f), `.${baseName}.${hexId()}.tmp`);
  try {
    writeFileSync(tmp, canonical(value));
    renameSync(tmp, f);
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function linkOrWriteTemp(immutableSource: string | null, tmp: string, data: Buffer): void {
  if (!immutableSource) {
    writeFileSync(tmp, data);
    return;
  }
  try {
    linkSync(immutableSource, tmp);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
    if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK', 'ENOSYS'].includes(code)) throw error;
    writeFileSync(tmp, data);
  }
}

function writeObject(data: Buffer, root: string = workspace(), immutableSource: string | null = null): { sha256: string; size: number } {
  const digest = sha256(data);
  const file = join(folder(root), 'objects', digest);
  if (!isFile(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.${digest}.${hexId()}.tmp`);
    try {
      linkOrWriteTemp(immutableSource, tmp, data);
      renameSync(tmp, file);
    } finally {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  } else {
    const existing = sha256File(file);
    if (existing !== digest) throw new Error('冻结输入文件已损坏，请重新生成执行输入');
  }
  return { sha256: digest, size: data.length };
}

function binaryHashCacheFile(root: string = workspace()): string {
  return join(localPath(root), 'binary-hashes.json');
}

function readBinaryHashCache(root: string = workspace()): JsonRecord {
  try {
    const data = readJsonStrict(binaryHashCacheFile(root));
    return asRecord(data) ? data : {};
  } catch {
    return {};
  }
}

function writeBinaryHashCache(cache: JsonRecord, root: string = workspace()): void {
  try {
    const file = binaryHashCacheFile(root);
    mkdirSync(dirname(file), { recursive: true });
    writeJson(file, cache);
  } catch {
    // Best-effort cache write.
  }
}

const memBinaryHashes = new Map<string, string>();

function binaryHash(file: string, size: number, mtime: string, ctime: string, root: string = workspace()): string {
  const memKey = `${file}|${size}|${mtime}|${ctime}`;
  const memHit = memBinaryHashes.get(memKey);
  if (memHit !== undefined) return memHit;
  const cache = readBinaryHashCache(root);
  const entry = cache[file];
  if (
    asRecord(entry)
    && entry.size === size
    && entry.mtime === mtime
    && entry.ctime === ctime
    && typeof entry.sha256 === 'string'
  ) {
    memBinaryHashes.set(memKey, entry.sha256);
    return entry.sha256;
  }
  const digest = sha256File(file) as string;
  cache[file] = { size, mtime, ctime, sha256: digest };
  writeBinaryHashCache(cache, root);
  memBinaryHashes.set(memKey, digest);
  return digest;
}

function binaryInfo(file: unknown, root: string = workspace()): BinaryInfo | null {
  if (!file) return null;
  const source = resolve(String(file));
  const st = statSync(source, { bigint: true });
  return {
    path: source,
    sha256: binaryHash(source, Number(st.size), st.mtimeNs.toString(), st.ctimeNs.toString(), root),
  };
}

const engineFileHashCache = new Map<string, string | null>();

export function engineIdentity(engine: string | undefined, browser: boolean, root: string = workspace()): EngineIdentity {
  const appDir = join(SKILL, 'app/autoskill');
  const implementations = [
    'runner.mts', 'load-testing.mts', 'secrets.mts', 'execution-inputs.mts',
    'replay/api.mts', 'replay/ir.mts', 'core/store.mts',
  ];
  const libraries = ['undici', 'ajv'];
  let runtime: Record<string, BinaryInfo | null> = {};
  if (browser) {
    if (engine !== 'playwright') throw new Error('旧执行器已下线，请用 Playwright 重新运行');
    implementations.push('replay/ui.mts', 'replay/drag.mts', 'replay/ai-turn.mts', 'replay/tabs.mts', 'replay/playwright-driver.mts', 'in-page-asserter.mts');
    libraries.push('playwright-core');
    runtime = {
      browser: binaryInfo(chrome({ root }), root),
      fallback_browser: binaryInfo(chrome({ bundled: true, root }), root),
    };
  }
  const versions: Record<string, string | null> = {};
  for (const name of libraries) {
    versions[name] = packageJson.dependencies?.[name] ?? null;
  }
  const implementation: Record<string, string | null> = {};
  for (const name of implementations) {
    const file = join(appDir, name);
    if (!engineFileHashCache.has(file)) {
      engineFileHashCache.set(file, isFile(file) ? (sha256File(file) as string) : null);
    }
    implementation[name] = engineFileHashCache.get(file) ?? null;
  }
  return {
    adapter: browser ? (engine ?? 'playwright') : 'http',
    autoskill: packageJson.version,
    node: process.versions.node,
    packages: versions,
    implementation,
    runtime,
  };
}

export function validatePostconditions(casesMap: Record<string, CaseLike>, selected: string[] | null = null): unknown {
  return runner.validatePostconditions(casesMap, selected);
}

export const buildPlan = runner.buildPlan;

function closure(chosen: string[], casesMap: Record<string, CaseLike>): string[] {
  return (buildPlan(chosen, casesMap) as Array<[string, ...unknown[]]>).map(([caseId]) => caseId);
}

function validateCandidates(items: CaseLike[]): void {
  const schemaPath = join(SKILL, 'references/case.schema.json');
  const seen = new Set<string>();
  for (const c of items) {
    const errors = store.validateWithSchema(schemaPath, c) as Array<{ json_path?: string }>;
    if (errors.length) {
      throw new Error('候选用例 Schema 不符：' + errors.map((e) => e.json_path).join(', '));
    }
    if (seen.has(c.id)) throw new Error('候选用例编号重复');
    seen.add(c.id);
    if (c.kind === 'ui') ir.validate(c.extensions?.automation);
    else {
      store.validateSavedApiContract(c as unknown as Parameters<typeof store.validateSavedApiContract>[0]);
    }
  }
}

const WORKFLOW_PROJECTION_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'definition.json': ['goal', 'validation'],
  'materialization.json': ['bindings'],
});

function pickProjectedFields(data: Buffer, fields: readonly string[]): DigestRef {
  const doc = JSON.parse(data.toString('utf8'));
  const picked: JsonRecord = {};
  if (asRecord(doc)) {
    for (const key of fields) {
      if (Object.hasOwn(doc, key)) picked[key] = doc[key];
    }
  }
  return { sha256: contentHash(picked) };
}

function sourceScope(name: string, ref: DigestRef, data: Buffer | null): DigestRef | null {
  const parts = name.split('/');
  if (parts[0] === 'knowledge') return null;
  if (parts.length >= 3 && parts[0] === 'workflows') {
    const leaf = parts[2] ?? '';
    if (leaf === 'knowledge.json' || leaf === 'diagnosis.json') return null;
    const fields = WORKFLOW_PROJECTION_FIELDS[leaf];
    if (fields && data) return pickProjectedFields(data, fields);
  }
  return { sha256: ref.sha256, size: ref.size };
}

function recordProjectFile(
  full: string,
  projectFolder: string,
  relDir: string,
  persist: boolean,
  files: Record<string, DigestRef>,
  scope: Record<string, DigestRef>,
  root: string,
): void {
  const data = readFileSync(full);
  const relPosix = full.slice(projectFolder.length + 1).replaceAll('\\', '/');
  const entry = persist
    ? writeObject(data, root)
    : { sha256: sha256(data) as string, size: data.length };
  files[relPosix] = entry;
  if (relDir !== 'knowledge') scope[relPosix] = entry;
}

function walkProjectDir(
  cur: string,
  projectFolder: string,
  relDir: string,
  persist: boolean,
  files: Record<string, DigestRef>,
  scope: Record<string, DigestRef>,
  root: string,
): void {
  for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(cur, entry.name);
    if (entry.isDirectory()) walkProjectDir(full, projectFolder, relDir, persist, files, scope, root);
    else if (entry.isFile()) recordProjectFile(full, projectFolder, relDir, persist, files, scope, root);
  }
}

function collectProjectDirectoryFiles(
  projectFolder: string,
  relDir: string,
  persist: boolean,
  files: Record<string, DigestRef>,
  scope: Record<string, DigestRef>,
  root: string,
): void {
  const dir = join(projectFolder, relDir);
  if (existsSync(dir)) walkProjectDir(dir, projectFolder, relDir, persist, files, scope, root);
}

function collectDomainFileEntry(
  projectId: string,
  projectFolder: string,
  name: string,
  ref: DigestRef,
  head: unknown,
  persist: boolean,
  root: string,
): DigestRef | null {
  const leaf = name.split('/').pop() ?? '';
  const projected = name.startsWith('workflows/') && Object.hasOwn(WORKFLOW_PROJECTION_FIELDS, leaf);
  const data = persist || projected ? (domain.readFile(projectId, name, head as Parameters<typeof domain.readFile>[2]) as Buffer) : null;
  if (persist && data) {
    const source = join(projectFolder, 'domain', 'objects', ref.sha256);
    const frozen = writeObject(data, root, source);
    if (frozen.sha256 !== ref.sha256) throw new Error('来源内容与指定版本不一致');
  }
  return sourceScope(name, ref, data);
}

function collectSources(projectId: string, persist: boolean, root: string = workspace()): SourcesSnapshot {
  const generation = (domain.manifest(projectId) ?? {}) as { head?: unknown; files?: Record<string, DigestRef> };
  const head = generation.head ?? null;
  const files: Record<string, DigestRef> = {};
  const scope: Record<string, DigestRef> = {};
  const projectFolder = projects.path(projectId, root);
  for (const [name, ref] of Object.entries(generation.files ?? {})) {
    if (name === 'case-folders.json') continue;
    files[`domain/${name}`] = { sha256: ref.sha256, size: ref.size };
    const relevant = collectDomainFileEntry(projectId, projectFolder, name, ref, head, persist, root);
    if (relevant !== null) scope[`domain/${name}`] = relevant;
  }
  for (const relDir of ['analysis', 'knowledge']) {
    collectProjectDirectoryFiles(projectFolder, relDir, persist, files, scope, root);
  }
  return { head, files, scope };
}

function authCases(auth: JsonRecord, casesMap: Record<string, CaseLike>, apiOnly: boolean): string[] {
  const keys = apiOnly ? ['api_case', 'api_check_case'] : ['ui_case', 'api_case', 'api_check_case'];
  return keys.map((k) => auth[k]).filter((cid): cid is string => typeof cid === 'string' && cid.length > 0 && Object.hasOwn(casesMap, cid));
}

function jsonMapping(value: unknown, label: string): JsonRecord {
  if (!asRecord(value)) throw new Error(`${label}必须是 JSON 对象`);
  try {
    return JSON.parse(canonical(value).toString('utf8')) as JsonRecord;
  } catch (error) {
    throw new Error(`${label}必须包含有效的 JSON 值`, { cause: error });
  }
}

function cleanInputs(value: unknown): JsonRecord {
  const values = value !== null && value !== undefined ? jsonMapping(value, '运行输入') : {};
  if (Object.hasOwn(values, 'RAND')) throw new Error('RAND 是每次运行自动生成的变量，运行输入不能覆盖它');
  return values;
}

function defaultApiOnly(selected: string[], casesMap: Record<string, CaseLike>): boolean {
  return Boolean(selected.length) && selected.every((key) => {
    const c = casesMap[key];
    if (!c) return false;
    const exec = c.extensions?.execution;
    return c.kind === 'api' && asRecord(exec) && exec.api_only === true;
  });
}

function captureIdsFromString(str: string): Set<string> {
  const out = new Set<string>();
  if (/^capture-[A-Za-z0-9_-]+$/.test(str)) {
    out.add(str);
    return out;
  }
  const parts = str.replaceAll('\\', '/').split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'conversations' && (i === 0 || parts[i - 1] === 'domain')) {
      for (const id of captureIds(parts[i + 1])) {
        out.add(id);
      }
      break;
    }
  }
  return out;
}

function captureIds(value: unknown): Set<string> {
  if (typeof value === 'string') return captureIdsFromString(value);
  const out = new Set<string>();
  const list = asRecord(value) ? Object.values(value) : (Array.isArray(value) ? value : []);
  for (const item of list) {
    for (const id of captureIds(item)) {
      out.add(id);
    }
  }
  return out;
}

function collectReferencedCaptures(casesMap: Record<string, CaseLike>): Set<string> {
  const referenced = new Set<string>();
  for (const c of Object.values(casesMap)) {
    const ext = asRecord(c.extensions) ? c.extensions : {};
    const docSource = asRecord(ext.test_case_document) ? ext.test_case_document.source : null;
    for (const candidate of [c.source_capture, c.source, c.source_ref, ext.source_capture, docSource]) {
      for (const id of captureIds(candidate)) {
        referenced.add(id);
      }
    }
  }
  return referenced;
}

function caseSources(casesMap: Record<string, CaseLike>, scope: Record<string, DigestRef>): Record<string, DigestRef> {
  const referenced = collectReferencedCaptures(casesMap);
  const out: Record<string, DigestRef> = {};
  for (const [name, ref] of Object.entries(scope)) {
    const isCapture = name.startsWith('domain/recordings/') || name.startsWith('domain/conversations/');
    const seg = name.split('/')[2] ?? '';
    if (!isCapture || referenced.has(seg)) out[name] = ref;
  }
  return out;
}

function appendUniqueVars(found: string[], value: unknown): void {
  for (const name of ir.unresolved_variables(value) as Iterable<string>) {
    if (!found.includes(name)) found.push(name);
  }
}

function collectApiVariableRefs(c: CaseLike, found: string[]): void {
  for (const field of ['path', 'headers', 'params', 'json', 'form']) {
    if (Object.hasOwn(c, field)) appendUniqueVars(found, c[field]);
  }
  const assertions = asRecord(c.assertions) ? c.assertions : {};
  for (const field of ['json_equals', 'header_contains', 'body_contains']) {
    if (assertions[field]) appendUniqueVars(found, assertions[field]);
  }
}

function caseVariableReferences(c: CaseLike, envEntry: unknown = null): string[] {
  const found: string[] = [];
  if (c.kind === 'api') {
    collectApiVariableRefs(c, found);
    return found;
  }
  const ext = asRecord(c.extensions) ? c.extensions : {};
  appendUniqueVars(found, ext.automation);
  const authOverride = asRecord(ext.auth_override) ? ext.auth_override : null;
  const entry = asRecord(ext.entry) ? ext.entry : ((authOverride?.mode === 'none') ? null : envEntry);
  if (entry) appendUniqueVars(found, entry);
  return found;
}

function dependencyExtracts(caseId: string, casesMap: Record<string, CaseLike>): Set<string> {
  const produced = new Set<string>();
  const rootCase = casesMap[caseId];
  if (!rootCase) return produced;
  const stack: string[] = [...(projects.dependsOn(rootCase) as string[])];
  const seen = new Set<string>();
  while (stack.length) {
    const depId = stack.pop();
    if (!depId || seen.has(depId) || !Object.hasOwn(casesMap, depId)) continue;
    seen.add(depId);
    const dep = casesMap[depId];
    if (!dep) continue;
    const extract = dep.extensions?.extract;
    if (asRecord(extract)) {
      for (const key of Object.keys(extract)) {
        produced.add(key);
      }
    }
    stack.push(...(projects.dependsOn(dep) as string[]));
  }
  return produced;
}

function populateAccountAliases(target: JsonRecord, account: JsonRecord | null): JsonRecord {
  if (account) {
    if (account.username && !Object.hasOwn(target, 'username')) target.username = account.username;
    if (account.password && !Object.hasOwn(target, 'password')) target.password = account.password;
  }
  const resolvedUser = target.username ?? target.ACCOUNT_USERNAME ?? '';
  const resolvedPass = target.password ?? target.ACCOUNT_PASSWORD ?? '';
  if (resolvedUser !== '') {
    if (!Object.hasOwn(target, 'username')) target.username = resolvedUser;
    if (!Object.hasOwn(target, 'ACCOUNT_USERNAME')) target.ACCOUNT_USERNAME = resolvedUser;
  }
  if (resolvedPass !== '') {
    if (!Object.hasOwn(target, 'password')) target.password = resolvedPass;
    if (!Object.hasOwn(target, 'ACCOUNT_PASSWORD')) target.ACCOUNT_PASSWORD = resolvedPass;
  }
  return target;
}

function availableVariables(config: JsonRecord, inputs: JsonRecord | null, account: JsonRecord | null): JsonRecord {
  const envObj = asRecord(config._environment) ? config._environment : null;
  const envVars = asRecord(envObj?.variables) ? envObj.variables : {};
  const accVars = asRecord(account?.variables) ? account.variables : {};
  const merged: JsonRecord = { ...envVars, ...accVars };
  populateAccountAliases(merged, account);
  if (inputs) {
    Object.assign(merged, inputs);
    populateAccountAliases(merged, null);
  }
  return merged;
}

export function findMissingVariables(
  casesMap: Record<string, CaseLike>,
  selected: string[],
  config: JsonRecord,
  inputs: JsonRecord | null = null,
  {
    auth = null, account = null, savedSession = null,
  }: { auth?: JsonRecord | null; account?: JsonRecord | null; savedSession?: JsonRecord | null } = {},
): { missing: string[]; by_case: Record<string, string[]> } {
  const plan = buildPlan(selected, casesMap) as Array<[string, ...unknown[]]>;
  const available = availableVariables(config, inputs, account);
  const envObj = asRecord(config._environment) ? config._environment : null;
  const envEntry = envObj?.entry ?? null;
  const uiCase = typeof auth?.ui_case === 'string' ? auth.ui_case : '';
  const hasLoginState = (uiCase.length > 0 && Object.hasOwn(casesMap, uiCase)) || Boolean(savedSession?.ui);
  const stateVarsObj = asRecord(auth?.state_variables) ? auth.state_variables : {};
  const stateVars = new Set(hasLoginState ? Object.keys(stateVarsObj) : []);
  const missing: string[] = [];
  const byCase: Record<string, string[]> = {};
  for (const [caseId] of plan) {
    const c = casesMap[caseId];
    if (!c) continue;
    const produced = new Set(['RAND', ...stateVars, ...dependencyExtracts(caseId, casesMap)]);
    const caseMissing = caseVariableReferences(c, envEntry).filter(
      (name) => !produced.has(name) && (!Object.hasOwn(available, name) || available[name] === null || available[name] === undefined || available[name] === ''),
    );
    if (caseMissing.length) {
      byCase[caseId] = caseMissing;
      for (const name of caseMissing) {
        if (!missing.includes(name)) missing.push(name);
      }
    }
  }
  return { missing, by_case: byCase };
}

function computeScope(
  casesMap: Record<string, CaseLike>,
  caseId: string,
  config: JsonRecord,
  auth: JsonRecord,
  sources: SourcesSnapshot,
  engines: Record<string, EngineIdentity>,
  credentials: Record<string, string | null>,
  {
    apiOnly = false, inputs = null, account = null,
  }: { apiOnly?: boolean; inputs?: JsonRecord | null; account?: JsonRecord | null } = {},
): string {
  let selected = closure([caseId], casesMap);
  const extras = authCases(auth, casesMap, apiOnly);
  selected = closure([...new Set([...selected, ...extras])], casesMap);
  const subset: Record<string, CaseLike> = {};
  for (const key of selected) {
    const item = casesMap[key];
    if (item) subset[key] = item;
  }
  const names = secrets.references([subset, config, auth, inputs]) as Iterable<string>;
  const engine = engines[Object.values(subset).some((c) => c.kind === 'ui') ? 'ui' : 'api'];
  const creds: Record<string, string | null> = {};
  for (const key of [...names].sort()) {
    creds[key] = credentials[key] ?? null;
  }
  const scope: JsonRecord = { cases: subset, config, auth, sources: caseSources(subset, sources.scope), engine, credentials: creds };
  if (apiOnly || (inputs && Object.keys(inputs).length) || account) {
    const execution: JsonRecord = { api_only: apiOnly, inputs: inputs ?? {} };
    if (account) execution.account = account;
    scope.execution = execution;
  }
  return contentHash(scope);
}

interface EnvironmentContext {
  environment: JsonRecord | null;
  config: JsonRecord;
  accountFull: JsonRecord | null;
  accountSummary: JsonRecord | null;
  platformId: string;
  savedSession: unknown;
}

interface CaptureOptions {
  candidateCases?: CaseLike[] | null;
  candidateAuth?: unknown;
  apiOnly?: boolean;
  uiOnly?: boolean;
  mixed?: boolean;
  inputs?: unknown;
  environmentId?: string | null;
  accountId?: string | null;
  strictVariables?: boolean;
  useActiveContext?: boolean;
  persist?: boolean;
  trigger?: string;
  regression?: unknown;
  repetitionIndex?: number;
  repetitionTotal?: number;
  designVersion?: unknown;
  root?: string;
}

function loadScopedSession(projectId: string, platformId: string, environmentId: string, accountId: string, root: string = workspace()): unknown {
  if (platformId || environmentId || accountId) {
    return sessions.load(projectId, { platformId, environmentId, accountId }, root);
  }
  return sessions.load(projectId, {}, root);
}

function extractOverrideAccountId(c: CaseLike): string {
  const override = c.extensions?.auth_override;
  if (!asRecord(override) || override.mode !== 'account') return '';
  return String(override.account_id ?? '').trim();
}

function freezeOverrideAccounts(
  projectId: string,
  casesMap: Record<string, CaseLike>,
  environment: JsonRecord | null,
  { persist, apiOnly, root = workspace() }: { persist: boolean; apiOnly: boolean; root?: string },
): [Record<string, unknown>, Record<string, JsonRecord>, Record<string, unknown>] {
  const summaries: Record<string, unknown> = {};
  const creds: Record<string, JsonRecord> = {};
  const saved: Record<string, unknown> = {};
  const envId = String(environment?.id ?? '');
  const envPlatform = String(environment?.platform_id ?? '');
  for (const c of Object.values(casesMap)) {
    const oid = extractOverrideAccountId(c);
    if (!oid || Object.hasOwn(summaries, oid)) continue;
    const account = platformAccounts.getAccount(oid, { includePassword: true, root }) as JsonRecord | null;
    if (!account) continue;
    summaries[oid] = platformAccounts.summaryForResult(account, { mode: 'account' });
    creds[oid] = {
      username: account.username ?? '',
      password: account.password ?? '',
      variables: structuredClone(asRecord(account.variables) ? account.variables : {}),
    };
    if (persist && !apiOnly) {
      const pid = String(account.platform_id || envPlatform);
      saved[oid] = sessions.load(projectId, { platformId: pid, environmentId: envId, accountId: oid }, root);
    }
  }
  return [summaries, creds, saved];
}

function seedVariables(environment: JsonRecord | null, account: JsonRecord | null, values: JsonRecord): JsonRecord {
  const seed: JsonRecord = {};
  const sources = [
    asRecord(environment?.variables) ? environment.variables : {},
    asRecord(account?.variables) ? account.variables : {},
  ];
  for (const source of sources) {
    for (const [key, item] of Object.entries(source)) {
      if (item !== null && item !== undefined && item !== '') {
        seed[key] = structuredClone(item);
      }
    }
  }
  populateAccountAliases(seed, account);
  Object.assign(seed, structuredClone(values));
  populateAccountAliases(seed, null);
  return seed;
}

export function latestProjectHistory(projectId: string, root: string = workspace()): unknown[] {
  if (!isFile(databasePath(root))) return [];
  try {
    return queryRows(
      `SELECT r.case_id, r.status, r.category, r.reason
       FROM results r
       INNER JOIN (
         SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? GROUP BY case_id
       ) latest ON latest.max_id = r.id
       WHERE r.project_id = ?`,
      [projectId, projectId] as unknown as Parameters<typeof queryRows>[1],
      root,
    ) as unknown[];
  } catch {
    return [];
  }
}

function applyRegressionOrdering({
  projectId, active, selected, auth, resolvedApiOnly, regression, trigger, root,
}: {
  projectId: string;
  active: Record<string, CaseLike>;
  selected: string[];
  auth: JsonRecord;
  resolvedApiOnly: boolean;
  regression: unknown;
  trigger: string;
  root: string;
}): [string[], JsonRecord] {
  const regSpec = asRecord(regression) ? regression : {};
  const history = regSpec.history ?? latestProjectHistory(projectId, root);
  const replayableCases = Object.values(active).filter(
    (c) => c.lifecycle === 'active' && ir.is_replayable(c) && (!resolvedApiOnly || c.kind === 'api'),
  );
  const ordered = buildRegressionExecutionOrder({
    cases: replayableCases,
    selectedIds: selected,
    auth,
    history,
    impact: regSpec.impact ?? regSpec,
    inventoryDiff: regSpec.inventoryDiff ?? regSpec.inventory_diff ?? null,
    modelFreeOnly: true,
  } as unknown as Parameters<typeof buildRegressionExecutionOrder>[0]) as {
    ordered_selected_ids: string[];
    ordered_all_ids: string[];
    by_case_id: unknown;
    schedule: { summary: unknown };
  };
  const nextSelected = ordered.ordered_selected_ids.length ? ordered.ordered_selected_ids : selected;
  const meta: JsonRecord = {
    trigger: trigger || 'regression',
    model_free_only: true,
    ordered_selected_ids: nextSelected,
    ordered_all_ids: ordered.ordered_all_ids,
    by_case_id: ordered.by_case_id,
    summary: ordered.schedule.summary,
  };
  return [nextSelected, meta];
}

function assertApiOnlyCompatibility(casesMap: Record<string, CaseLike>, selected: string[], active: Record<string, CaseLike>): void {
  const uiCases = Object.entries(casesMap).filter(([, c]) => c.kind === 'ui').map(([k]) => k);
  if (uiCases.length) {
    throw new Error(`独立接口运行包含页面用例或页面依赖：${uiCases.join('、')}；请先补齐对应的 HTTP 登录或前置请求`);
  }
  const unresolved = closure(selected, active).filter((k) => {
    const exec = active[k]?.extensions?.execution;
    return asRecord(exec) && exec.unresolved_recorded_credentials;
  });
  if (unresolved.length) {
    throw new Error(`独立接口运行仍依赖录制捕获的临时凭据：${unresolved.join('、')}；请补齐 API 登录或明确输入来源后重新生成候选`);
  }
}

function resolveInitialSelection(active: Record<string, CaseLike>, chosen: string[] | null | undefined, apiOnly: boolean): string[] {
  const selected = chosen?.length
    ? [...new Set(chosen)]
    : Object.entries(active)
      .filter(([, c]) => ir.is_replayable(c) && (!apiOnly || c.kind === 'api'))
      .map(([k]) => k);
  const missing = selected.filter((k) => !Object.hasOwn(active, k) || active[k]?.lifecycle !== 'active');
  if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
  const notReady = selected.filter((k) => !ir.is_replayable(active[k]));
  if (notReady.length) throw new Error(`这些用例还没有可回放的步骤：${notReady.join('、')}`);
  if (!selected.length) throw new Error('项目里还没有可回放的用例；先录制一条');
  return selected;
}

function resolveCaptureAuth(projectId: string, candidateAuth: unknown, uiOnly: boolean, resolvedApiOnly: boolean, root: string): JsonRecord {
  let auth: JsonRecord = candidateAuth == null ? projects.auth(projectId, root) : jsonMapping(candidateAuth, '候选登录配置');
  if (uiOnly) auth = Object.fromEntries(Object.entries(auth).filter(([k]) => k !== 'api_case'));
  if (resolvedApiOnly) {
    auth = Object.fromEntries(Object.entries(auth).filter(([k]) => k !== 'ui_case' && k !== 'state_variables'));
  }
  return auth;
}

function selectCaptureCases(
  projectId: string,
  chosen: string[] | null | undefined,
  candidateCases: CaseLike[] | null,
  candidateAuth: unknown,
  apiOnly: boolean,
  uiOnly: boolean,
  mixed: boolean,
  { regression = null, trigger = 'manual', root = workspace() }: { regression?: unknown; trigger?: string; root?: string } = {},
): [string[], Record<string, CaseLike>, JsonRecord, boolean, JsonRecord | null] {
  const active: Record<string, CaseLike> = Object.fromEntries(
    projects.cases(projectId, { root }).map((c) => [c.id, c as CaseLike]),
  );
  if (candidateCases != null) {
    validateCandidates(candidateCases);
    for (const c of candidateCases) {
      active[c.id] = structuredClone(c);
    }
  }
  let selected = resolveInitialSelection(active, chosen, apiOnly);
  const resolvedApiOnly = apiOnly || (!mixed && defaultApiOnly(selected, active));
  const auth = resolveCaptureAuth(projectId, candidateAuth, uiOnly, resolvedApiOnly, root);

  let regressionSchedule: JsonRecord | null = null;
  if ((candidateCases == null || trigger !== 'candidate') && (Boolean(regression) || trigger === 'regression' || !chosen?.length)) {
    [selected, regressionSchedule] = applyRegressionOrdering({
      projectId, active, selected, auth, resolvedApiOnly, regression, trigger, root,
    });
  }

  const included = closure([...new Set([...selected, ...authCases(auth, active, resolvedApiOnly)])], active);
  const casesMap: Record<string, CaseLike> = {};
  for (const k of included) {
    const item = active[k];
    if (item) casesMap[k] = item;
  }
  if (uiOnly && Object.values(casesMap).some((c) => c.kind !== 'ui')) throw new Error('纯 UI 路径包含接口依赖');
  if (resolvedApiOnly) assertApiOnlyCompatibility(casesMap, selected, active);
  return [selected, casesMap, auth, resolvedApiOnly, regressionSchedule];
}

function attachContextFields(
  manifest: ManifestLike,
  environment: JsonRecord | null,
  accountFull: JsonRecord | null,
  accountSummary: JsonRecord | null,
  platformId: string,
  overrideSummaries: Record<string, unknown>,
  overrideCreds: Record<string, JsonRecord>,
  overrideSessions: Record<string, unknown>,
  root: string = workspace(),
): ManifestLike {
  if (environment) manifest.environment = environment;
  if (accountSummary && accountFull) {
    manifest.account = accountSummary;
    manifest._account_credentials = {
      [String(accountFull.id || '')]: {
        username: accountFull.username ?? '',
        password: accountFull.password ?? '',
        variables: structuredClone(asRecord(accountFull.variables) ? accountFull.variables : {}),
      },
    };
  }
  if (platformId) {
    const platform = platformAccounts.getPlatform(platformId, root) as JsonRecord | null;
    if (platform) manifest.platform = platform;
  }
  if (Object.keys(overrideSummaries).length) {
    manifest.override_accounts = overrideSummaries;
    manifest._account_credentials = { ...manifest._account_credentials, ...overrideCreds };
  }
  if (Object.keys(overrideSessions).length) {
    manifest.override_sessions = overrideSessions;
  }
  return manifest;
}

function enforceStrictVariables({
  environment, accountFull, selected, auth, casesMap, config, values, savedSession,
}: {
  environment: JsonRecord | null;
  accountFull: JsonRecord | null;
  selected: string[];
  auth: JsonRecord;
  casesMap: Record<string, CaseLike>;
  config: JsonRecord;
  values: JsonRecord;
  savedSession: unknown;
}): void {
  const needsInheritedLogin = selected.some((id) => {
    const override = casesMap[id]?.extensions?.auth_override;
    const mode = asRecord(override) ? (override.mode ?? 'inherit') : 'inherit';
    return id !== auth.ui_case && id !== auth.api_case && mode === 'inherit';
  });
  if (environment?.login_required && !accountFull && needsInheritedLogin) {
    throw new Error('当前环境需要登录，但未配置可用账号');
  }
  const check = findMissingVariables(casesMap, selected, config, values, {
    auth, account: accountFull, savedSession: asRecord(savedSession) ? savedSession : null,
  });
  if (check.missing.length) throw new MissingVariablesError(check.missing, check.by_case);
}

function hasCrossKindDependency(casesMap: Record<string, CaseLike>, auth: JsonRecord): boolean {
  return Object.values(casesMap).some((c) => (
    (projects.dependsOn(c) as string[]).some((id) => casesMap[id]?.kind !== c.kind && id !== auth.ui_case && id !== auth.api_case)
  ));
}

function resolveEnvironmentAndAccount(
  projectId: string,
  environmentId: string | null,
  accountId: string | null,
  useActiveContext: boolean,
  persist: boolean,
  resolvedApiOnly: boolean,
  root: string,
): EnvironmentContext {
  const cfg = projects.config(projectId, root);
  const environment = environmentOf(cfg, environmentId as unknown as Parameters<typeof environmentOf>[1], { useActive: useActiveContext }) as JsonRecord | null;
  const config = withEnvironment(cfg, environment as unknown as Parameters<typeof withEnvironment>[1]) as JsonRecord;
  config.ignore_https_errors = ir.ignore_https_errors(config);
  if (!config.base_url) {
    throw new Error('项目还没有被测地址；开发完成后用 autoskill project update <项目> --url <地址> 补充，再执行');
  }
  const accountFull = accountOf(cfg, environment as unknown as Parameters<typeof accountOf>[1], accountId as unknown as Parameters<typeof accountOf>[2], {
    useActive: useActiveContext, includePassword: true, root,
  }) as JsonRecord | null;
  const accountSummary = accountFull ? (platformAccounts.summaryForResult(accountFull, { mode: 'account' }) as JsonRecord) : null;
  const envId = String(environment?.id ?? '');
  const platformId = String(accountFull?.platform_id || environment?.platform_id || '');
  const resolvedAccountId = String(accountFull?.id ?? '');
  const savedSession = persist && !resolvedApiOnly
    ? loadScopedSession(projectId, platformId, envId, resolvedAccountId, root)
    : {};
  return { environment, config, accountFull, accountSummary, platformId, savedSession };
}

function buildCaseScopeHashes(
  casesMap: Record<string, CaseLike>,
  config: JsonRecord,
  auth: JsonRecord,
  sources: SourcesSnapshot,
  identities: Record<string, EngineIdentity>,
  credentials: Record<string, string | null>,
  resolvedApiOnly: boolean,
  values: JsonRecord,
  accountSummary: JsonRecord | null,
): Record<string, string> {
  const scopes: Record<string, string> = {};
  for (const key of Object.keys(casesMap)) {
    scopes[key] = computeScope(casesMap, key, config, auth, sources, identities, credentials, {
      apiOnly: resolvedApiOnly, inputs: values, account: accountSummary,
    });
  }
  return scopes;
}

function normalizePositiveCount(val: unknown): number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 1 ? val : 1;
}

function buildCapturedManifest({
  projectId, selected, casesMap, auth, resolvedApiOnly, uiOnly, mixed, values,
  ctx, persist, engine, repetitionIndex, repetitionTotal, designVersion, regressionSchedule, root,
}: {
  projectId: string;
  selected: string[];
  casesMap: Record<string, CaseLike>;
  auth: JsonRecord;
  resolvedApiOnly: boolean;
  uiOnly: boolean;
  mixed: boolean;
  values: JsonRecord;
  ctx: EnvironmentContext;
  persist: boolean;
  engine: string | undefined;
  repetitionIndex: number;
  repetitionTotal: number;
  designVersion: unknown;
  regressionSchedule: JsonRecord | null;
  root: string;
}): ManifestLike {
  const hasUi = Object.values(casesMap).some((c) => c.kind === 'ui');
  const identity = engineIdentity(resolvedApiOnly ? 'http' : engine, hasUi, root);
  const identities: Record<string, EngineIdentity> = { ui: identity, api: hasUi ? engineIdentity(engine, false, root) : identity };
  const sources = collectSources(projectId, persist, root);
  const names = secrets.references([casesMap, ctx.config, auth, values]) as Iterable<string>;
  const credentials: Record<string, string | null> = Object.fromEntries(
    [...names].sort().map((n) => [n, secrets.getSecret(n, root) as string | null]),
  );
  const scopes = buildCaseScopeHashes(
    casesMap, ctx.config, auth, sources, identities, credentials, resolvedApiOnly, values, ctx.accountSummary,
  );
  const seed = seedVariables(ctx.environment, ctx.accountFull, values);
  const [overrideSummaries, overrideCreds, overrideSessions] = freezeOverrideAccounts(
    projectId, casesMap, ctx.environment, { persist, apiOnly: resolvedApiOnly, root },
  );
  const manifest: ManifestLike = {
    schema_version: 1,
    project_id: projectId,
    selected,
    cases: casesMap,
    case_hashes: Object.fromEntries(Object.entries(casesMap).map(([k, c]) => [k, contentHash(c)])),
    scope_hashes: scopes,
    config: ctx.config,
    auth,
    sources,
    engine: identity,
    credentials,
    saved_session: ctx.savedSession,
    api_only: resolvedApiOnly,
    ui_only: uiOnly,
    mixed: mixed || (!resolvedApiOnly && hasCrossKindDependency(casesMap, auth)),
    inputs: values,
    variables: { ...seed, ...(persist ? { RAND: hexId('', 6) } : {}) },
    repetition_index: normalizePositiveCount(repetitionIndex),
    repetition_total: normalizePositiveCount(repetitionTotal),
  };
  if (designVersion !== null && designVersion !== undefined) manifest.design_version = designVersion;
  if (regressionSchedule) manifest.regression_schedule = regressionSchedule;
  return attachContextFields(
    manifest, ctx.environment, ctx.accountFull, ctx.accountSummary, ctx.platformId,
    overrideSummaries, overrideCreds, overrideSessions, root,
  );
}

export function capture(
  projectId: string,
  chosen: string[] | null | undefined,
  engine: string | undefined,
  {
    candidateCases = null, candidateAuth = null, apiOnly = false, uiOnly = false, mixed = false, inputs = null,
    environmentId = null, accountId = null, strictVariables = false, useActiveContext = true, persist = true,
    trigger = 'manual', regression = null, repetitionIndex = 1, repetitionTotal = 1, designVersion = null,
    root = workspace(),
  }: CaptureOptions = {},
): ManifestLike {
  if (typeof apiOnly !== 'boolean') throw new Error('api_only 必须是布尔值');
  const values = cleanInputs(inputs);
  const runCapture = (): ManifestLike => {
    const [selected, casesMap, auth, resolvedApiOnly, regressionSchedule] = selectCaptureCases(
      projectId, chosen, candidateCases, candidateAuth, apiOnly, uiOnly, mixed, { regression, trigger, root },
    );
    const ctx = resolveEnvironmentAndAccount(
      projectId, environmentId, accountId, useActiveContext, persist, resolvedApiOnly, root,
    );
    if (strictVariables) {
      enforceStrictVariables({
        environment: ctx.environment, accountFull: ctx.accountFull, selected, auth, casesMap,
        config: ctx.config, values, savedSession: ctx.savedSession,
      });
    }
    return buildCapturedManifest({
      projectId, selected, casesMap, auth, resolvedApiOnly, uiOnly, mixed, values,
      ctx, persist, engine, repetitionIndex, repetitionTotal, designVersion, regressionSchedule, root,
    });
  };
  return persist ? (withProjectLock(projectId, runCapture, root) as ManifestLike) : runCapture();
}

export function freeze(
  projectId: string,
  chosen: string[] | null | undefined,
  engine: string | undefined,
  {
    candidateCases = null, candidateAuth = null, apiOnly = false, uiOnly = false, mixed = false, inputs = null,
    environmentId = null, accountId = null, strictVariables = false, useActiveContext = true, load: loadSpec = null,
    trigger = 'manual', regression = null, repetitionIndex = 1, repetitionTotal = 1, designVersion = null,
    root = workspace(),
  }: CaptureOptions & { load?: unknown } = {},
): [{ input_manifest: string; input_hash: string }, ManifestLike] {
  return withProjectLock(projectId, () => withNamedLock('input-store', 'replay', () => {
    const manifest = capture(projectId, chosen, engine, {
      candidateCases, candidateAuth, apiOnly, uiOnly, mixed, inputs, environmentId, accountId,
      strictVariables, useActiveContext, persist: true, trigger, regression,
      repetitionIndex, repetitionTotal, designVersion, root,
    });
    if (loadSpec !== null && loadSpec !== undefined) {
      manifest.load = structuredClone(loadSpec);
    }
    const digest = contentHash(manifest);
    const file = join(folder(root), `${digest}-${hexId()}.json`);
    writeJson(file, manifest);
    return [{ input_manifest: file, input_hash: digest }, manifest];
  }, root), root) as [{ input_manifest: string; input_hash: string }, ManifestLike];
}

function readBytes(file: unknown, observe: ObserveFn | null | undefined, { within = null }: { within?: string | null } = {}): Buffer {
  if (observe) observe(String(file));
  const resolved = resolve(String(file));
  if (within !== null && !isInside(resolve(String(within)), resolved)) {
    throw new Error('执行证据不在本次运行目录内');
  }
  return readFileSync(resolved);
}

function lookupCachedSourceMatch(fileStr: string, key: string, cache: SourceCheckCache | null | undefined): boolean | null {
  const localHit = cache?.get(fileStr);
  if (localHit && localHit[0] === key && typeof localHit[1] === 'boolean') return localHit[1];
  const sharedHit = sourceObjectCache.get(fileStr);
  if (sharedHit && sharedHit[0] === key) {
    if (cache) cache.set(fileStr, sharedHit);
    return sharedHit[1];
  }
  return null;
}

function saveSourceObjectCache(fileStr: string, key: string, valid: boolean, cache: SourceCheckCache | null | undefined): void {
  const entry: [string, boolean] = [key, valid];
  if (cache) cache.set(fileStr, entry);
  if (sourceObjectCache.size >= SOURCE_OBJECT_LIMIT && !sourceObjectCache.has(fileStr)) {
    const oldest = sourceObjectCache.keys().next().value;
    if (oldest !== undefined) sourceObjectCache.delete(oldest);
  }
  sourceObjectCache.set(fileStr, entry);
}

function sourceMatches(
  file: string,
  reference: DigestRef,
  cache: SourceCheckCache | null | undefined,
  { stamp = null }: { stamp?: unknown } = {},
): boolean {
  const fileStr = String(file);
  const observed: FileStamp = Array.isArray(stamp) ? (stamp as unknown as FileStamp) : cachedFileStamp(fileStr);
  const canShare = Boolean(fileChanges.reusable(observed));
  const key = canShare ? stableJson([observed, reference.sha256, reference.size]) : '';
  if (canShare) {
    const hit = lookupCachedSourceMatch(fileStr, key, cache);
    if (hit !== null) return hit;
  }
  const data = readFileSync(fileStr);
  const valid = data.length === reference.size && sha256(data) === reference.sha256;
  if (canShare) {
    if (stableJson(fileChanges.fileStamp(fileStr)) !== stableJson(observed)) return false;
    saveSourceObjectCache(fileStr, key, valid, cache);
  }
  return valid;
}

function readCachedManifest(saved: unknown, observe: ObserveFn): ManifestLike | null {
  if (!Array.isArray(saved) || saved.length !== 2) return null;
  const cachedManifest = saved[0];
  const cachedStamps = saved[1];
  if (!(cachedStamps instanceof Map)) return null;
  for (const [f, expectedStamp] of cachedStamps.entries()) {
    if (stableJson(observe(String(f))) !== stableJson(expectedStamp)) return null;
  }
  return structuredClone(cachedManifest) as ManifestLike;
}

function verifyManifestEngine(manifest: ManifestLike, engine: string | undefined, root: string): void {
  const hasUi = Object.values(manifest.cases).some((c) => c.kind === 'ui');
  const current = engineIdentity(engine, hasUi, root);
  current.runtime = Object.fromEntries(
    Object.entries(manifest.engine.runtime ?? {}).map(([k, ref]) => [k, ref ? binaryInfo(ref.path, root) : null]),
  );
  if (stableJson(current) !== stableJson(manifest.engine)) {
    throw new Error('执行引擎已在排队期间变更，请用当前引擎重新创建运行');
  }
}

function verifyManifestIntegrity(
  manifest: ManifestLike,
  run: RunLike,
  observe: ObserveFn,
  sourceChecks: SourceCheckCache | null | undefined,
  root: string,
): void {
  if (contentHash(manifest) !== run.input_hash || manifest.project_id !== run.project_id) {
    throw new Error('执行输入摘要不匹配');
  }
  const chosen = typeof run.case_ids === 'string' ? JSON.parse(run.case_ids) : run.case_ids;
  if (chosen != null && stableJson(chosen) !== stableJson(manifest.selected)) {
    throw new Error('运行选择的用例与冻结输入不一致');
  }
  const objects = join(root, '.local/execution-inputs/objects');
  for (const ref of Object.values(manifest.sources.files)) {
    const file = join(objects, ref.sha256);
    if (!sourceMatches(file, ref, sourceChecks, { stamp: observe(file) })) {
      throw new Error('执行来源证据已损坏');
    }
  }
}

export function load(
  run: RunLike,
  { checkEngine = false, observe: observeHook = null, sourceChecks = null, root = workspace() }: {
    checkEngine?: boolean;
    observe?: ObserveFn | null;
    sourceChecks?: SourceCheckCache | null;
    root?: string;
  } = {},
): ManifestLike {
  const cacheKey = stableJson([
    'manifest', run.input_manifest, run.input_hash, run.project_id,
    typeof run.case_ids === 'string' ? run.case_ids : JSON.stringify(run.case_ids),
  ]);
  const stamps = new Map<string, FileStamp>();
  const observe: ObserveFn = (file) => {
    const f = String(file);
    const custom = observeHook ? observeHook(f) : null;
    const s: FileStamp = Array.isArray(custom) ? (custom as unknown as FileStamp) : cachedFileStamp(f);
    stamps.set(f, s);
    return s;
  };
  try {
    const cached = !checkEngine && sourceChecks ? readCachedManifest(sourceChecks.get(cacheKey), observe) : null;
    if (cached) return cached;
    const manifest = JSON.parse(readBytes(resolveDataRef(run.input_manifest, root), observe).toString('utf8')) as ManifestLike;
    verifyManifestIntegrity(manifest, run, observe, sourceChecks, root);
    if (checkEngine) verifyManifestEngine(manifest, run.engine, root);
    if (sourceChecks && !checkEngine && [...stamps.values()].every((s) => Boolean(fileChanges.reusable(s)))) {
      sourceChecks.set(cacheKey, [manifest, stamps]);
    }
    return structuredClone(manifest);
  } catch (error) {
    throw new Error('执行输入或来源证据缺失，不能将旧历史作为当前验证', { cause: error });
  }
}

function executionInterval(references: JsonRecord[], observe: ObserveFn | null | undefined, root: string = workspace()): [number, number] | null {
  const actual = references
    .filter((ref) => ref.kind === 'case' || ref.kind === 'relogin_retry')
    .map((ref) => JSON.parse(readBytes(resolveDataRef(ref.path, root), observe).toString('utf8')) as JsonRecord);
  if (!actual.length) return null;
  const intervals = actual.map((receipt): [number, number] => [
    Date.parse(String(receipt.started_at)),
    Date.parse(String(receipt.finished_at)),
  ]);
  if (intervals.some(([s, f]) => !Number.isFinite(s) || !Number.isFinite(f) || s > f)) {
    throw new Error('执行回执的结束时间早于开始时间');
  }
  return [Math.min(...intervals.map(([s]) => s)), Math.max(...intervals.map(([, f]) => f))];
}

function postconditionOrder(
  source: JsonRecord[],
  targets: JsonRecord[],
  outcome: JsonRecord,
  observe: ObserveFn | null | undefined,
  root: string,
): boolean {
  const original = executionInterval(source, observe, root);
  const following = targets.map((target) => {
    const detail = typeof target.detail === 'string' ? JSON.parse(target.detail) : target.detail;
    const attempts = asRecord(detail) && Array.isArray(detail.attempts) ? (detail.attempts as JsonRecord[]) : [];
    return executionInterval(attempts, observe, root);
  });
  if (outcome.business_status === 'Pass' && (original === null || following.some((iv) => iv === null))) {
    return false;
  }
  return original === null || following.every((iv) => iv === null || iv[0] >= original[1]);
}

function matchesReceiptMetadata(
  receipt: unknown,
  ref: JsonRecord,
  run: RunLike,
  result: ResultLike,
  expectedScopeHash: string | undefined,
): receipt is JsonRecord {
  return asRecord(receipt)
    && contentHash(receipt) === ref.sha256
    && receipt.run_id === run.id
    && receipt.id === ref.id
    && receipt.input_hash === run.input_hash
    && receipt.case_content_hash === result.case_content_hash
    && receipt.case_id === result.case_id
    && receipt.state === 'completed'
    && receipt.case_scope_hash === expectedScopeHash;
}

function matchesReceiptOutcomeFields(ref: JsonRecord, receipt: JsonRecord): boolean {
  const outcome = receipt.outcome;
  return asRecord(outcome)
    && ref.status === outcome.status
    && ref.business_status === outcome.business_status
    && ref.kind === receipt.kind;
}

function matchesDetailOutcome(resultStatus: unknown, detail: JsonRecord, outcomes: JsonRecord[]): boolean {
  const failed = outcomes.find((o) => o.business_status === 'Fail') ?? null;
  const last = outcomes[outcomes.length - 1];
  if (!last) return false;
  const selected = failed || last;
  const expectedStatus = failed ? 'Fail' : last.status;
  const expectedBusiness = failed ? 'Fail' : (last.business_status ?? 'Unverified');
  const targetStartedMatches = last.target_started == null
    || ['steps', 'request', 'response'].every((k) => stableJson(detail[k] ?? null) === stableJson(last[k] || null));
  return resultStatus === expectedStatus
    && detail.business_status === expectedBusiness
    && detail.business_verified === (expectedBusiness === 'Pass')
    && detail.execution_status === last.execution_status
    && detail.target_started === last.target_started
    && detail.execution_only_pass === last.execution_only_pass
    && targetStartedMatches
    && detail.performance_status === last.performance_status
    && stableJson(detail.assertions ?? []) === stableJson(selected.assertions ?? [])
    && stableJson(detail.performance_assertions ?? []) === stableJson(last.performance_assertions ?? [])
    && ['postcondition_source', 'postcondition_results', 'setup_cases'].every(
      (k) => contentHash(detail[k] ?? null) === contentHash(last[k] ?? null),
    );
}

function extractValidDetailAttempts(detail: unknown, expectedScopeHash: string | undefined): JsonRecord[] | null {
  if (!asRecord(detail) || detail.case_scope_hash !== expectedScopeHash) return null;
  const attempts = detail.attempts;
  if (!Array.isArray(attempts) || !attempts.length || attempts.some((r) => !asRecord(r))) return null;
  return attempts as JsonRecord[];
}

export class ReplayEvidence {
  root: string;
  run: RunLike;
  _observeInputs: ObserveFn | null;
  _observe: ObserveFn | null;
  _shareInputs: boolean;
  manifest: ManifestLike;

  constructor(
    run: RunLike,
    { observeInputs = null, observeReceipt = null, sourceChecks = null, root = workspace() }: {
      observeInputs?: ObserveFn | null;
      observeReceipt?: ObserveFn | null;
      sourceChecks?: SourceCheckCache | null;
      root?: string;
    } = {},
  ) {
    this.root = root;
    this.run = Object.fromEntries(['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((k) => [k, run[k]])) as RunLike;
    this._observeInputs = observeInputs;
    this._observe = observeReceipt;
    this._shareInputs = true;

    const observe: ObserveFn = (file) => {
      const stamp = observeInputs ? observeInputs(file) : null;
      const observed: FileStamp = Array.isArray(stamp) ? (stamp as unknown as FileStamp) : cachedFileStamp(file);
      if (this._shareInputs) this._shareInputs = Boolean(fileChanges.reusable(observed));
      return observed;
    };
    this.manifest = load(this.run, { observe, sourceChecks, root });
  }

  _postconditionEvidence(
    caseObj: CaseLike,
    outcome: JsonRecord,
    references: JsonRecord[],
    outcomes: JsonRecord[],
    seen: Set<string>,
  ): boolean {
    const declared = caseObj.extensions?.postconditions;
    const targets = outcome.postcondition_results;
    const source = outcome.postcondition_source;
    if (!Array.isArray(declared) || !declared.length || !outcomes.length || !asRecord(source) || !Array.isArray(targets)) return false;
    if (targets.some((t) => !asRecord(t)) || stableJson(targets.map((t) => t.case_id)) !== stableJson(declared)) {
      return false;
    }
    const targetRecords = targets as JsonRecord[];
    runner.validatePostconditions(this.manifest.cases, [caseObj.id]);
    const attempts = references.map((ref, i) => ({ ref, outcome: outcomes[i] }));
    const expectedSource = runner.summarizeOutcomes(
      caseObj,
      attempts as unknown as Parameters<typeof runner.summarizeOutcomes>[1],
      outcomes[outcomes.length - 1] as unknown as Parameters<typeof runner.summarizeOutcomes>[2],
    );
    if (contentHash(source) !== contentHash(expectedSource)) return false;
    if (targetRecords.some((t) => !this.result(t as ResultLike, null, { seen }))) return false;
    return postconditionOrder(references, targetRecords, outcome, this._observe, this.root)
      && contentHash(outcome) === contentHash(runner.postconditionOutcomeSync(
        caseObj,
        source as unknown as Parameters<typeof runner.postconditionOutcomeSync>[1],
        targetRecords as unknown as Parameters<typeof runner.postconditionOutcomeSync>[2],
      ));
  }

  _verifyReceiptArtifacts(artifacts: unknown, folderPath: string, resolvedFolder: string): boolean {
    const list = Array.isArray(artifacts) ? artifacts : [];
    for (const artifact of list) {
      if (!asRecord(artifact)) return false;
      const artFile = join(folderPath, String(artifact.path));
      const bytes = readBytes(artFile, this._observe, { within: resolvedFolder });
      if (sha256(bytes) !== artifact.sha256) return false;
    }
    return true;
  }

  _verifyPostconditionKind(
    receipt: JsonRecord,
    frozen: CaseLike,
    attempts: JsonRecord[],
    position: number,
    outcomes: JsonRecord[],
    seen: Set<string>,
  ): boolean {
    const outcome = asRecord(receipt.outcome) ? receipt.outcome : {};
    if (receipt.kind === 'postcondition') {
      return this._postconditionEvidence(frozen, outcome, attempts.slice(0, position), outcomes, seen);
    }
    return !Object.hasOwn(outcome, 'postcondition_source')
      && !Object.hasOwn(outcome, 'postcondition_results');
  }

  _attemptOutcomes(result: ResultLike, attempts: JsonRecord[], seen: Set<string>): JsonRecord[] {
    const caseId = String(result.case_id ?? '');
    const frozen = this.manifest.cases[caseId];
    if (!frozen) return [];
    const folderPath = join(this.root, '.local/runs', String(this.run.id ?? ''));
    const resolvedFolder = resolve(folderPath);
    const expectedScopeHash = this.manifest.scope_hashes[caseId];
    const outcomes: JsonRecord[] = [];
    for (let position = 0; position < attempts.length; position += 1) {
      const ref = attempts[position];
      if (!ref) return [];
      const file = resolveDataRef(ref.path, this.root);
      const receipt = JSON.parse(readBytes(file, this._observe, { within: join(resolvedFolder, 'attempts') }).toString('utf8'));
      const validReceipt = matchesReceiptMetadata(receipt, ref, this.run, result, expectedScopeHash)
        && matchesReceiptOutcomeFields(ref, receipt)
        && this._verifyPostconditionKind(receipt, frozen, attempts, position, outcomes, seen)
        && this._verifyReceiptArtifacts(receipt.artifacts, folderPath, resolvedFolder);
      if (!validReceipt) return [];
      outcomes.push(receipt.outcome as JsonRecord);
    }
    return outcomes;
  }

  result(
    result: ResultLike,
    caseObj: CaseLike | null = null,
    { seen = new Set<string>(), fresh = false }: { seen?: Set<string>; fresh?: boolean } = {},
  ): boolean {
    const run = this.run;
    const manifest = this.manifest;
    try {
      if (result.run_id !== run.id || !result.input_hash || result.input_hash !== run.input_hash) return false;
      if (!fresh && !this._shareInputs) load(run, { observe: this._observeInputs, root: this.root });
      const caseId = String(result.case_id ?? '');
      const frozen = manifest.cases[caseId];
      if (!frozen || seen.has(caseId)) return false;
      const expectedCaseHash = contentHash(caseObj || frozen);
      if (result.case_content_hash !== expectedCaseHash || contentHash(frozen) !== result.case_content_hash) return false;
      const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
      const attempts = extractValidDetailAttempts(detail, manifest.scope_hashes[caseId]);
      if (!attempts || !asRecord(detail)) return false;
      const outcomes = this._attemptOutcomes(result, attempts, new Set([...seen, caseId]));
      return outcomes.length > 0 && matchesDetailOutcome(result.status, detail, outcomes);
    } catch {
      return false;
    }
  }
}

function evidenceKey(root: string, run: RunLike, result: ResultLike, caseObj: CaseLike | null): string {
  const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
  const scope = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((f) => run[f]);
  const row: JsonRecord = Object.fromEntries(['id', 'run_id', 'case_id', 'status', 'case_content_hash', 'input_hash'].map((f) => [f, result[f]]));
  row.detail = detail;
  return contentHash([String(root), scope, row, caseObj ? contentHash(caseObj) : null]);
}

function matchesEvidenceCache(cached: [FileStamp[], boolean] | undefined, observe: ObserveFn | null): boolean | null {
  if (!cached) return null;
  const [signature, valid] = cached;
  for (const expected of signature) {
    const path = String(expected[0] ?? '');
    const custom = observe ? observe(path) : null;
    const current: FileStamp = Array.isArray(custom) ? (custom as unknown as FileStamp) : cachedFileStamp(path);
    if (stableJson(current) !== stableJson(expected)) return null;
  }
  return valid;
}

function canCacheSignature(valid: boolean, signature: FileStamp[], observedStamps: Map<string, FileStamp>): boolean {
  return valid
    && signature.length <= 128
    && signature.every((s) => s.length === 2 || Boolean(fileChanges.reusable(s)))
    && [...observedStamps.entries()].every(([f, s]) => stableJson(fileChanges.fileStamp(f)) === stableJson(s));
}

export function resultEvidence(
  run: RunLike,
  result: ResultLike,
  caseObj: CaseLike | null = null,
  { observe = null, sourceChecks = null, root = workspace() }: {
    observe?: ObserveFn | null;
    sourceChecks?: SourceCheckCache | null;
    root?: string;
  } = {},
): boolean {
  try {
    if (result.run_id !== run.id || !result.input_hash || result.input_hash !== run.input_hash) return false;
    const key = evidenceKey(root, run, result, caseObj);
    const hit = matchesEvidenceCache(evidenceCache.get(key), observe);
    if (hit !== null) return hit;

    const observedStamps = new Map<string, FileStamp>();
    const record: ObserveFn = (file) => {
      const f = String(file);
      if (!observedStamps.has(f)) {
        const custom = observe ? observe(f) : null;
        observedStamps.set(f, Array.isArray(custom) ? (custom as unknown as FileStamp) : cachedFileStamp(f));
      }
      return observedStamps.get(f);
    };
    record(join(root, 'data-root.json'));
    const valid = new ReplayEvidence(run, { observeInputs: record, observeReceipt: record, sourceChecks, root })
      .result(result, caseObj, { fresh: true });
    const signature = [...observedStamps.values()];
    if (canCacheSignature(valid, signature, observedStamps)) {
      if (evidenceCache.size >= EVIDENCE_CACHE_LIMIT && !evidenceCache.has(key)) {
        const oldest = evidenceCache.keys().next().value;
        if (oldest !== undefined) evidenceCache.delete(oldest);
      }
      evidenceCache.set(key, [signature, true]);
    }
    return valid;
  } catch {
    return false;
  }
}

export function resultScopeCurrent(
  projectId: string,
  caseObj: CaseLike,
  result: ResultLike,
  { current = null, run = null, root = workspace() }: {
    current?: ManifestLike | null;
    run?: RunLike | null;
    root?: string;
  } = {},
): boolean {
  try {
    const runRow = (run || one('SELECT * FROM runs WHERE id = ?', [result.run_id] as unknown as Parameters<typeof one>[1], root)) as RunLike | null;
    if (!runRow || result.case_content_hash !== contentHash(caseObj)) return false;
    const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
    const cur = current || capture(projectId, [caseObj.id], runRow.engine, { persist: false, root });
    const expected = cur.scope_hashes[caseObj.id];
    return Boolean(expected && asRecord(detail) && expected === detail.case_scope_hash);
  } catch {
    return false;
  }
}

export function resultCurrent(
  projectId: string,
  caseObj: CaseLike,
  result: ResultLike,
  { current = null, root = workspace() }: { current?: ManifestLike | null; root?: string } = {},
): boolean {
  const run = one('SELECT * FROM runs WHERE id = ?', [result.run_id] as unknown as Parameters<typeof one>[1], root) as RunLike | null;
  return Boolean(run && resultEvidence(run, result, caseObj, { root }) && resultScopeCurrent(projectId, caseObj, result, { current, run, root }));
}

export const content_hash = contentHash;
