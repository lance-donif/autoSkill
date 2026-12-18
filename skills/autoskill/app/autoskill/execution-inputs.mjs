// Immutable local execution inputs and content-bound receipts for replay evidence.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chrome } from './browser-config.mjs';
import * as store from './core/store.mjs';
import { resolve as resolveDataRef } from './data-refs.mjs';
import { databasePath, one, rows as queryRows } from './database.mjs';
import * as domain from './domain.mjs';
import { accountOf, environmentOf, withEnvironment } from './environments.mjs';
import * as fileChanges from './file-changes.mjs';
import { isFile, isInside, isRecord, stableJson } from './files.mjs';
import { withNamedLock, withProjectLock } from './locking.mjs';
import { localPath, SKILL, workspace } from './paths.mjs';
import * as platformAccounts from './platform-accounts.mjs';
import * as projects from './projects.mjs';
import { buildRegressionExecutionOrder } from './regression/scheduler.mjs';
import * as ir from './replay/ir.mjs';
import * as runner from './runner.mjs';
import * as secrets from './secrets.mjs';
import * as sessions from './sessions.mjs';

function readPackageJson() {
  const candidates = [
    join(SKILL, '..', 'package.json'),
    join(SKILL, '..', '..', 'package.json'),
    join(SKILL, 'app', 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(readFileSync(candidate, 'utf8'));
    } catch {
      // Try next package manifest location.
    }
  }
  return { version: '0.0.0' };
}

const packageJson = readPackageJson();
const onTargetStartScope = new AsyncLocalStorage();
const stampCacheScope = new AsyncLocalStorage();

const SOURCE_OBJECT_LIMIT = 4096;
const EVIDENCE_CACHE_LIMIT = 1024;
const sourceObjectCache = new Map();
const evidenceCache = new Map();

export function withTargetStart(handler, callback) {
  return onTargetStartScope.run(handler ?? null, callback);
}

export function markTargetStarted() {
  const handler = onTargetStartScope.getStore();
  if (typeof handler === 'function') handler();
}

export function stampScope(stamps, callback) {
  const fn = typeof stamps === 'function' ? stamps : callback;
  const initialStamps = typeof stamps === 'function' ? null : stamps;
  const existing = stampCacheScope.getStore();
  if (existing) return fn(existing);
  const table = initialStamps ?? new Map();
  return stampCacheScope.run(table, () => fn(table));
}

export function cachedFileStamp(file) {
  fileChanges.observe(file);
  const table = stampCacheScope.getStore();
  if (!table) return fileChanges.fileStamp(file);
  const name = String(file);
  if (table instanceof Map) {
    if (!table.has(name)) table.set(name, fileChanges.fileStamp(file));
    return table.get(name);
  }
  if (!Object.hasOwn(table, name)) table[name] = fileChanges.fileStamp(file);
  return table[name];
}

export class MissingVariablesError extends Error {
  constructor(missingVariables, byCase = {}) {
    const list = [...missingVariables];
    super(`缺少必需变量：${list.join('、')}；请在环境变量或运行参数中补齐后再执行`);
    this.code = 'missing_variables';
    this.missing_variables = list;
    this.by_case = structuredClone(byCase || {});
    this.details = { missing_variables: this.missing_variables, by_case: this.by_case };
  }
}

export function canonical(value) {
  return Buffer.from(stableJson(value), 'utf8');
}

export function contentHash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function folder(root = workspace()) {
  return join(localPath(root), 'execution-inputs');
}

export function writeJson(file, value) {
  const f = String(file);
  mkdirSync(dirname(f), { recursive: true });
  const baseName = dirname(f) ? f.split(/[\\/]/).pop() : 'file';
  const tmp = join(dirname(f), `.${baseName}.${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    writeFileSync(tmp, canonical(value));
    renameSync(tmp, f);
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function linkOrWriteTemp(immutableSource, tmp, data) {
  if (!immutableSource) {
    writeFileSync(tmp, data);
    return;
  }
  try {
    linkSync(immutableSource, tmp);
  } catch (error) {
    if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK', 'ENOSYS'].includes(error.code)) throw error;
    writeFileSync(tmp, data);
  }
}

function writeObject(data, root = workspace(), immutableSource = null) {
  const digest = createHash('sha256').update(data).digest('hex');
  const file = join(folder(root), 'objects', digest);
  if (!isFile(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.${digest}.${randomUUID().replaceAll('-', '')}.tmp`);
    try {
      linkOrWriteTemp(immutableSource, tmp, data);
      renameSync(tmp, file);
    } finally {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  } else {
    const existing = createHash('sha256').update(readFileSync(file)).digest('hex');
    if (existing !== digest) throw new Error('冻结输入文件已损坏，请重新生成执行输入');
  }
  return { sha256: digest, size: data.length };
}

function binaryHashCacheFile(root = workspace()) {
  return join(localPath(root), 'binary-hashes.json');
}

function readBinaryHashCache(root = workspace()) {
  try {
    const data = JSON.parse(readFileSync(binaryHashCacheFile(root), 'utf8'));
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

function writeBinaryHashCache(cache, root = workspace()) {
  try {
    const file = binaryHashCacheFile(root);
    mkdirSync(dirname(file), { recursive: true });
    writeJson(file, cache);
  } catch {
    // Best-effort cache write.
  }
}

const memBinaryHashes = new Map();

function binaryHash(file, size, mtime, ctime, root = workspace()) {
  const memKey = `${file}|${size}|${mtime}|${ctime}`;
  if (memBinaryHashes.has(memKey)) return memBinaryHashes.get(memKey);
  const cache = readBinaryHashCache(root);
  const entry = cache[file];
  if (
    isRecord(entry)
    && entry.size === size
    && entry.mtime === mtime
    && entry.ctime === ctime
    && typeof entry.sha256 === 'string'
  ) {
    memBinaryHashes.set(memKey, entry.sha256);
    return entry.sha256;
  }
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  cache[file] = { size, mtime, ctime, sha256: digest };
  writeBinaryHashCache(cache, root);
  memBinaryHashes.set(memKey, digest);
  return digest;
}

function binaryInfo(file, root = workspace()) {
  if (!file) return null;
  const source = resolve(String(file));
  const st = statSync(source, { bigint: true });
  return {
    path: source,
    sha256: binaryHash(source, Number(st.size), st.mtimeNs.toString(), st.ctimeNs.toString(), root),
  };
}

const engineFileHashCache = new Map();

export function engineIdentity(engine, browser, root = workspace()) {
  const appDir = join(SKILL, 'app/autoskill');
  const implementations = [
    'runner.mjs', 'load-testing.mjs', 'secrets.mjs', 'execution-inputs.mjs',
    'replay/api.mjs', 'replay/ir.mjs', 'core/store.mjs',
  ];
  const libraries = ['undici', 'ajv'];
  let runtime = {};
  if (browser) {
    if (engine !== 'playwright') throw new Error('旧执行器已下线，请用 Playwright 重新运行');
    implementations.push('replay/ui.mjs', 'replay/drag.mjs', 'replay/ai-turn.mjs', 'replay/tabs.mjs', 'replay/playwright-driver.mjs', 'in-page-asserter.mjs');
    libraries.push('playwright-core');
    runtime = {
      browser: binaryInfo(chrome({ root }), root),
      fallback_browser: binaryInfo(chrome({ bundled: true, root }), root),
    };
  }
  const versions = {};
  for (const name of libraries) versions[name] = packageJson.dependencies?.[name] ?? null;
  const implementation = {};
  for (const name of implementations) {
    const file = join(appDir, name);
    if (!engineFileHashCache.has(file)) {
      engineFileHashCache.set(file, isFile(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);
    }
    implementation[name] = engineFileHashCache.get(file);
  }
  return {
    adapter: browser ? engine : 'http',
    autoskill: packageJson.version,
    node: process.versions.node,
    packages: versions,
    implementation,
    runtime,
  };
}

export function validatePostconditions(casesMap, selected = null) {
  return runner.validatePostconditions(casesMap, selected);
}

export const buildPlan = runner.buildPlan;

function closure(chosen, casesMap) {
  return buildPlan(chosen, casesMap).map(([caseId]) => caseId);
}

function validateCandidates(items) {
  const schemaPath = join(SKILL, 'references/case.schema.json');
  const seen = new Set();
  for (const c of items) {
    const errors = store.validateWithSchema(schemaPath, c);
    if (errors.length) {
      throw new Error('候选用例 Schema 不符：' + errors.map((e) => e.json_path).join(', '));
    }
    if (seen.has(c.id)) throw new Error('候选用例编号重复');
    seen.add(c.id);
    if (c.kind === 'ui') ir.validate(c.extensions?.automation);
    else store.validateSavedApiContract(c);
  }
}

const WORKFLOW_PROJECTION_FIELDS = Object.freeze({
  'definition.json': ['goal', 'validation'],
  'materialization.json': ['bindings'],
});

function pickProjectedFields(data, fields) {
  const doc = JSON.parse(data.toString('utf8'));
  const picked = {};
  for (const key of fields) {
    if (Object.hasOwn(doc, key)) picked[key] = doc[key];
  }
  return { sha256: contentHash(picked) };
}

function sourceScope(name, ref, data) {
  const parts = name.split('/');
  if (parts[0] === 'knowledge') return null;
  if (parts.length >= 3 && parts[0] === 'workflows') {
    const leaf = parts[2];
    if (leaf === 'knowledge.json' || leaf === 'diagnosis.json') return null;
    const fields = WORKFLOW_PROJECTION_FIELDS[leaf];
    if (fields) return pickProjectedFields(data, fields);
  }
  return { sha256: ref.sha256, size: ref.size };
}

function recordProjectFile(full, projectFolder, relDir, persist, files, scope, root) {
  const data = readFileSync(full);
  const relPosix = full.slice(projectFolder.length + 1).replaceAll('\\', '/');
  files[relPosix] = persist
    ? writeObject(data, root)
    : { sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
  if (relDir !== 'knowledge') scope[relPosix] = files[relPosix];
}

function walkProjectDir(cur, projectFolder, relDir, persist, files, scope, root) {
  for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(cur, entry.name);
    if (entry.isDirectory()) walkProjectDir(full, projectFolder, relDir, persist, files, scope, root);
    else if (entry.isFile()) recordProjectFile(full, projectFolder, relDir, persist, files, scope, root);
  }
}

function collectProjectDirectoryFiles(projectFolder, relDir, persist, files, scope, root) {
  const dir = join(projectFolder, relDir);
  if (existsSync(dir)) walkProjectDir(dir, projectFolder, relDir, persist, files, scope, root);
}

function collectDomainFileEntry(projectId, projectFolder, name, ref, head, persist, root) {
  const projected = name.startsWith('workflows/') && Object.hasOwn(WORKFLOW_PROJECTION_FIELDS, name.split('/').pop());
  const data = persist || projected ? domain.readFile(projectId, name, head) : null;
  if (persist) {
    const source = join(projectFolder, 'domain', 'objects', ref.sha256);
    const frozen = writeObject(data, root, source);
    if (frozen.sha256 !== ref.sha256) throw new Error('来源内容与指定版本不一致');
  }
  return sourceScope(name, ref, data);
}

function collectSources(projectId, persist, root = workspace()) {
  const generation = domain.manifest(projectId);
  const head = generation.head ?? null;
  const files = {};
  const scope = {};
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

function authCases(auth, casesMap, apiOnly) {
  const keys = apiOnly ? ['api_case', 'api_check_case'] : ['ui_case', 'api_case', 'api_check_case'];
  return keys.map((k) => auth[k]).filter((cid) => cid && Object.hasOwn(casesMap, cid));
}

function jsonMapping(value, label) {
  if (!isRecord(value)) throw new Error(`${label}必须是 JSON 对象`);
  try {
    return JSON.parse(canonical(value).toString('utf8'));
  } catch (error) {
    throw new Error(`${label}必须包含有效的 JSON 值`, { cause: error });
  }
}

function cleanInputs(value) {
  const values = value !== null && value !== undefined ? jsonMapping(value, '运行输入') : {};
  if (Object.hasOwn(values, 'RAND')) throw new Error('RAND 是每次运行自动生成的变量，运行输入不能覆盖它');
  return values;
}

function defaultApiOnly(selected, casesMap) {
  return Boolean(selected.length) && selected.every((key) => {
    const c = casesMap[key];
    const exec = c.extensions?.execution;
    return c.kind === 'api' && isRecord(exec) && exec.api_only === true;
  });
}

function captureIdsFromString(str) {
  const out = new Set();
  if (/^capture-[A-Za-z0-9_-]+$/.test(str)) {
    out.add(str);
    return out;
  }
  const parts = str.replaceAll('\\', '/').split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'conversations' && (i === 0 || parts[i - 1] === 'domain')) {
      for (const id of captureIds(parts[i + 1])) out.add(id);
      break;
    }
  }
  return out;
}

function captureIds(value) {
  if (typeof value === 'string') return captureIdsFromString(value);
  const out = new Set();
  const list = isRecord(value) ? Object.values(value) : (Array.isArray(value) ? value : []);
  for (const item of list) {
    for (const id of captureIds(item)) out.add(id);
  }
  return out;
}

function collectReferencedCaptures(casesMap) {
  const referenced = new Set();
  for (const c of Object.values(casesMap)) {
    const ext = c.extensions ?? {};
    const docSource = isRecord(ext.test_case_document) ? ext.test_case_document.source : null;
    for (const candidate of [c.source_capture, c.source, c.source_ref, ext.source_capture, docSource]) {
      for (const id of captureIds(candidate)) referenced.add(id);
    }
  }
  return referenced;
}

function caseSources(casesMap, scope) {
  const referenced = collectReferencedCaptures(casesMap);
  const out = {};
  for (const [name, ref] of Object.entries(scope)) {
    const isCapture = name.startsWith('domain/recordings/') || name.startsWith('domain/conversations/');
    if (!isCapture || referenced.has(name.split('/')[2])) out[name] = ref;
  }
  return out;
}

function appendUniqueVars(found, value) {
  for (const name of ir.unresolved_variables(value)) {
    if (!found.includes(name)) found.push(name);
  }
}

function collectApiVariableRefs(c, found) {
  for (const field of ['path', 'headers', 'params', 'json', 'form']) {
    if (Object.hasOwn(c, field)) appendUniqueVars(found, c[field]);
  }
  const assertions = c.assertions ?? {};
  for (const field of ['json_equals', 'header_contains', 'body_contains']) {
    if (assertions[field]) appendUniqueVars(found, assertions[field]);
  }
}

function caseVariableReferences(c, envEntry = null) {
  const found = [];
  if (c.kind === 'api') {
    collectApiVariableRefs(c, found);
    return found;
  }
  const ext = c.extensions ?? {};
  appendUniqueVars(found, ext.automation);
  const entry = isRecord(ext.entry) ? ext.entry : ((ext.auth_override?.mode === 'none') ? null : envEntry);
  if (entry) appendUniqueVars(found, entry);
  return found;
}

function dependencyExtracts(caseId, casesMap) {
  const produced = new Set();
  const stack = [...projects.dependsOn(casesMap[caseId])];
  const seen = new Set();
  while (stack.length) {
    const depId = stack.pop();
    if (seen.has(depId) || !Object.hasOwn(casesMap, depId)) continue;
    seen.add(depId);
    const dep = casesMap[depId];
    const extract = dep.extensions?.extract;
    if (isRecord(extract)) {
      for (const key of Object.keys(extract)) produced.add(key);
    }
    stack.push(...projects.dependsOn(dep));
  }
  return produced;
}

function populateAccountAliases(target, account) {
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

function availableVariables(config, inputs, account) {
  const envVars = config._environment?.variables ?? {};
  const accVars = account?.variables ?? {};
  const merged = { ...envVars, ...accVars };
  populateAccountAliases(merged, account);
  if (inputs) {
    Object.assign(merged, inputs);
    populateAccountAliases(merged, null);
  }
  return merged;
}

export function findMissingVariables(casesMap, selected, config, inputs = null, {
  auth = null, account = null, savedSession = null,
} = {}) {
  const plan = buildPlan(selected, casesMap);
  const available = availableVariables(config, inputs, account);
  const envEntry = config._environment?.entry ?? null;
  const hasLoginState = (auth?.ui_case && Object.hasOwn(casesMap, auth.ui_case)) || Boolean(savedSession?.ui);
  const stateVars = new Set(hasLoginState ? Object.keys(auth?.state_variables ?? {}) : []);
  const missing = [];
  const byCase = {};
  for (const [caseId] of plan) {
    const c = casesMap[caseId];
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

function computeScope(casesMap, caseId, config, auth, sources, engines, credentials, {
  apiOnly = false, inputs = null, account = null,
} = {}) {
  let selected = closure([caseId], casesMap);
  const extras = authCases(auth, casesMap, apiOnly);
  selected = closure([...new Set([...selected, ...extras])], casesMap);
  const subset = Object.fromEntries(selected.map((key) => [key, casesMap[key]]));
  const names = secrets.references([subset, config, auth, inputs]);
  const engine = engines[Object.values(subset).some((c) => c.kind === 'ui') ? 'ui' : 'api'];
  const creds = {};
  for (const key of [...names].sort()) creds[key] = credentials[key] ?? null;
  const scope = { cases: subset, config, auth, sources: caseSources(subset, sources.scope), engine, credentials: creds };
  if (apiOnly || (inputs && Object.keys(inputs).length) || account) {
    const execution = { api_only: apiOnly, inputs: inputs ?? {} };
    if (account) execution.account = account;
    scope.execution = execution;
  }
  return contentHash(scope);
}

function loadScopedSession(projectId, platformId, environmentId, accountId, root = workspace()) {
  if (platformId || environmentId || accountId) {
    return sessions.load(projectId, { platformId, environmentId, accountId }, root);
  }
  return sessions.load(projectId, {}, root);
}

function extractOverrideAccountId(c) {
  const override = c.extensions?.auth_override;
  if (!isRecord(override) || override.mode !== 'account') return '';
  return String(override.account_id ?? '').trim();
}

function freezeOverrideAccounts(projectId, casesMap, environment, { persist, apiOnly, root = workspace() }) {
  const summaries = {};
  const creds = {};
  const saved = {};
  const envId = String(environment?.id ?? '');
  const envPlatform = String(environment?.platform_id ?? '');
  for (const c of Object.values(casesMap)) {
    const oid = extractOverrideAccountId(c);
    if (!oid || Object.hasOwn(summaries, oid)) continue;
    const account = platformAccounts.getAccount(oid, { includePassword: true, root });
    if (!account) continue;
    summaries[oid] = platformAccounts.summaryForResult(account, { mode: 'account' });
    creds[oid] = {
      username: account.username ?? '',
      password: account.password ?? '',
      variables: structuredClone(account.variables ?? {}),
    };
    if (persist && !apiOnly) {
      const pid = String(account.platform_id || envPlatform);
      saved[oid] = sessions.load(projectId, { platformId: pid, environmentId: envId, accountId: oid }, root);
    }
  }
  return [summaries, creds, saved];
}

function seedVariables(environment, account, values) {
  const seed = {};
  for (const source of [environment?.variables ?? {}, account?.variables ?? {}]) {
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

export function latestProjectHistory(projectId, root = workspace()) {
  if (!isFile(databasePath(root))) return [];
  try {
    return queryRows(
      `SELECT r.case_id, r.status, r.category, r.reason
       FROM results r
       INNER JOIN (
         SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? GROUP BY case_id
       ) latest ON latest.max_id = r.id
       WHERE r.project_id = ?`,
      [projectId, projectId],
      root,
    );
  } catch {
    return [];
  }
}

function applyRegressionOrdering({
  projectId, active, selected, auth, resolvedApiOnly, regression, trigger, root,
}) {
  const regSpec = isRecord(regression) ? regression : {};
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
  });
  const nextSelected = ordered.ordered_selected_ids.length ? ordered.ordered_selected_ids : selected;
  const meta = {
    trigger: trigger || 'regression',
    model_free_only: true,
    ordered_selected_ids: nextSelected,
    ordered_all_ids: ordered.ordered_all_ids,
    by_case_id: ordered.by_case_id,
    summary: ordered.schedule.summary,
  };
  return [nextSelected, meta];
}

function assertApiOnlyCompatibility(casesMap, selected, active) {
  const uiCases = Object.entries(casesMap).filter(([, c]) => c.kind === 'ui').map(([k]) => k);
  if (uiCases.length) {
    throw new Error(`独立接口运行包含页面用例或页面依赖：${uiCases.join('、')}；请先补齐对应的 HTTP 登录或前置请求`);
  }
  const unresolved = closure(selected, active).filter((k) => {
    const exec = active[k].extensions?.execution;
    return isRecord(exec) && exec.unresolved_recorded_credentials;
  });
  if (unresolved.length) {
    throw new Error(`独立接口运行仍依赖录制捕获的临时凭据：${unresolved.join('、')}；请补齐 API 登录或明确输入来源后重新生成候选`);
  }
}

function resolveInitialSelection(active, chosen, apiOnly) {
  const selected = chosen?.length
    ? [...new Set(chosen)]
    : Object.entries(active)
      .filter(([, c]) => ir.is_replayable(c) && (!apiOnly || c.kind === 'api'))
      .map(([k]) => k);
  const missing = selected.filter((k) => !Object.hasOwn(active, k) || active[k].lifecycle !== 'active');
  if (missing.length) throw new Error(`这些用例不存在或已归档：${missing.join('、')}`);
  const notReady = selected.filter((k) => !ir.is_replayable(active[k]));
  if (notReady.length) throw new Error(`这些用例还没有可回放的步骤：${notReady.join('、')}`);
  if (!selected.length) throw new Error('项目里还没有可回放的用例；先录制一条');
  return selected;
}

function resolveCaptureAuth(projectId, candidateAuth, uiOnly, resolvedApiOnly, root) {
  let auth = candidateAuth == null ? projects.auth(projectId, root) : jsonMapping(candidateAuth, '候选登录配置');
  if (uiOnly) auth = Object.fromEntries(Object.entries(auth).filter(([k]) => k !== 'api_case'));
  if (resolvedApiOnly) {
    auth = Object.fromEntries(Object.entries(auth).filter(([k]) => k !== 'ui_case' && k !== 'state_variables'));
  }
  return auth;
}

function selectCaptureCases(projectId, chosen, candidateCases, candidateAuth, apiOnly, uiOnly, mixed, {
  regression = null, trigger = 'manual', root = workspace(),
} = {}) {
  const active = Object.fromEntries(projects.cases(projectId, { root }).map((c) => [c.id, c]));
  if (candidateCases != null) {
    validateCandidates(candidateCases);
    for (const c of candidateCases) active[c.id] = structuredClone(c);
  }
  let selected = resolveInitialSelection(active, chosen, apiOnly);
  const resolvedApiOnly = apiOnly || (!mixed && defaultApiOnly(selected, active));
  const auth = resolveCaptureAuth(projectId, candidateAuth, uiOnly, resolvedApiOnly, root);

  let regressionSchedule = null;
  if ((candidateCases == null || trigger !== 'candidate') && (Boolean(regression) || trigger === 'regression' || !chosen?.length)) {
    [selected, regressionSchedule] = applyRegressionOrdering({
      projectId, active, selected, auth, resolvedApiOnly, regression, trigger, root,
    });
  }

  const included = closure([...new Set([...selected, ...authCases(auth, active, resolvedApiOnly)])], active);
  const casesMap = Object.fromEntries(included.map((k) => [k, active[k]]));
  if (uiOnly && Object.values(casesMap).some((c) => c.kind !== 'ui')) throw new Error('纯 UI 路径包含接口依赖');
  if (resolvedApiOnly) assertApiOnlyCompatibility(casesMap, selected, active);
  return [selected, casesMap, auth, resolvedApiOnly, regressionSchedule];
}

function attachContextFields(manifest, environment, accountFull, accountSummary, platformId,
  overrideSummaries, overrideCreds, overrideSessions, root = workspace()) {
  if (environment) manifest.environment = environment;
  if (accountSummary && accountFull) {
    manifest.account = accountSummary;
    manifest._account_credentials = {
      [String(accountFull.id || '')]: {
        username: accountFull.username ?? '',
        password: accountFull.password ?? '',
        variables: structuredClone(accountFull.variables ?? {}),
      },
    };
  }
  if (platformId) {
    const platform = platformAccounts.getPlatform(platformId, root);
    if (platform) manifest.platform = platform;
  }
  if (Object.keys(overrideSummaries).length) {
    manifest.override_accounts = overrideSummaries;
    manifest._account_credentials = { ...(manifest._account_credentials ?? {}), ...overrideCreds };
  }
  if (Object.keys(overrideSessions).length) {
    manifest.override_sessions = overrideSessions;
  }
  return manifest;
}

function enforceStrictVariables({
  environment, accountFull, selected, auth, casesMap, config, values, savedSession,
}) {
  const needsInheritedLogin = selected.some(
    (id) => id !== auth.ui_case && id !== auth.api_case && (casesMap[id].extensions?.auth_override?.mode ?? 'inherit') === 'inherit',
  );
  if (environment?.login_required && !accountFull && needsInheritedLogin) {
    throw new Error('当前环境需要登录，但未配置可用账号');
  }
  const check = findMissingVariables(casesMap, selected, config, values, {
    auth, account: accountFull, savedSession,
  });
  if (check.missing.length) throw new MissingVariablesError(check.missing, check.by_case);
}

function hasCrossKindDependency(casesMap, auth) {
  return Object.values(casesMap).some((c) => (
    projects.dependsOn(c).some((id) => casesMap[id]?.kind !== c.kind && id !== auth.ui_case && id !== auth.api_case)
  ));
}

function resolveEnvironmentAndAccount(projectId, environmentId, accountId, useActiveContext, persist, resolvedApiOnly, root) {
  const cfg = projects.config(projectId, root);
  const environment = environmentOf(cfg, environmentId, { useActive: useActiveContext });
  const config = withEnvironment(cfg, environment);
  config.ignore_https_errors = ir.ignore_https_errors(config);
  if (!config.base_url) {
    throw new Error('项目还没有被测地址；开发完成后用 autoskill project update <项目> --url <地址> 补充，再执行');
  }
  const accountFull = accountOf(cfg, environment, accountId, {
    useActive: useActiveContext, includePassword: true, root,
  });
  const accountSummary = accountFull ? platformAccounts.summaryForResult(accountFull, { mode: 'account' }) : null;
  const envId = String(environment?.id ?? '');
  const platformId = String(accountFull?.platform_id || environment?.platform_id || '');
  const resolvedAccountId = String(accountFull?.id ?? '');
  const savedSession = persist && !resolvedApiOnly
    ? loadScopedSession(projectId, platformId, envId, resolvedAccountId, root)
    : {};
  return { environment, config, accountFull, accountSummary, platformId, savedSession };
}

function buildCaseScopeHashes(casesMap, config, auth, sources, identities, credentials, resolvedApiOnly, values, accountSummary) {
  const scopes = {};
  for (const key of Object.keys(casesMap)) {
    scopes[key] = computeScope(casesMap, key, config, auth, sources, identities, credentials, {
      apiOnly: resolvedApiOnly, inputs: values, account: accountSummary,
    });
  }
  return scopes;
}

function normalizePositiveCount(val) {
  return Number.isInteger(val) && val >= 1 ? val : 1;
}

function buildCapturedManifest({
  projectId, selected, casesMap, auth, resolvedApiOnly, uiOnly, mixed, values,
  ctx, persist, engine, repetitionIndex, repetitionTotal, designVersion, regressionSchedule, root,
}) {
  const hasUi = Object.values(casesMap).some((c) => c.kind === 'ui');
  const identity = engineIdentity(resolvedApiOnly ? 'http' : engine, hasUi, root);
  const identities = { ui: identity, api: hasUi ? engineIdentity(engine, false, root) : identity };
  const sources = collectSources(projectId, persist, root);
  const names = secrets.references([casesMap, ctx.config, auth, values]);
  const credentials = Object.fromEntries([...names].sort().map((n) => [n, secrets.getSecret(n, root)]));
  const scopes = buildCaseScopeHashes(
    casesMap, ctx.config, auth, sources, identities, credentials, resolvedApiOnly, values, ctx.accountSummary,
  );
  const seed = seedVariables(ctx.environment, ctx.accountFull, values);
  const [overrideSummaries, overrideCreds, overrideSessions] = freezeOverrideAccounts(
    projectId, casesMap, ctx.environment, { persist, apiOnly: resolvedApiOnly, root },
  );
  const manifest = {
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
    variables: { ...seed, ...(persist ? { RAND: randomUUID().replaceAll('-', '').slice(0, 6) } : {}) },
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

export function capture(projectId, chosen, engine, {
  candidateCases = null, candidateAuth = null, apiOnly = false, uiOnly = false, mixed = false, inputs = null,
  environmentId = null, accountId = null, strictVariables = false, useActiveContext = true, persist = true,
  trigger = 'manual', regression = null, repetitionIndex = 1, repetitionTotal = 1, designVersion = null,
  root = workspace(),
} = {}) {
  if (typeof apiOnly !== 'boolean') throw new Error('api_only 必须是布尔值');
  const values = cleanInputs(inputs);
  const runCapture = () => {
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
  return persist ? withProjectLock(projectId, runCapture, root) : runCapture();
}

export function freeze(projectId, chosen, engine, {
  candidateCases = null, candidateAuth = null, apiOnly = false, uiOnly = false, mixed = false, inputs = null,
  environmentId = null, accountId = null, strictVariables = false, useActiveContext = true, load: loadSpec = null,
  trigger = 'manual', regression = null, repetitionIndex = 1, repetitionTotal = 1, designVersion = null,
  root = workspace(),
} = {}) {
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
    const file = join(folder(root), `${digest}-${randomUUID().replaceAll('-', '')}.json`);
    writeJson(file, manifest);
    return [{ input_manifest: file, input_hash: digest }, manifest];
  }, root), root);
}

function readBytes(file, observe, { within = null } = {}) {
  if (observe) observe(file);
  const resolved = resolve(String(file));
  if (within !== null && !isInside(resolve(String(within)), resolved)) {
    throw new Error('执行证据不在本次运行目录内');
  }
  return readFileSync(resolved);
}

function lookupCachedSourceMatch(fileStr, key, cache) {
  const localHit = cache?.get(fileStr);
  if (localHit && localHit[0] === key) return localHit[1];
  const sharedHit = sourceObjectCache.get(fileStr);
  if (sharedHit && sharedHit[0] === key) {
    if (cache) cache.set(fileStr, sharedHit);
    return sharedHit[1];
  }
  return null;
}

function saveSourceObjectCache(fileStr, key, valid, cache) {
  const entry = [key, valid];
  if (cache) cache.set(fileStr, entry);
  if (sourceObjectCache.size >= SOURCE_OBJECT_LIMIT && !sourceObjectCache.has(fileStr)) {
    sourceObjectCache.delete(sourceObjectCache.keys().next().value);
  }
  sourceObjectCache.set(fileStr, entry);
}

function sourceMatches(file, reference, cache, { stamp = null } = {}) {
  const fileStr = String(file);
  const observed = Array.isArray(stamp) ? stamp : cachedFileStamp(fileStr);
  const canShare = fileChanges.reusable(observed);
  const key = canShare ? stableJson([observed, reference.sha256, reference.size]) : '';
  if (canShare) {
    const hit = lookupCachedSourceMatch(fileStr, key, cache);
    if (hit !== null) return hit;
  }
  const data = readFileSync(fileStr);
  const valid = data.length === reference.size && createHash('sha256').update(data).digest('hex') === reference.sha256;
  if (canShare) {
    if (stableJson(fileChanges.fileStamp(fileStr)) !== stableJson(observed)) return false;
    saveSourceObjectCache(fileStr, key, valid, cache);
  }
  return valid;
}

function readCachedManifest(saved, observe) {
  if (!saved) return null;
  const [cachedManifest, cachedStamps] = saved;
  for (const [f, expectedStamp] of cachedStamps.entries()) {
    if (stableJson(observe(f)) !== stableJson(expectedStamp)) return null;
  }
  return structuredClone(cachedManifest);
}

function verifyManifestEngine(manifest, engine, root) {
  const hasUi = Object.values(manifest.cases).some((c) => c.kind === 'ui');
  const current = engineIdentity(engine, hasUi, root);
  current.runtime = Object.fromEntries(
    Object.entries(manifest.engine.runtime ?? {}).map(([k, ref]) => [k, ref ? binaryInfo(ref.path, root) : null]),
  );
  if (stableJson(current) !== stableJson(manifest.engine)) {
    throw new Error('执行引擎已在排队期间变更，请用当前引擎重新创建运行');
  }
}

function verifyManifestIntegrity(manifest, run, observe, sourceChecks, root) {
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

export function load(run, { checkEngine = false, observe: observeHook = null, sourceChecks = null, root = workspace() } = {}) {
  const cacheKey = stableJson([
    'manifest', run.input_manifest, run.input_hash, run.project_id,
    typeof run.case_ids === 'string' ? run.case_ids : JSON.stringify(run.case_ids),
  ]);
  const stamps = new Map();
  const observe = (file) => {
    const f = String(file);
    const custom = observeHook ? observeHook(f) : null;
    const s = Array.isArray(custom) ? custom : cachedFileStamp(f);
    stamps.set(f, s);
    return s;
  };
  try {
    const cached = !checkEngine && sourceChecks ? readCachedManifest(sourceChecks.get(cacheKey), observe) : null;
    if (cached) return cached;
    const manifest = JSON.parse(readBytes(resolveDataRef(run.input_manifest, root), observe).toString('utf8'));
    verifyManifestIntegrity(manifest, run, observe, sourceChecks, root);
    if (checkEngine) verifyManifestEngine(manifest, run.engine, root);
    if (sourceChecks && !checkEngine && [...stamps.values()].every((s) => fileChanges.reusable(s))) {
      sourceChecks.set(cacheKey, [manifest, stamps]);
    }
    return structuredClone(manifest);
  } catch (error) {
    throw new Error('执行输入或来源证据缺失，不能将旧历史作为当前验证', { cause: error });
  }
}

function executionInterval(references, observe, root = workspace()) {
  const actual = references
    .filter((ref) => ref.kind === 'case' || ref.kind === 'relogin_retry')
    .map((ref) => JSON.parse(readBytes(resolveDataRef(ref.path, root), observe).toString('utf8')));
  if (!actual.length) return null;
  const intervals = actual.map((receipt) => [Date.parse(receipt.started_at), Date.parse(receipt.finished_at)]);
  if (intervals.some(([s, f]) => !Number.isFinite(s) || !Number.isFinite(f) || s > f)) {
    throw new Error('执行回执的结束时间早于开始时间');
  }
  return [Math.min(...intervals.map(([s]) => s)), Math.max(...intervals.map(([, f]) => f))];
}

function postconditionOrder(source, targets, outcome, observe, root) {
  const original = executionInterval(source, observe, root);
  const following = targets.map((target) => {
    const detail = typeof target.detail === 'string' ? JSON.parse(target.detail) : target.detail;
    return executionInterval(detail.attempts, observe, root);
  });
  if (outcome.business_status === 'Pass' && (original === null || following.some((iv) => iv === null))) {
    return false;
  }
  return original === null || following.every((iv) => iv === null || iv[0] >= original[1]);
}

function matchesReceiptMetadata(receipt, ref, run, result, expectedScopeHash) {
  return isRecord(receipt)
    && contentHash(receipt) === ref.sha256
    && receipt.run_id === run.id
    && receipt.id === ref.id
    && receipt.input_hash === run.input_hash
    && receipt.case_content_hash === result.case_content_hash
    && receipt.case_id === result.case_id
    && receipt.state === 'completed'
    && receipt.case_scope_hash === expectedScopeHash;
}

function matchesReceiptOutcomeFields(ref, receipt) {
  const outcome = receipt.outcome;
  return isRecord(outcome)
    && ref.status === outcome.status
    && ref.business_status === outcome.business_status
    && ref.kind === receipt.kind;
}

function matchesDetailOutcome(resultStatus, detail, outcomes) {
  const failed = outcomes.find((o) => o.business_status === 'Fail') ?? null;
  const last = outcomes[outcomes.length - 1];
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

function extractValidDetailAttempts(detail, expectedScopeHash) {
  if (!isRecord(detail) || detail.case_scope_hash !== expectedScopeHash) return null;
  const attempts = detail.attempts;
  if (!Array.isArray(attempts) || !attempts.length || attempts.some((r) => !isRecord(r))) return null;
  return attempts;
}

export class ReplayEvidence {
  constructor(run, { observeInputs = null, observeReceipt = null, sourceChecks = null, root = workspace() } = {}) {
    this.root = root;
    this.run = Object.fromEntries(['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((k) => [k, run[k]]));
    this._observeInputs = observeInputs;
    this._observe = observeReceipt;
    this._shareInputs = true;

    const observe = (file) => {
      const stamp = observeInputs ? observeInputs(file) : null;
      const observed = Array.isArray(stamp) ? stamp : cachedFileStamp(file);
      if (this._shareInputs) this._shareInputs = fileChanges.reusable(observed);
      return observed;
    };
    this.manifest = load(this.run, { observe, sourceChecks, root });
  }

  _postconditionEvidence(caseObj, outcome, references, outcomes, seen) {
    const declared = caseObj.extensions?.postconditions;
    const targets = outcome.postcondition_results;
    const source = outcome.postcondition_source;
    if (!declared?.length || !outcomes.length || !isRecord(source) || !Array.isArray(targets)) return false;
    if (targets.some((t) => !isRecord(t)) || stableJson(targets.map((t) => t.case_id)) !== stableJson(declared)) {
      return false;
    }
    runner.validatePostconditions(this.manifest.cases, [caseObj.id]);
    const attempts = references.map((ref, i) => ({ ref, outcome: outcomes[i] }));
    const expectedSource = runner.summarizeOutcomes(caseObj, attempts, outcomes[outcomes.length - 1]);
    if (contentHash(source) !== contentHash(expectedSource)) return false;
    if (targets.some((t) => !this.result(t, null, { seen }))) return false;
    return postconditionOrder(references, targets, outcome, this._observe, this.root)
      && contentHash(outcome) === contentHash(runner.postconditionOutcomeSync(caseObj, source, targets));
  }

  _verifyReceiptArtifacts(artifacts, folder, resolvedFolder) {
    for (const artifact of artifacts ?? []) {
      const artFile = join(folder, artifact.path);
      const bytes = readBytes(artFile, this._observe, { within: resolvedFolder });
      if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return false;
    }
    return true;
  }

  _verifyPostconditionKind(receipt, frozen, attempts, position, outcomes, seen) {
    if (receipt.kind === 'postcondition') {
      return this._postconditionEvidence(frozen, receipt.outcome, attempts.slice(0, position), outcomes, seen);
    }
    return !Object.hasOwn(receipt.outcome, 'postcondition_source')
      && !Object.hasOwn(receipt.outcome, 'postcondition_results');
  }

  _attemptOutcomes(result, attempts, seen) {
    const frozen = this.manifest.cases[result.case_id];
    const folder = join(this.root, '.local/runs', this.run.id);
    const resolvedFolder = resolve(folder);
    const expectedScopeHash = this.manifest.scope_hashes[result.case_id];
    const outcomes = [];
    for (let position = 0; position < attempts.length; position += 1) {
      const ref = attempts[position];
      const file = resolveDataRef(ref.path, this.root);
      const receipt = JSON.parse(readBytes(file, this._observe, { within: join(resolvedFolder, 'attempts') }).toString('utf8'));
      const validReceipt = matchesReceiptMetadata(receipt, ref, this.run, result, expectedScopeHash)
        && matchesReceiptOutcomeFields(ref, receipt)
        && this._verifyPostconditionKind(receipt, frozen, attempts, position, outcomes, seen)
        && this._verifyReceiptArtifacts(receipt.artifacts, folder, resolvedFolder);
      if (!validReceipt) return [];
      outcomes.push(receipt.outcome);
    }
    return outcomes;
  }

  result(result, caseObj = null, { seen = new Set(), fresh = false } = {}) {
    const run = this.run;
    const manifest = this.manifest;
    try {
      if (result.run_id !== run.id || !result.input_hash || result.input_hash !== run.input_hash) return false;
      if (!fresh && !this._shareInputs) load(run, { observe: this._observeInputs, root: this.root });
      const frozen = manifest.cases[result.case_id];
      if (!frozen || seen.has(result.case_id)) return false;
      const expectedCaseHash = contentHash(caseObj || frozen);
      if (result.case_content_hash !== expectedCaseHash || contentHash(frozen) !== result.case_content_hash) return false;
      const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
      const attempts = extractValidDetailAttempts(detail, manifest.scope_hashes[result.case_id]);
      if (!attempts) return false;
      const outcomes = this._attemptOutcomes(result, attempts, new Set([...seen, result.case_id]));
      return outcomes.length > 0 && matchesDetailOutcome(result.status, detail, outcomes);
    } catch {
      return false;
    }
  }
}

function evidenceKey(root, run, result, caseObj) {
  const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
  const scope = ['id', 'project_id', 'input_manifest', 'input_hash', 'case_ids'].map((f) => run[f]);
  const row = Object.fromEntries(['id', 'run_id', 'case_id', 'status', 'case_content_hash', 'input_hash'].map((f) => [f, result[f]]));
  row.detail = detail;
  return contentHash([String(root), scope, row, caseObj ? contentHash(caseObj) : null]);
}

function matchesEvidenceCache(cached, observe) {
  if (!cached) return null;
  const [signature, valid] = cached;
  for (const expected of signature) {
    const path = expected[0];
    const custom = observe ? observe(path) : null;
    const current = Array.isArray(custom) ? custom : cachedFileStamp(path);
    if (stableJson(current) !== stableJson(expected)) return null;
  }
  return valid;
}

function canCacheSignature(valid, signature, observedStamps) {
  return valid
    && signature.length <= 128
    && signature.every((s) => s.length === 2 || fileChanges.reusable(s))
    && [...observedStamps.entries()].every(([f, s]) => stableJson(fileChanges.fileStamp(f)) === stableJson(s));
}

export function resultEvidence(run, result, caseObj = null, { observe = null, sourceChecks = null, root = workspace() } = {}) {
  try {
    if (result.run_id !== run.id || !result.input_hash || result.input_hash !== run.input_hash) return false;
    const key = evidenceKey(root, run, result, caseObj);
    const hit = matchesEvidenceCache(evidenceCache.get(key), observe);
    if (hit !== null) return hit;

    const observedStamps = new Map();
    const record = (file) => {
      const f = String(file);
      if (!observedStamps.has(f)) {
        const custom = observe ? observe(f) : null;
        observedStamps.set(f, Array.isArray(custom) ? custom : cachedFileStamp(f));
      }
      return observedStamps.get(f);
    };
    record(join(root, 'data-root.json'));
    const valid = new ReplayEvidence(run, { observeInputs: record, observeReceipt: record, sourceChecks, root })
      .result(result, caseObj, { fresh: true });
    const signature = [...observedStamps.values()];
    if (canCacheSignature(valid, signature, observedStamps)) {
      if (evidenceCache.size >= EVIDENCE_CACHE_LIMIT && !evidenceCache.has(key)) {
        evidenceCache.delete(evidenceCache.keys().next().value);
      }
      evidenceCache.set(key, [signature, true]);
    }
    return valid;
  } catch {
    return false;
  }
}

export function resultScopeCurrent(projectId, caseObj, result, { current = null, run = null, root = workspace() } = {}) {
  try {
    const runRow = run || one('SELECT * FROM runs WHERE id = ?', [result.run_id], root);
    if (!runRow || result.case_content_hash !== contentHash(caseObj)) return false;
    const detail = typeof result.detail === 'string' ? JSON.parse(result.detail) : result.detail;
    const cur = current || capture(projectId, [caseObj.id], runRow.engine, { persist: false, root });
    const expected = cur.scope_hashes[caseObj.id];
    return Boolean(expected && expected === detail.case_scope_hash);
  } catch {
    return false;
  }
}

export function resultCurrent(projectId, caseObj, result, { current = null, root = workspace() } = {}) {
  const run = one('SELECT * FROM runs WHERE id = ?', [result.run_id], root);
  return Boolean(run && resultEvidence(run, result, caseObj, { root }) && resultScopeCurrent(projectId, caseObj, result, { current, run, root }));
}

export const content_hash = contentHash;
export const write_json = writeJson;
export const cached_file_stamp = cachedFileStamp;
export const stamp_scope = stampScope;
export const find_missing_variables = findMissingVariables;
export const engine_identity = engineIdentity;
export const result_evidence = resultEvidence;
export const result_scope_current = resultScopeCurrent;
export const result_current = resultCurrent;
