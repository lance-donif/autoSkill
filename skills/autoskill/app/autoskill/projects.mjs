import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as catalog from './catalog.mjs';
import * as store from './core/store.mjs';
import { databasePath, now, storage, transaction } from './database.mjs';
import { accountOf, environmentList, environmentOf, environmentView, originAddress, updateEnvironmentSelection, withEnvironment } from './environments.mjs';
import { canonicalPath, isDirectory, isFile, isInside, isRecord, sha256, stableJson } from './files.mjs';
import { withNamedLock } from './locking.mjs';
import { workspace } from './paths.mjs';
import { sharedProjects } from './platform-accounts.mjs';
import { publishExports, readRequirementRecords, seedProject } from './project-files.mjs';
import { ignore_https_errors, origin_of, validate as validateIr } from './replay/ir.mjs';
import { elapsedMs, info as logInfo } from './runtime-log.mjs';
import { getSecret, getSecrets, references } from './secrets.mjs';

export const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

function hasCatalog(root) {
  return isFile(databasePath(root)) || isDirectory(join(root, 'projects'));
}

function withProject(id, callback, root) {
  catalog.checkProjectId(id);
  return withNamedLock('project', id, callback, root);
}

export function projectExists(id, root = workspace()) {
  if (typeof id !== 'string' || !ID.test(id) || !hasCatalog(root)) return false;
  return storage(2, (connection) => catalog.projectExists(connection, id), { root });
}

export function projectPath(id, root = workspace()) {
  catalog.checkProjectId(id);
  if (!hasCatalog(root) || !storage(2, (connection) => catalog.projectExists(connection, id), { root })) {
    throw new Error('项目 ' + id + ' 不存在');
  }
  return join(root, 'projects', id);
}

export function siteOf(url) {
  const origin = origin_of(url ?? '');
  const parts = origin.split('://');
  return parts[1] ? parts[1].toLowerCase().replace(/^www\./, '') : '';
}

function projectOriginsAndSites(row, parsedDocs = null) {
  const origins = new Set();
  const sites = new Set();
  const addUrl = (raw) => {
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
    const cfg = parsedDocs?.config ?? (typeof row?.config === 'string' ? JSON.parse(row.config) : row?.config);
    addUrl(cfg?.base_url);
    for (const origin of cfg?.recorded_origins ?? []) addUrl(origin);
    for (const origin of cfg?.allowed_origins ?? []) addUrl(origin);
    for (const env of cfg?.environments ?? []) {
      if (isRecord(env) && env.base_url) addUrl(env.base_url);
    }
    const meta = parsedDocs?.metadata ?? (typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : null);
    addUrl(meta?.start_url);
  } catch {
    // Ignore malformed metadata when scanning sites.
  }
  return { origins, sites };
}

function siteOwner(connection, url, except = '') {
  const target = siteOf(url);
  if (!target) return null;
  return catalog.listProjectDocuments(connection)
    .find((row) => row.id !== except && projectOriginsAndSites(row).sites.has(target))?.id ?? null;
}

function slug(name, url, root, connection) {
  const clean = (value) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const host = url ? new URL(url).hostname : '';
  const base = clean(name) || clean(host) || 'project';
  let id = base;
  for (let i = 2; catalog.projectExists(connection, id) || isDirectory(join(root, 'projects', id)) || isFile(join(root, 'projects', id)); i++) {
    id = base + '-' + i;
  }
  return id;
}

function initialDocuments(id, name, category, url, origin) {
  return { metadata: { id, name, category: category.trim(), start_url: url, schema_version: '1.1.0', created_at: now() },
    config: { mode: 'auto', execution_authorized: true, base_url: origin, allowed_origins: origin ? [origin] : [],
      approvals: [], timeout_seconds: 20, cleanup_status: '未执行；未创建数据' }, auth: {} };
}

function chooseExisting(connection, origin, { exactOrigin = '' } = {}) {
  const target = siteOf(origin);
  const exact = exactOrigin ? exactOrigin.toLowerCase() : '';
  const stored = connection.prepare("SELECT COUNT(*) AS count FROM cases WHERE project_id=? AND lifecycle='active'");
  const rows = catalog.listProjectDocuments(connection);
  if (exact) {
    const exactMatches = rows
      .filter((probe) => projectOriginsAndSites(probe).origins.has(exact))
      .map((probe) => ({
        ...probe,
        count: stored.get(probe.id).count,
        primaryBase: origin_of(probe.base_url ?? '').toLowerCase() === exact ? 1 : 0,
      }));
    if (exactMatches.length > 0) {
      exactMatches.sort((left, right) => right.count - left.count || right.primaryBase - left.primaryBase || left.id.localeCompare(right.id, 'en'));
      return exactMatches[0].id;
    }
  }
  if (!target) return null;
  const matching = rows
    .filter((probe) => projectOriginsAndSites(probe).sites.has(target))
    .map((probe) => ({ ...probe, count: stored.get(probe.id).count, primaryBase: siteOf(probe.base_url) === target ? 1 : 0 }));
  // Prefer most active cases, then direct base_url match, then canonical non-suffixed ID.
  matching.sort((left, right) => right.count - left.count || right.primaryBase - left.primaryBase || left.id.localeCompare(right.id, 'en'));
  return matching[0]?.id ?? null;
}

function createDirectory(root, id, documents) {
  const parent = join(root, 'projects');
  if (!isInside(canonicalPath(root), canonicalPath(parent))) throw new Error('项目目录指向数据根以外的链接目标');
  mkdirSync(parent, { recursive: true });
  const folder = join(parent, id);
  try {
    mkdirSync(folder);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('项目 ' + id + ' 已存在', { cause: error });
    throw error;
  }
  try {
    seedProject(folder);
    publishExports(folder, documents, [], []);
    storage(3, (connection) => transaction(connection, () => catalog.putProject(connection, id, documents, now())), { root });
  } catch (error) {
    const target = canonicalPath(folder);
    if (target === join(canonicalPath(parent), id) && isInside(canonicalPath(root), target)) {
      rmSync(target, { recursive: true, force: true });
    }
    throw error;
  }
}

export function createProject(name, url = '', category = '', projectId = null, root = workspace()) {
  const started = performance.now();
  const title = (name || '').trim();
  if (!title) throw new Error('请填写项目名称');
  const origin = url.trim() ? originAddress(url) : '';
  return withNamedLock('projects', 'catalog', () => {
    const existing = !projectId && origin && storage(3, (connection) => chooseExisting(connection, origin), { root });
    if (existing) return { ...getProject(existing, { root }), reused: true };
    const id = projectId || storage(3, (connection) => slug(title, origin, root, connection), { root });
    return withProject(id, () => {
      if (storage(2, (connection) => catalog.projectExists(connection, id), { root })) throw new Error('项目 ' + id + ' 已存在');
      createDirectory(root, id, initialDocuments(id, title, category, url, origin));
      const created = getProject(id, { root });
      logInfo('task', 'project.create', { project_id: id, ms: elapsedMs(started), meta: { has_url: Boolean(origin) } });
      return created;
    }, root);
  }, root);
}

function activeCases(connection, id) {
  return catalog.listCases(connection, id).filter((item) => item.lifecycle === 'active');
}

function projectCount(cases) {
  const ui = cases.filter((item) => item.kind === 'ui').length;
  return { total: cases.length, ui, api: cases.length - ui };
}

function credentialsNeeded(cases, root) {
  const names = [...references(cases)].sort();
  if (!names.length) return [];
  const resolved = getSecrets(names, root);
  return names.filter((name) => resolved[name] === null);
}

function buildProjectView(id, documents, caseCounts, missing, options) {
  const { includePassword = false, includeShared = false, root, sharedMap = null } = options;
  const { metadata, config, auth } = documents;
  const views = environmentList(config).map((item) => environmentView(item, options));
  const selected = environmentOf(config);
  const environment = views.find((item) => item.id === selected?.id) ?? null;
  const account = accountOf(config, selected, null, { root, includePassword });
  if (account && includeShared) {
    const lookup = sharedMap ?? sharedProjects(root);
    account.shared_projects = lookup.get(account.id) ?? [];
  }
  return { id, name: metadata.name || id, category: metadata.category ?? '', base_url: config.base_url ?? '',
    start_url: metadata.start_url || config.base_url || '', allowed_origins: config.allowed_origins ?? [], environments: views,
    active_environment_id: config.active_environment_id || environment?.id || '', active_account_id: account?.id || '',
    environment, account, timeout_seconds: config.timeout_seconds ?? 20, page_load_seconds: config.page_load_seconds ?? 90,
    ignore_https_errors: ignore_https_errors(withEnvironment(config, selected)), cases: caseCounts,
    login: { ui_case: auth.ui_case ?? null, api_case: auth.api_case ?? null }, missing_secrets: missing };
}

function projectView(id, documents, cases, options) {
  return buildProjectView(id, documents, projectCount(cases), credentialsNeeded(cases, options.root), options);
}

export function getProject(id, { root = workspace(), ...options } = {}) {
  return withProject(id, () => {
    const { documents, cases } = storage(3, (connection) => ({
      documents: catalog.getProject(connection, id), cases: activeCases(connection, id),
    }), { root });
    return projectView(id, documents, cases, { ...options, root });
  }, root);
}

export function listProjects(root = workspace()) {
  if (!hasCatalog(root)) return [];
  const { rows, countsByProject, envRefsByProject } = storage(3, (connection) => {
    const docRows = catalog.listProjectDocuments(connection);
    const counts = new Map();
    for (const row of connection.prepare("SELECT project_id, kind, COUNT(*) AS n FROM cases WHERE lifecycle = 'active' GROUP BY project_id, kind").all()) {
      const bucket = counts.get(row.project_id) ?? { total: 0, ui: 0, api: 0 };
      if (row.kind === 'ui') bucket.ui += row.n;
      else bucket.api += row.n;
      bucket.total += row.n;
      counts.set(row.project_id, bucket);
    }
    const envRefs = new Map();
    const secretPayloads = connection.prepare(
      `SELECT d.project_id, d.payload FROM case_definitions d
       JOIN cases c ON c.project_id = d.project_id AND c.case_id = d.case_id
       WHERE c.lifecycle = 'active' AND instr(d.payload, '\${ENV:') > 0`,
    ).all();
    for (const { project_id: pid, payload } of secretPayloads) {
      let names = envRefs.get(pid);
      if (!names) {
        names = new Set();
        envRefs.set(pid, names);
      }
      for (const name of references(payload)) names.add(name);
    }
    return { rows: docRows, countsByProject: counts, envRefsByProject: envRefs };
  }, { root });

  const allWanted = new Set();
  for (const names of envRefsByProject.values()) {
    for (const name of names) allWanted.add(name);
  }
  const secretValues = allWanted.size > 0 ? getSecrets(allWanted, root) : {};

  return rows.map(({ id, name, metadata, config, auth }) => {
    try {
      const documents = {
        metadata: JSON.parse(metadata),
        config: JSON.parse(config),
        auth: JSON.parse(auth),
      };
      if (!isRecord(documents.metadata) || !isRecord(documents.config) || !isRecord(documents.auth)) {
        throw new Error('项目配置文档必须是 JSON 对象');
      }
      const counts = countsByProject.get(id) ?? { total: 0, ui: 0, api: 0 };
      const wanted = [...(envRefsByProject.get(id) ?? [])].sort();
      const missing = wanted.filter((secretName) => secretValues[secretName] === null);
      return buildProjectView(id, documents, counts, missing, { root });
    } catch (error) {
      return { id, name, broken: error.message.slice(0, 200) };
    }
  });
}

export function listProjectSummaries(root = workspace()) {
  if (!hasCatalog(root)) return [];
  const rows = storage(2, catalog.listProjectDocuments, { root });
  const summaries = [];
  for (const row of rows) {
    try {
      const metadata = JSON.parse(row.metadata);
      const config = JSON.parse(row.config);
      if (!isRecord(metadata) || !isRecord(config)) continue;
      summaries.push({
        id: row.id,
        name: metadata.name || row.name || row.id,
        base_url: config.base_url ?? '',
        start_url: metadata.start_url || config.base_url || '',
      });
    } catch {
      // Skip broken project rows in lightweight summary listings.
    }
  }
  return summaries;
}

export function countProjects(root = workspace()) {
  if (!hasCatalog(root)) return 0;
  return storage(2, (connection) => connection.prepare('SELECT COUNT(*) AS count FROM project_documents').get().count, { root });
}

function updateAddress(config, fields, connection, id) {
  if (fields.base_url != null) {
    const previousBase = String(config.base_url || '').trim();
    const url = String(fields.base_url).trim();
    const origin = url ? originAddress(url) : '';
    const owner = origin ? siteOwner(connection, origin, id) : null;
    if (owner) throw new Error('该地址已属于项目 ' + owner + '；一个站点对应一个项目');
    if (previousBase && previousBase !== origin) {
      config.recorded_origins = [...new Set([...(config.recorded_origins ?? []), previousBase].filter(Boolean))];
    }
    config.base_url = origin;
    config.allowed_origins = origin
      ? [...new Set([origin, ...(config.recorded_origins ?? []), ...(config.allowed_origins ?? [])].filter(Boolean))].sort()
      : [];
  }
  if (fields.allowed_origins != null) {
    const origins = fields.allowed_origins.map((value) => originAddress(value, '「' + value + '」'));
    config.allowed_origins = [...new Set([
      config.base_url,
      ...(config.recorded_origins ?? []),
      ...origins,
    ].filter(Boolean))].sort();
  }
}

function updateTimeouts(config, fields) {
  if (fields.ignore_https_errors != null) {
    if (typeof fields.ignore_https_errors !== 'boolean') throw new Error('忽略 HTTPS 证书错误必须是布尔值');
    config.ignore_https_errors = fields.ignore_https_errors;
  }
  for (const [key, label] of [['page_load_seconds', '页面加载超时'], ['timeout_seconds', '操作超时']]) {
    if (fields[key] == null) continue;
    if (!Number.isFinite(fields[key]) || fields[key] <= 0) throw new Error(label + '需要是大于零的秒数');
    config[key] = fields[key];
  }
}

function updateDocuments(id, root, update) {
  const folder = projectPath(id, root);
  storage(3, (connection) => transaction(connection, () => {
    const current = catalog.getProject(connection, id);
    const changed = update(current, connection);
    catalog.putProject(connection, id, changed, now());
    publishExports(folder, changed, catalog.listCases(connection, id), catalog.reservedIds(connection, id), { includeCases: false });
  }), { root });
}

export function updateProject(id, fields, root = workspace()) {
  const started = performance.now();
  return withProject(id, () => {
    updateDocuments(id, root, (documents, connection) => {
      for (const key of ['name', 'category']) if (fields[key] != null) documents.metadata[key] = String(fields[key]).trim();
      if (!documents.metadata.name) throw new Error('请填写项目名称');
      updateAddress(documents.config, fields, connection, id);
      if (fields.base_url != null) documents.metadata.start_url = String(fields.base_url).trim();
      updateEnvironmentSelection(documents.config, fields, root);
      updateTimeouts(documents.config, fields);
      return documents;
    });
    const updated = getProject(id, { root });
    logInfo('task', 'project.update', { project_id: id, ms: elapsedMs(started) });
    return updated;
  }, root);
}

export function setConfig(id, config, root = workspace()) {
  return withProject(id, () => updateDocuments(id, root, (documents) => ({ ...documents, config })), root);
}

export function setAuth(id, auth, root = workspace()) {
  return withProject(id, () => updateDocuments(id, root, (documents) => ({ ...documents, auth })), root);
}

export function projectDocuments(id, root = workspace()) {
  return storage(2, (connection) => catalog.getProject(connection, id), { root });
}

export function cases(id, { activeOnly = true, root = workspace() } = {}) {
  return storage(3, (connection) => {
    if (!catalog.projectExists(connection, id)) throw new Error('项目 ' + id + ' 不存在');
    return activeOnly ? activeCases(connection, id) : catalog.listCases(connection, id);
  }, { root });
}

export function getCase(projectId, caseId, root = workspace()) {
  return storage(3, (connection) => {
    if (!catalog.projectExists(connection, projectId)) throw new Error('项目 ' + projectId + ' 不存在');
    return catalog.getCase(connection, projectId, caseId);
  }, { root });
}

export function findCase(projectId, caseId, root = workspace()) {
  if (typeof caseId !== 'string' || !caseId) return null;
  return storage(3, (connection) => {
    if (!catalog.projectExists(connection, projectId)) throw new Error('项目 ' + projectId + ' 不存在');
    return catalog.findActiveCase(connection, projectId, caseId);
  }, { root });
}

export function dependsOn(item) {
  return [...(item?.extensions?.depends_on ?? [])];
}

export function meta(projectId, root = workspace()) {
  return projectDocuments(projectId, root).metadata;
}

export function config(projectId, root = workspace()) {
  return projectDocuments(projectId, root).config;
}

export function auth(projectId, root = workspace()) {
  return projectDocuments(projectId, root).auth;
}

export function credentials(projectId, root = workspace()) {
  const active = cases(projectId, { root });
  const wanted = [...references(active)].sort();
  if (!wanted.length) return {};
  const resolved = getSecrets(wanted, root);
  return Object.fromEntries(wanted.map((name) => [name, resolved[name] ?? getSecret(name, root)]));
}

export function missingSecrets(projectId, root = workspace()) {
  return Object.entries(credentials(projectId, root)).filter(([, val]) => val === null).map(([name]) => name);
}

export function sameSite(url, root = workspace()) {
  if (!hasCatalog(root)) return null;
  const origin = originAddress(url);
  return storage(3, (connection) => chooseExisting(connection, origin, { exactOrigin: origin }), { root });
}

export function resolveSiteUrl( { origin = '', site = '' }, root = workspace()) {
  if (!hasCatalog(root)) return null;
  const probeUrl = origin || (site ? `https://${site}` : '');
  if (!probeUrl) return null;
  return storage(3, (connection) => chooseExisting(connection, originAddress(probeUrl), { exactOrigin: origin }), { root });
}

export class CaseConflictError extends Error {
  constructor(caseId, expectedHash, actualHash) {
    super(`用例 ${caseId} 已被其他任务更新，请读取最新版本后重新合并`);
    this.case_id = caseId;
    this.expected_hash = expectedHash;
    this.actual_hash = actualHash;
  }
}

function caseContentHash(value) {
  return sha256(Buffer.from(stableJson(value), 'utf8'));
}

function checkCaseHashes(merged, incoming, expectedHashes) {
  if (!isRecord(expectedHashes) || incoming.some((item) => !Object.hasOwn(expectedHashes, item.id))) {
    throw new Error('条件保存必须提供每个待更新用例的原内容哈希');
  }
  for (const [caseId, expected] of Object.entries(expectedHashes)) {
    const current = Object.hasOwn(merged, caseId) ? caseContentHash(merged[caseId]) : null;
    if (current !== expected) throw new CaseConflictError(caseId, expected, current);
  }
  if (incoming.some((item) => !item.requirement_ids?.length)) {
    throw new Error('条件保存的用例必须包含完整需求关联');
  }
}

function mergeRequirementRecords(requirements, requirementRecords, incoming) {
  let reqs = requirements;
  if (requirementRecords !== null && requirementRecords !== undefined) {
    const errors = [];
    if (!Array.isArray(requirementRecords) || requirementRecords.some((r) => !isRecord(r))) {
      throw new Error('需求记录必须是对象数组');
    }
    store.validationRequirementIds(requirementRecords, errors);
    if (errors.length) throw new Error(errors.join('；'));
    const byReq = new Map(reqs.map((r) => [r.id, r]));
    for (const r of requirementRecords) byReq.set(r.id, r);
    reqs = [...byReq.values()];
  }
  const needsRecorded = incoming.some((item) => !item.requirement_ids?.length || item.requirement_ids.includes('REQ-RECORDED'));
  if (needsRecorded && !reqs.some((r) => r.id === 'REQ-RECORDED')) {
    reqs = [...reqs, { id: 'REQ-RECORDED', module: '录制', title: '录制得到的回归场景', source: 'autoskill record' }];
  }
  return reqs;
}

export function syncRequirementRecords(projectId, requirementRecords, { candidateCases = null, root = workspace() } = {}) {
  return withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    const file = join(folder, 'analysis', 'requirements.json');
    const before = readRequirementRecords(folder);
    const merged = mergeRequirementRecords(before, requirementRecords, candidateCases ?? []);
    if (stableJson(merged) !== stableJson(before)) store.write(file, merged);
    return merged;
  }, root);
}

export function requirementRecordsCurrent(projectId, requirementRecords, { candidateCases = null, root = workspace() } = {}) {
  return withProject(projectId, () => {
    const current = readRequirementRecords(projectPath(projectId, root));
    return stableJson(mergeRequirementRecords(current, requirementRecords, candidateCases ?? [])) === stableJson(current);
  }, root);
}

function writeJsonExports(folder, documents) {
  for (const [name, value] of Object.entries(documents)) {
    const file = join(folder, name);
    const raw = store.jsonBytes(value, { sortKeys: true });
    if (isFile(file) && Buffer.compare(readFileSync(file), raw) === 0) continue;
    store.writeBytes(file, raw);
  }
}

function snapshotCaseExports(folder, documents, items, requirements) {
  const snapshot = join(folder, 'versions', `SNAPSHOT-${randomUUID().replaceAll('-', '')}`);
  const versions = {
    'project.json': documents.metadata,
    'analysis/requirements.json': requirements,
    ...catalog.caseDocuments(items, []),
  };
  writeJsonExports(snapshot, versions);
}

function validatePostconditionClosure(chosen, casesMap) {
  const order = [];
  const visiting = new Set();
  const visit = (caseId, trail) => {
    if (order.includes(caseId)) return;
    if (visiting.has(caseId)) throw new Error('前置用例形成了循环：' + [...trail, caseId].join(' → '));
    if (!Object.hasOwn(casesMap, caseId)) throw new Error(`前置用例 ${caseId} 不存在或已归档`);
    visiting.add(caseId);
    for (const dep of dependsOn(casesMap[caseId])) visit(dep, [...trail, caseId]);
    visiting.delete(caseId);
    order.push(caseId);
  };
  for (const caseId of chosen) visit(caseId, []);
  for (const id of order) {
    const c = casesMap[id];
    if (!Object.hasOwn(c.extensions ?? {}, 'postconditions')) continue;
    const targets = c.extensions.postconditions;
    if (c.kind !== 'api' || !Array.isArray(targets) || !targets.length || targets.some((t) => typeof t !== 'string' || !t) || new Set(targets).size !== targets.length) {
      throw new Error(`${id}.extensions.postconditions 必须是非空且不重复的 API 用例编号列表`);
    }
    for (const t of targets) {
      const check = casesMap[t];
      if (t === id || !check || check.lifecycle !== 'active' || check.kind !== 'api') {
        throw new Error(`${id} 的后置验证 ${t} 必须指向另一个存在且启用的 API 用例`);
      }
      if (check.extensions?.oracle?.source === 'observation') {
        throw new Error(`${id} 的后置验证 ${t} 必须包含独立接口预期`);
      }
    }
  }
}

function caseSaveState(projectId, root, { readOnly = false } = {}) {
  const folder = projectPath(projectId, root);
  return {
    folder,
    current: cases(projectId, { activeOnly: false, root }),
    priorRequirements: readOnly && !isFile(join(folder, 'analysis', 'requirements.json')) ? [] : readRequirementRecords(folder),
    identities: storage(3, (connection) => catalog.reservedIds(connection, projectId), { root }),
  };
}

function prepareCaseSave({ current, priorRequirements, identities }, incoming, {
  expectedHashes = null, requirementRecords = null, caseOrder = null,
} = {}) {
  const merged = Object.fromEntries(current.map((item) => [item.id, item]));
  if (expectedHashes !== null && expectedHashes !== undefined) {
    checkCaseHashes(merged, incoming, expectedHashes);
  }
  const requirements = mergeRequirementRecords(priorRequirements, requirementRecords, incoming);
  for (const incomingItem of incoming) {
    const item = { ...incomingItem };
    if (!item.requirement_ids?.length) item.requirement_ids = ['REQ-RECORDED'];
    if (expectedHashes === null || expectedHashes === undefined) {
      const prior = merged[item.id];
      const extensions = isRecord(item.extensions) ? structuredClone(item.extensions) : {};
      const existingInternal = isRecord(prior) ? prior.extensions?.internal_id : null;
      if (typeof existingInternal === 'string' && existingInternal.trim()) {
        extensions.internal_id = existingInternal;
      } else if (typeof extensions.internal_id !== 'string' || !extensions.internal_id.trim()) {
        extensions.internal_id = `uid-${randomUUID().replaceAll('-', '')}`;
      }
      item.extensions = extensions;
    }
    merged[item.id] = item;
  }
  const ids = new Set(Object.keys(merged));
  const incomingIds = new Set(incoming.map((item) => item.id));
  const removedIds = new Set(identities);
  for (const item of Object.values(merged)) {
    const unknown = dependsOn(item).filter((d) => !ids.has(d));
    if (unknown.length && (incomingIds.has(item.id) || !unknown.every((d) => removedIds.has(d)))) {
      throw new Error(`${item.id} 依赖的前置用例不存在：${unknown.join('、')}`);
    }
    if (item.kind === 'ui' && Object.hasOwn(item.extensions ?? {}, 'automation')) {
      validateIr(item.extensions.automation);
    }
  }
  if (Object.values(merged).some((item) => Object.hasOwn(item.extensions ?? {}, 'postconditions'))) {
    const activeIds = Object.keys(merged).filter((id) => merged[id].lifecycle === 'active');
    validatePostconditionClosure(activeIds, merged);
  }
  let ordered = Object.values(merged);
  if (caseOrder?.length) {
    const selected = new Set(caseOrder.filter((id) => ids.has(id)));
    const replacements = [...new Set(caseOrder)].filter((id) => selected.has(id)).map((id) => merged[id]);
    let idx = 0;
    ordered = ordered.map((item) => (selected.has(item.id) ? replacements[idx++] : item));
  }
  const saved = store.prepareCases(current, ordered, requirements, {
    preserveRevisions: expectedHashes !== null && expectedHashes !== undefined,
  });
  return { saved, requirements };
}

// This runs the same validation as a real save, with no project creation, snapshots or catalog writes.
export function validateSyncCaseSave(projectId, incoming, { existing, requirementRecords = null, root = workspace() }) {
  return withProject(projectId, () => {
    const state = existing ? caseSaveState(projectId, root, { readOnly: true }) : { current: [], priorRequirements: [], identities: [] };
    prepareCaseSave(state, incoming, { requirementRecords });
  }, root);
}

export function saveCases(projectId, incoming, {
  expectedHashes = null, requirementRecords = null, caseOrder = null, root = workspace(),
} = {}) {
  return withProject(projectId, () => {
    const state = caseSaveState(projectId, root);
    const { current, folder, priorRequirements, identities } = state;
    const { saved, requirements } = prepareCaseSave(state, incoming, { expectedHashes, requirementRecords, caseOrder });
    storage(3, (connection) => transaction(connection, () => {
      const documents = catalog.getProject(connection, projectId);
      if (stableJson(current) !== stableJson(saved) || stableJson(priorRequirements) !== stableJson(requirements)) {
        snapshotCaseExports(folder, documents, current, priorRequirements);
      }
      catalog.replaceCases(connection, projectId, saved, now());
      writeJsonExports(folder, catalog.caseDocuments(saved, identities));
      if (stableJson(requirements) !== stableJson(priorRequirements)) {
        store.write(join(folder, 'analysis', 'requirements.json'), requirements);
      }
      store.syncSkills(folder, { documents, definitions: saved });
    }), { root });
    return saved;
  }, root);
}

export function nextCaseId(projectId, kind, root = workspace()) {
  return withProject(projectId, () => {
    const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
    const current = cases(projectId, { activeOnly: false, root }).map((item) => item.id);
    const reserved = storage(3, (connection) => catalog.reservedIds(connection, projectId), { root });
    const numbers = [...current, ...reserved]
      .filter((id) => id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)))
      .map((id) => Number.parseInt(id.slice(prefix.length), 10));
    const maxNum = numbers.length ? Math.max(...numbers) : 0;
    return `${prefix}${String(maxNum + 1).padStart(3, '0')}`;
  }, root);
}

export function deleteCase(projectId, caseId, root = workspace()) {
  if (typeof caseId !== 'string' || !caseId) throw new Error('用例标识不能为空');
  return withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    return storage(3, (connection) => transaction(connection, () => {
      let documents = catalog.getProject(connection, projectId);
      const current = catalog.listCases(connection, projectId);
      const remaining = current.filter((item) => item.id !== caseId);
      const found = remaining.length !== current.length;
      const stamp = now();
      if (found) {
        const requirements = readRequirementRecords(folder);
        snapshotCaseExports(folder, documents, current, requirements);
        catalog.reserveIds(connection, projectId, [caseId], stamp);
        catalog.replaceCases(connection, projectId, remaining, stamp);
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
      writeJsonExports(folder, catalog.caseDocuments(remaining, reserved));
      store.syncSkills(folder, { documents, definitions: remaining });
      return {
        project_id: projectId,
        case_id: caseId,
        already_deleted: !found,
        dependent_cases: remaining.filter((item) => dependsOn(item).includes(caseId)).map((item) => item.id),
      };
    }), { root });
  }, root);
}

export function deleteProject(projectId, root = workspace()) {
  return withProject(projectId, () => {
    const folder = projectPath(projectId, root);
    rmSync(folder, { recursive: true, force: true });
    storage(3, (connection) => transaction(connection, () => {
      connection.prepare('DELETE FROM case_definitions WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM deleted_cases WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM project_documents WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM cases WHERE project_id = ?').run(projectId);
      connection.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      connection.prepare('DELETE FROM tasks WHERE project_id = ?').run(projectId);
    }), { root });
  }, root);
}

export {
  projectExists as exists,
  projectPath as path,
  getCase as case,
  findCase as find_case,
  dependsOn as depends_on,
  createProject as create,
  getProject as get,
  listProjects as list_all,
  listProjectSummaries as list_summaries,
  countProjects as count,
  updateProject as update,
  setConfig as set_config,
  setAuth as set_auth,
  missingSecrets as missing_secrets,
  saveCases as save_cases,
  nextCaseId as next_case_id,
  deleteCase as delete_case,
  deleteProject as delete,
  syncRequirementRecords as sync_requirement_records,
  requirementRecordsCurrent as requirement_records_current,
  siteOf as site_of,
  sameSite as same_site,
  resolveSiteUrl as resolve_site_url,
  environmentOf as environment_of,
  accountOf as account_of,
  withEnvironment as with_environment,
  environmentView as environment_view,
  originAddress as origin_address,
};
