// Capture task-scoped report facts independently of spreadsheet templates.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as candidatePublication from './candidate-publication.mjs';
import { loginAccount } from './case-document.mjs';
import { crudCoverage } from './control-playbooks.mjs';
import { buildStructuredEvidence, evaluateCoverageEngine } from './coverage/index.mjs';
import { store as storeDataRef } from './data-refs.mjs';
import { one, rows as queryRows } from './database.mjs';
import * as executionInputs from './execution-inputs.mjs';
import { isRecord } from './files.mjs';
import * as inventoryMod from './inventory/index.mjs';
import { localPath, workspace } from './paths.mjs';
import { readRequirementRecords } from './project-files.mjs';
import * as projects from './projects.mjs';
import { isStalePublishedResult, latestPublishedResults } from './published-case-results.mjs';
import * as runtimeLog from './runtime-log.mjs';
import * as taskState from './task-state.mjs';

function urlOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    return new URL(value.trim()).origin;
  } catch {
    return '';
  }
}

function formatTargetUrl(startUrl, baseUrl, projectId = '') {
  const cleanStart = typeof startUrl === 'string' ? startUrl.trim() : '';
  const cleanBase = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const startOrigin = urlOrigin(cleanStart);
  const baseOrigin = urlOrigin(cleanBase);
  if (cleanStart && cleanBase && startOrigin && baseOrigin && startOrigin !== baseOrigin) {
    runtimeLog.warn('config', 'config.base_url_mismatch', {
      project_id: projectId,
      meta: { start_url: cleanStart, base_url: cleanBase },
    });
    return `${cleanStart}（配置 base_url：${cleanBase} 不一致）`;
  }
  return cleanStart || cleanBase;
}

export const STATUS = Object.freeze({ NotRun: '未执行', Pass: '通过', Fail: '失败' });
export const CONCLUSION_STATUS = Object.freeze({
  NotRun: '未执行',
  Pass: '通过',
  Fail: '失败',
  Blocked: '受阻',
  Unverified: '未验证',
});
export const OUTCOME_STATUS = Object.freeze({ not_run: 'NotRun', pass: 'Pass', fail: 'Fail' });

function parseJson(value, fallback) {
  if (typeof value === 'string') return JSON.parse(value);
  return value !== null && value !== undefined ? value : fallback;
}

function resolveRequirementModuleMap(projectId, root) {
  if (!projectId) return new Map();
  try {
    const records = readRequirementRecords(projects.path(projectId, root));
    const map = new Map();
    for (const rec of Array.isArray(records) ? records : []) {
      const id = String(rec?.id || '').trim();
      const mod = String(rec?.module || '').trim();
      if (id && mod && mod !== '未分组') map.set(id, mod);
    }
    return map;
  } catch {
    return new Map();
  }
}

function inferModuleFromRequirements(caseObj, reqModuleMap) {
  const current = String(caseObj?.module || '').trim();
  if (current && current !== '未分组') return current;
  const reqIds = Array.isArray(caseObj?.requirement_ids) ? caseObj.requirement_ids : [];
  for (const rid of reqIds) {
    const found = reqModuleMap.get(String(rid || '').trim());
    if (found) return found;
  }
  return current;
}

const TRANSIENT_BINDING_KEYS = new Set([
  'expected_case_content_hash',
  'bound_case_content_hash',
  'candidate_hash',
  'bound_case_id',
]);

function stripTransientDefinitionBinding(definition) {
  if (!isRecord(definition)) return definition;
  let found = false;
  for (const key of TRANSIENT_BINDING_KEYS) {
    if (Object.hasOwn(definition, key)) {
      found = true;
      break;
    }
  }
  if (!found) return definition;
  const cleaned = {};
  for (const [k, v] of Object.entries(definition)) {
    if (!TRANSIENT_BINDING_KEYS.has(k)) cleaned[k] = v;
  }
  return cleaned;
}

function resolveItemExpectedCaseHash(item, definition) {
  const candidates = [
    item?.expected_case_content_hash,
    item?.bound_case_content_hash,
    item?.candidate_hash,
    item?.result?.expected_case_content_hash,
    item?.result?.bound_case_content_hash,
    item?.result?.candidate_hash,
    definition?.expected_case_content_hash,
    definition?.bound_case_content_hash,
    definition?.candidate_hash,
    definition?.extensions?.design_binding?.candidate_hash,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  if (isRecord(item?.candidate)) return executionInputs.contentHash(item.candidate);
  return '';
}

export function evaluateItemStructuredEvidence(item) {
  const definition = item?.definition || {};
  const fallbackId = String(definition.id || 'TC-001');
  if (!item?.result) {
    return buildStructuredEvidence(definition, null, item?.replay ?? null, fallbackId);
  }
  const detail = parseJson(item.result.detail, {});
  const expectedHash = resolveItemExpectedCaseHash(item, definition);
  const boundCaseId = String(item?.case_id ?? definition?.bound_case_id ?? '').trim();
  const execInput = {
    ...item.result,
    detail,
    ...(expectedHash ? { expected_case_content_hash: expectedHash } : {}),
    ...(boundCaseId ? { bound_case_id: boundCaseId } : {}),
    evidence_valid: item.evidence_valid !== false,
    stale_evidence: Boolean(item.stale_evidence || item.result.stale_evidence),
  };
  return buildStructuredEvidence(definition, execInput, item?.replay ?? execInput.replay ?? null, fallbackId);
}

export function resultStatus(row, options = {}) {
  const evidenceValid = typeof options === 'boolean'
    ? options
    : Boolean(options.evidenceValid ?? options.evidence_valid ?? false);
  const outcome = taskState.caseOutcome(row, parseJson(row?.detail, {}), { evidenceValid });
  return OUTCOME_STATUS[outcome];
}

export function currentCaseItem(projectId, caseObj, resultRow, { root = workspace(), reqModuleMap = null } = {}) {
  const map = reqModuleMap ?? resolveRequirementModuleMap(projectId, root);
  const resolvedModule = inferModuleFromRequirements(caseObj, map);
  const base = {
    definition: caseObj,
    result: null,
    run_id: '',
    evidence_valid: false,
    stale_evidence: false,
    note: '',
    ...(resolvedModule && resolvedModule !== '未分组' ? { resolved_module: resolvedModule } : {}),
  };
  if (!resultRow) return base;
  const runRow = one('SELECT * FROM runs WHERE id = ?', [resultRow.run_id], root);
  const stale = isStalePublishedResult(caseObj, resultRow);
  let scopeCurrent = !stale && executionInputs.resultScopeCurrent(projectId, caseObj, resultRow, { run: runRow, root });
  if (!stale && !scopeCurrent && runRow && caseObj?.kind === 'api') {
    const apiCapture = executionInputs.capture(projectId, [caseObj.id], runRow.engine, { apiOnly: true, persist: false, root });
    scopeCurrent = executionInputs.resultScopeCurrent(projectId, caseObj, resultRow, { current: apiCapture, run: runRow, root });
  }
  if (stale || !scopeCurrent) {
    return {
      ...base,
      run_id: resultRow.run_id,
      stale_evidence: true,
      note: '执行输入或用例版本已经变化，需重新回放；旧版本通过证据不能证明当前定义已通过',
    };
  }
  const valid = Boolean(runRow && executionInputs.resultEvidence(runRow, resultRow, caseObj, { root }));
  return {
    ...base,
    result: {
      ...resultRow,
      run_trigger: resultRow.run_trigger ?? runRow?.trigger ?? '',
      detail: parseJson(resultRow.detail, {}),
    },
    run_id: resultRow.run_id,
    evidence_valid: valid,
    note: valid ? '' : '执行证据不足或已变化',
  };
}

function assertNoForcedPassWithoutEvidence(item, hasVerifiedPass) {
  const forcedManualPass = Boolean(item?.manual_mark && item?.manual_status === 'Pass');
  const forcedConclusionPass = item?.force_pass === true || item?.force_conclusion === '通过' || item?.definition?.force_conclusion === '通过';
  if ((forcedManualPass || forcedConclusionPass) && !hasVerifiedPass) {
    const cid = item?.definition?.id || '未知用例';
    throw new Error(`正式报告质量门禁拦截：用例 ${cid} 未执行或缺少独立断言证据，禁止标记为「通过」`);
  }
}

export function caseConclusionStatus(item) {
  const historical = item?.historical_result || {};
  if (historical.business_status === 'Fail' || historical.status === 'Fail') return 'Fail';
  const observed = item?.recording_result || {};
  if (observed.status === 'Fail') return 'Fail';
  if (item?.manual_mark && item.manual_status === 'Fail') return 'Fail';
  if (item?.manual_mark && item.manual_status === 'NotRun') return 'NotRun';

  const result = item?.result;
  if (!result) {
    assertNoForcedPassWithoutEvidence(item, false);
    return item?.execution_blocked ? 'Blocked' : 'NotRun';
  }

  const detail = parseJson(result.detail, {});
  const rawStatus = String(result.status || '').trim();
  if (rawStatus === 'Blocked' || result.category === 'blocked' || detail?.execution_blocker) {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Blocked';
  }

  const ev = evaluateItemStructuredEvidence(item);
  if (ev.execution_status === 'fail' || detail?.business_status === 'Fail') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Fail';
  }
  if (Array.isArray(detail?.assertions) && detail.assertions.some((a) => isRecord(a) && a.passed === false)) {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Fail';
  }
  if (ev.execution_status === 'blocked') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'Blocked';
  }
  if (ev.execution_status === 'not_run') {
    assertNoForcedPassWithoutEvidence(item, false);
    return 'NotRun';
  }

  const verifiedPass = ev.execution_status === 'pass'
    && ev.assertion_verified
    && item.evidence_valid !== false
    && !ev.stale_evidence;
  assertNoForcedPassWithoutEvidence(item, verifiedPass);
  return verifiedPass ? 'Pass' : 'Unverified';
}

export function caseVerdict(item) {
  const conclusion = caseConclusionStatus(item);
  if (conclusion === 'Pass') return 'Pass';
  if (conclusion === 'Fail') return 'Fail';
  return 'NotRun';
}

export function observationConclusionStatus(item) {
  if (item?.result) return caseConclusionStatus({ ...item, recording_result: null });
  return caseConclusionStatus(item);
}

export function observationVerdict(item) {
  if (item?.result) return caseVerdict({ ...item, recording_result: null });
  return caseVerdict(item);
}

function resolveGroupStatuses(group, isLoadRun) {
  const conclusions = group.items.map((item) => caseConclusionStatus(item));
  const verdicts = conclusions.map((c) => (c === 'Pass' ? 'Pass' : (c === 'Fail' ? 'Fail' : 'NotRun')));
  const last = group.items[group.items.length - 1];
  const finalConclusion = observationConclusionStatus(last);
  const finalVerdict = finalConclusion === 'Pass' ? 'Pass' : (finalConclusion === 'Fail' ? 'Fail' : 'NotRun');
  const latestVerdict = verdicts[verdicts.length - 1];
  const latestConclusion = conclusions[conclusions.length - 1];
  const loadFailed = isLoadRun && verdicts.includes('Fail');

  let status;
  let conclusionStatus;
  if (loadFailed) {
    status = 'Fail';
    conclusionStatus = 'Fail';
  } else if (latestVerdict === 'Pass') {
    status = 'Pass';
    conclusionStatus = 'Pass';
  } else if (latestVerdict === 'NotRun' && last?.manual_mark) {
    status = 'NotRun';
    conclusionStatus = 'NotRun';
  } else if (verdicts.includes('Fail')) {
    status = 'Fail';
    conclusionStatus = 'Fail';
  } else {
    status = latestVerdict;
    conclusionStatus = latestConclusion;
  }

  group.status = status;
  group.conclusion_status = conclusionStatus;
  group.has_historical_failure = verdicts.slice(0, -1).includes('Fail');
  group.first_status = verdicts[0];
  group.final_status = loadFailed ? 'Fail' : finalVerdict;
  group.final_conclusion_status = loadFailed ? 'Fail' : finalConclusion;
  group.structured_evidence = evaluateItemStructuredEvidence(last).structured;
}

export function logicalCases(snapshot) {
  const reqMap = resolveRequirementModuleMap(snapshot.project_id || snapshot.project?.id || '', workspace());
  const groups = new Map();
  for (const item of snapshot.cases) {
    const rawDefinition = item.definition;
    const canonicalDefinition = stripTransientDefinitionBinding(rawDefinition);
    const version = executionInputs.contentHash(canonicalDefinition);
    const key = executionInputs.contentHash([snapshot.project_id, canonicalDefinition.id, version]);
    let group = groups.get(key);
    if (!group) {
      const resolvedMod = item.resolved_module || inferModuleFromRequirements(canonicalDefinition, reqMap);
      group = {
        key,
        definition_hash: version,
        definition: canonicalDefinition,
        items: [],
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
      };
      groups.set(key, group);
    } else if (!group.resolved_module && item.resolved_module) {
      group.resolved_module = item.resolved_module;
    }
    group.items.push(item);
  }
  const isLoadRun = snapshot.metadata?.family === 'load' || Boolean(snapshot.sources?.load);
  const out = [...groups.values()];
  for (const group of out) {
    resolveGroupStatuses(group, isLoadRun);
    const runIds = [];
    const seen = new Set();
    for (const item of group.items) {
      if (item.run_id && !seen.has(item.run_id)) {
        seen.add(item.run_id);
        runIds.push(item.run_id);
      }
    }
    group.run_ids = runIds;
  }
  return out;
}

export function accountDisplay(account) {
  if (!account) return '';
  if (typeof account === 'string') return account.trim();
  if (!isRecord(account)) return '';
  const mode = String(account.mode || '').trim().toLowerCase();
  if (mode === 'none') return '不登录';
  const label = String(account.label || '').trim();
  const username = String(account.username || '').trim();
  const accountId = String(account.account_id || account.id || '').trim();
  if (label && username && label !== username) return `${label}（${username}）`;
  return label || username || accountId;
}

function sanitizeAccount(account) {
  if (!isRecord(account)) return null;
  const allowed = ['mode', 'account_id', 'id', 'label', 'username', 'platform_id', 'platform_name'];
  const cleaned = {};
  for (const key of allowed) {
    const val = account[key];
    if (val !== null && val !== undefined && val !== '') cleaned[key] = val;
  }
  return Object.keys(cleaned).length ? cleaned : null;
}

function isBlocked(group, snapshot) {
  if (group.conclusion_status === 'Blocked') return true;
  if (group.status !== 'NotRun') return false;
  for (const item of group.items) {
    const res = item.result || {};
    const detail = isRecord(res.detail) ? res.detail : {};
    if (res.status === 'Blocked' || res.category === 'blocked' || detail.execution_blocker) return true;
    if (!item.result && item.execution_blocked) return true;
  }
  return snapshot.status === 'Blocked' && group.items.every((item) => !item.result);
}

const SCRIPT_LOCATOR_CATEGORIES = new Set(['locator_not_found', 'entry_not_found', 'missing_variable']);
const EXECUTION_CATEGORIES = new Set(['timeout', 'environment', 'missing_secret', 'unauthorized_origin', 'blocked']);
export const PRODUCT_ISSUE_KINDS = new Set(['business', 'unverified', 'recording', 'historical']);

function replayIssueKind(item) {
  const result = item.result || {};
  const category = String(result.category || '').trim();
  if (SCRIPT_LOCATOR_CATEGORIES.has(category)) return 'script_locator';
  if (EXECUTION_CATEGORIES.has(category) || result.status === 'Blocked') return 'execution';
  if (!item.result) return item.execution_blocked ? 'execution' : null;
  const conclusion = observationConclusionStatus(item);
  if (conclusion === 'Unverified' && result.status === 'Pass') return 'evidence';
  if (observationVerdict(item) !== 'Fail') return null;
  const business = result.detail?.business_status === 'Fail' || category === 'assertion_failed' || Boolean(item.manual_mark);
  if (business) return item.evidence_valid ? 'business' : 'unverified';
  return item.evidence_valid || result.status !== 'Pass' ? 'execution' : 'evidence';
}

export function issueKinds(item) {
  const historical = item.historical_result || {};
  if (historical.status === 'Fail' || historical.business_status === 'Fail') return ['historical'];
  const kinds = [];
  const replayed = replayIssueKind(item);
  if (replayed) kinds.push(replayed);
  if (item.recording_result?.status === 'Fail') kinds.push('recording');
  return kinds;
}

export function caseProblems(snapshot, groups = null) {
  const found = [];
  for (const group of groups ?? logicalCases(snapshot)) {
    const failing = [];
    for (const item of group.items) {
      const kinds = issueKinds(item);
      if (!kinds.length && !item.result && snapshot.status === 'Blocked') kinds.push('execution');
      for (const kind of kinds) failing.push([item, kind]);
    }
    if (!failing.length) continue;
    const kinds = [...new Set(failing.map(([, kind]) => kind))];
    const resolved = group.final_status === 'Pass';
    const product = kinds.some((kind) => PRODUCT_ISSUE_KINDS.has(kind));
    found.push({ group, failing, kinds, resolved, product, is_product_bug: !resolved && product });
  }
  return found;
}

function repairCases(snapshot, groups) {
  return caseProblems(snapshot, groups)
    .filter((problem) => !problem.resolved && !problem.product)
    .map((problem) => ({
      case_id: problem.group.definition.id,
      title: problem.group.definition.title ?? '',
      kinds: problem.kinds,
      blocked: isBlocked(problem.group, snapshot),
      reason: [...new Set(problem.failing.map(([item]) => item.result?.reason || item.note).filter(Boolean).map(String))].join('；'),
    }));
}

function istqbConclusion(total, executed, failed, blocked, unverified, notRun) {
  if (failed > 0 && blocked > 0) return '存在失败与受阻用例';
  if (failed > 0) return '存在失败用例';
  if (blocked > 0) return '存在受阻用例';
  if (unverified > 0) return `存在 ${unverified} 条缺少独立断言证据的未验证用例`;
  if (total === 0) return '暂无用例';
  if (executed === 0) return '尚未执行';
  if (notRun > 0) return `本次已执行 ${executed}/${total} 条通过，另有 ${notRun} 条未执行`;
  return '已执行用例均通过（仅覆盖本次执行范围）';
}

export function istqbSummary(snapshot, groups = null) {
  const list = groups === null ? logicalCases(snapshot) : groups;
  const total = list.length;
  const passed = list.filter((g) => g.status === 'Pass').length;
  const failed = list.filter((g) => g.status === 'Fail').length;
  const blockedGroups = list.filter((g) => isBlocked(g, snapshot));
  const blocked = blockedGroups.length;
  const unverified = list.filter((g) => g.conclusion_status === 'Unverified').length;
  const notRun = Math.max(0, total - passed - failed - blocked - unverified);
  const executed = passed + failed + blockedGroups.filter((g) => g.items.some((item) => Boolean(item.result))).length;
  const allPassed = total > 0 && passed === total && failed === 0 && blocked === 0 && unverified === 0 && notRun === 0;
  return {
    total,
    executed,
    passed,
    failed,
    blocked,
    unverified,
    not_run: notRun + unverified,
    strictly_not_run: notRun,
    all_passed: allPassed,
    conclusion: istqbConclusion(total, executed, failed, blocked, unverified, notRun),
  };
}

function snapshotAccounts(snapshot, groups) {
  const seen = new Set();
  const accounts = [];
  const add = (candidate) => {
    const label = accountDisplay(candidate);
    if (label && !seen.has(label)) {
      seen.add(label);
      accounts.push(label);
    }
  };
  const metadata = snapshot.metadata || {};
  add(metadata.account);
  add(metadata.account_label);
  add(snapshot.sources?.execution_environment?.account);
  for (const group of groups) {
    for (const item of group.items) {
      add(item.account);
      const detail = item.result?.detail;
      if (isRecord(detail)) add(detail.account);
    }
  }
  return accounts;
}

export function evaluateSnapshotCoverage(snapshot, { root = workspace() } = {}) {
  const existing = snapshot?.coverage ?? snapshot?.metadata?.coverage;
  if (isRecord(existing) && isRecord(existing.metric_details) && isRecord(existing.evidence)) {
    return existing;
  }
  const projectId = snapshot?.project_id || snapshot?.project?.id || '';
  let inventory = snapshot?.inventory ?? snapshot?.sources?.inventory ?? null;
  if (!inventory && projectId) {
    try {
      inventory = inventoryMod.getInventory(projectId, { root });
    } catch {
      inventory = null;
    }
  }
  let requirements = snapshot?.requirements ?? snapshot?.sources?.requirements ?? null;
  if (!requirements && projectId) {
    try {
      requirements = readRequirementRecords(projects.path(projectId, root));
    } catch {
      requirements = [];
    }
  }
  const caseItems = Array.isArray(snapshot?.cases) ? snapshot.cases : [];
  const definitions = caseItems.map((item) => stripTransientDefinitionBinding(item.definition)).filter(isRecord);
  const executions = [];
  for (const item of caseItems) {
    if (!item?.result || !item?.definition?.id) continue;
    const expectedHash = resolveItemExpectedCaseHash(item, item.definition);
    const boundCaseId = String(item?.case_id ?? item.definition?.bound_case_id ?? '').trim();
    executions.push({
      ...item.result,
      case_id: item.definition.id,
      ...(expectedHash ? { expected_case_content_hash: expectedHash } : {}),
      ...(boundCaseId ? { bound_case_id: boundCaseId } : {}),
      evidence_valid: item.evidence_valid !== false,
      stale_evidence: Boolean(item.stale_evidence || item.result.stale_evidence),
    });
  }
  return evaluateCoverageEngine({
    inventory,
    scope: snapshot?.scope ?? snapshot?.sources?.scope ?? null,
    design: snapshot?.design ?? snapshot?.sources?.design ?? { cases: definitions },
    requirements,
    outOfScope: snapshot?.out_of_scope ?? snapshot?.sources?.out_of_scope ?? null,
    cases: definitions,
    executions,
    replays: snapshot?.replays ?? null,
  });
}

export function taskSummary(snapshot) {
  const groups = logicalCases(snapshot);
  const counts = {};
  for (const status of Object.keys(STATUS)) {
    counts[status] = groups.filter((g) => g.status === status).length;
  }
  const istqb = istqbSummary(snapshot, groups);
  const issues = [];
  const environments = [];
  for (const group of groups) {
    const reasons = [];
    const replayed = group.items.some((item) => Boolean(item.result && item.run_id));
    for (const item of group.items) {
      const reason = item.result?.reason || item.note;
      if (reason) reasons.push(reason);
      if (item.recording_result?.status === 'Fail') {
        reasons.push(
          '录制时已观察到断言失败，'
            + (replayed ? '原观察与后续实际回放分别保留。' : '尚未回放，原预期和实际观察保留。'),
        );
      }
      if (Array.isArray(item.environment)) environments.push(...item.environment);
    }
    if (group.status !== 'Pass' || reasons.length) {
      issues.push({
        case_id: group.definition.id,
        status: group.conclusion_status ?? group.status,
        blocked: isBlocked(group, snapshot),
        unverified: group.conclusion_status === 'Unverified',
        reason: [...new Set(reasons)].join('；'),
        run_ids: group.run_ids,
      });
    }
  }
  if (Array.isArray(snapshot.environment)) environments.push(...snapshot.environment);
  if (!environments.length) {
    const targetUrl = formatTargetUrl(
      snapshot.sources?.start_url || snapshot.project?.start_url,
      snapshot.project?.base_url,
      snapshot.project_id || snapshot.project?.id || '',
    );
    if (targetUrl) environments.push(`被测地址：${targetUrl}`);
    const engine = snapshot.metadata?.engine;
    if (engine) environments.push(`任务引擎：${String(engine)}`);
  }
  const accounts = snapshotAccounts(snapshot, groups);
  return {
    cases: groups.length,
    execution_rows: snapshot.cases.length,
    counts,
    istqb,
    total: istqb.total,
    executed: istqb.executed,
    passed: istqb.passed,
    failed: istqb.failed,
    blocked: istqb.blocked,
    unverified: istqb.unverified,
    not_run: istqb.not_run,
    conclusion: istqb.conclusion,
    accounts,
    account: accounts.join('、'),
    repair_cases: repairCases(snapshot, groups),
    issues,
    coverage: snapshot.coverage || snapshot.metadata?.coverage || null,
    run_ids: snapshot.run_ids || [],
    environment: [...new Set(environments)],
  };
}

function readResultRows(runId, root = workspace()) {
  const rows = queryRows('SELECT * FROM results WHERE run_id = ? ORDER BY id', [runId], root);
  for (const row of rows) {
    row.detail = parseJson(row.detail, {});
  }
  return rows;
}

function readProjectInfo(projectId, root = workspace()) {
  try {
    const info = projects.get(projectId, { root });
    return {
      id: info.id ?? '',
      name: info.name ?? '',
      base_url: info.base_url ?? '',
      start_url: info.start_url ?? '',
    };
  } catch {
    return { id: projectId, name: projectId, base_url: '', start_url: '' };
  }
}

function loadLoadCases(run, results, evidence) {
  const manifest = evidence.manifest;
  const cases = [];
  const observed = new Map();
  for (const row of results) {
    if (row.prerequisite) continue;
    const detail = row.detail || {};
    const iter = detail.load_iteration ?? null;
    observed.set(`${row.case_id}\0${String(iter)}`, [row.case_id, iter, row]);
  }
  const rounds = manifest.load?.iterations;
  const entries = [];
  if (rounds !== null && rounds !== undefined) {
    for (let i = 1; i <= rounds; i += 1) {
      for (const identity of manifest.selected) entries.push([identity, i]);
    }
  } else {
    const sorted = [...observed.values()].sort((a, b) => (a[1] || 0) - (b[1] || 0) || a[0].localeCompare(b[0]));
    for (const [identity, iter] of sorted) entries.push([identity, iter]);
  }
  for (const [identity, iteration] of entries) {
    const found = observed.get(`${identity}\0${String(iteration)}`);
    const result = found ? found[2] : null;
    cases.push({
      definition: manifest.cases[identity],
      result,
      run_id: run.id,
      evidence_valid: Boolean(result && evidence.result(result)),
      note: result ? '' : `压测第 ${iteration} 次迭代没有此用例的实际结果；${run.status}`,
    });
  }
  return cases;
}

function replaySnapshotCases(run, results, root = workspace()) {
  const notes = [];
  const stamps = new Map();
  let evidence = null;
  let manifest;
  try {
    evidence = new executionInputs.ReplayEvidence(run, {
      observeInputs: (file) => taskState.observeStamp(stamps, file),
      root,
    });
    manifest = evidence.manifest;
  } catch {
    evidence = null;
    manifest = { selected: parseJson(run.case_ids, []), cases: {}, sources: {} };
    notes.push('冻结输入或来源证据不可用；只列本次选择与保留结果，不用当前项目定义替代历史输入。');
  }
  const envInfo = isRecord(manifest.environment) ? manifest.environment : {};
  const envName = envInfo.name || run.environment_name || envInfo.id || run.environment_id || '';
  let runAccount = sanitizeAccount(manifest.account);
  if (!runAccount && (run.account_id || run.account_label)) {
    runAccount = sanitizeAccount({ account_id: run.account_id, label: run.account_label });
  }
  const sources = {
    ...(manifest.sources || {}),
    execution_environment: {
      environment_name: envName,
      environment_id: envInfo.id || run.environment_id || '',
      base_url: manifest.config?.base_url,
      engine: manifest.engine?.adapter,
      ...(manifest.engine?.node ? { node: manifest.engine.node } : {}),
      ...(manifest.engine?.python ? { python: manifest.engine.python } : {}),
      ...(runAccount ? { account: runAccount } : {}),
    },
  };
  const reqMap = resolveRequirementModuleMap(run.project_id, root);
  let cases;
  if (evidence && run.family === 'load') {
    cases = loadLoadCases(run, results, evidence);
    sources.load = manifest.load;
    notes.push('压测逐次保留全部目标执行，较早失败不会被后续成功覆盖；前置用例不计为压测目标。');
  } else {
    const byCase = new Map();
    for (const row of results) {
      if (!row.prerequisite) byCase.set(row.case_id, { ...row, run_trigger: run.trigger });
    }
    cases = [];
    for (const identity of manifest.selected) {
      const res = byCase.get(identity) ?? null;
      const definition = manifest.cases[identity] ?? { id: identity, title: res ? res.case_title : identity };
      const resolvedMod = inferModuleFromRequirements(definition, reqMap);
      cases.push({
        definition,
        result: res,
        run_id: run.id,
        evidence_valid: Boolean(evidence && res && evidence.result(res)),
        note: res ? '' : `任务结束时没有此用例的实际结果；${run.reason || run.status}`,
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
      });
    }
  }
  for (const row of results) {
    if (row.prerequisite) row.evidence_valid = Boolean(evidence?.result(row));
  }
  if (evidence && !taskState.stampsUnchanged(stamps.values())) {
    notes.push('采集报告期间冻结输入或来源证据发生变化，本次无法确认执行证据。');
    for (const item of cases) item.evidence_valid = false;
    for (const row of results) {
      if (row.prerequisite) row.evidence_valid = false;
    }
  }
  return [cases, sources, notes];
}

export function _file_matches(file, reference) {
  if ('size' in reference && statSync(file).size !== reference.size) return false;
  return createHash('sha256').update(readFileSync(file)).digest('hex') === reference.sha256;
}

export function runSnapshot(run, { root = workspace() } = {}) {
  const results = readResultRows(run.id, root);
  const [cases, sources, notes] = replaySnapshotCases(run, results, root);
  const projectInfo = readProjectInfo(run.project_id, root);
  const execEnv = { ...(sources.execution_environment || {}) };
  const caseStartUrl = cases
    .map((item) => item.definition?.extensions?.automation?.start_url)
    .find((url) => typeof url === 'string' && /^https?:\/\//i.test(url.trim()));
  const targetUrl = formatTargetUrl(
    caseStartUrl || sources.start_url || projectInfo.start_url,
    execEnv.base_url || projectInfo.base_url,
    run.project_id,
  );
  if (targetUrl) execEnv.base_url = targetUrl;
  const labels = {
    environment_name: '环境',
    base_url: '被测地址',
    engine: '任务引擎',
    node: 'Node.js',
    python: 'Python',
    runtime_version: '运行时版本',
  };
  const environment = [];
  for (const [key, value] of Object.entries(execEnv)) {
    if (key in labels && value) environment.push(`${labels[key]}：${String(value)}`);
  }
  let runAccount = sanitizeAccount(execEnv.account);
  if (!runAccount && (run.account_id || run.account_label)) {
    runAccount = sanitizeAccount({ account_id: run.account_id, label: run.account_label });
  }
  const evDirRef = storeDataRef(join(localPath(root), 'runs', run.id), root);
  for (const item of cases) {
    item.environment = environment;
    item.evidence_directory = evDirRef;
    const detail = item.result?.detail;
    const caseAccount = sanitizeAccount(isRecord(detail) ? detail.account : null) || runAccount;
    if (caseAccount) item.account = caseAccount;
  }
  const metaKeys = [
    'id', 'family', 'engine', 'trigger', 'task_id', 'created_at', 'started_at',
    'finished_at', 'reason', 'total', 'done', 'input_hash', 'input_manifest',
    'environment_id', 'environment_name', 'account_id', 'account_label',
  ];
  const metadata = {};
  const requiredKeys = new Set([
    'id', 'family', 'engine', 'trigger', 'task_id', 'created_at', 'started_at',
    'finished_at', 'reason', 'total', 'done', 'input_hash', 'input_manifest',
  ]);
  for (const key of metaKeys) {
    if (key in run || requiredKeys.has(key)) metadata[key] = run[key];
  }
  if (execEnv.environment_name && !metadata.environment_name) metadata.environment_name = execEnv.environment_name;
  if (execEnv.environment_id && !metadata.environment_id) metadata.environment_id = execEnv.environment_id;
  if (runAccount) {
    metadata.account = runAccount;
    if (!metadata.account_label) metadata.account_label = accountDisplay(runAccount);
  }
  if (metadata.input_manifest) {
    try {
      metadata.input_manifest = storeDataRef(metadata.input_manifest, root);
    } catch {
      // Missing legacy mappings remain provenance.
    }
  }
  return {
    schema: 1,
    kind: 'run',
    task_id: run.id,
    project_id: run.project_id,
    project: projectInfo,
    title: '本次测试任务',
    status: run.status,
    session_id: run.session_id || '',
    run_ids: [run.id],
    cases,
    results,
    sources,
    notes,
    environment,
    metadata,
  };
}

export function recordingIdentity(projectId, recording, cases) {
  return executionInputs.contentHash({
    project_id: projectId,
    started_at: recording.started_at,
    session_id: recording.session_id,
    rand: recording.rand,
    cases: cases.map((c) => c.id),
  });
}

export function recordingSnapshot(projectId, recording, cases, { root = workspace() } = {}) {
  const identity = recordingIdentity(projectId, recording, cases);
  const reqMap = resolveRequirementModuleMap(projectId, root);
  return {
    schema: 1,
    kind: 'recording',
    task_id: identity,
    project_id: projectId,
    project: readProjectInfo(projectId, root),
    title: '本次录制候选与观察结果',
    status: 'Unverified',
    session_id: recording.session_id || '',
    run_ids: [],
    cases: cases.map((c) => {
      const resolvedMod = inferModuleFromRequirements(c, reqMap);
      return {
        definition: structuredClone(c),
        result: null,
        evidence_valid: false,
        ...(resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {}),
        recording_result: c.extensions?.recording_result || {
          status: 'Unverified',
          reason: '录制候选尚未回放，未证明可复用',
        },
      };
    }),
    results: [],
    sources: Object.fromEntries(['started_at', 'start_url', 'workflow_binding', 'operations'].map((k) => [k, recording[k] ?? null])),
    notes: ['这是本次录制候选的定义快照，尚未回放，不等于已入库的可复用案例。录制中的断言观察单独保留，不借用其他任务的最近结果。'],
    metadata: { started_at: recording.started_at ?? null, case_ids: cases.map((c) => c.id) },
  };
}

export function _missing_cases(context, runId) {
  const materialized = context.materialization || {};
  const definitions = Object.fromEntries((materialized.cases || []).map((c) => [c.id, c]));
  const old = Object.fromEntries((context.summary?.results || []).map((r) => [r.case_id, r]));
  return (materialized.case_ids || []).map((identity) => ({
    definition: definitions[identity] || { id: identity, title: identity },
    result: null,
    run_id: runId,
    evidence_valid: false,
    evidence_deleted: true,
    historical_result: old[identity] ?? null,
    note: '关联运行或执行证据已删除，历史摘要不能作为当前通过证据。',
  }));
}

export function _unexecuted(documents, covered) {
  const materialized = documents['materialization.json'] || {};
  const cases = Object.fromEntries((materialized.cases || []).map((c) => [c.id, c]));
  const rows = (materialized.case_ids || [])
    .filter((identity) => !covered.has(identity))
    .map((identity) => ({
      definition: cases[identity] || { id: identity, title: identity },
      result: null,
      evidence_valid: false,
    }));
  for (const scenario of documents['scenarios.json'] || []) {
    if (!materialized.bindings?.[scenario.id]) {
      rows.push({
        definition: { id: scenario.id, title: scenario.title, kind: 'scenario' },
        result: null,
        evidence_valid: false,
        note: '设计场景尚未关联可执行用例。',
        scenario_ids: [scenario.id],
      });
    }
  }
  return rows;
}

function candidateDeliveryItem(candMeta, { root = workspace(), reqModuleMap = new Map() } = {}) {
  const found = candidatePublication.getCandidateCase(candMeta.candidate_id, candMeta.case_id, { root });
  const caseObj = found.case_obj;
  const resolvedMod = inferModuleFromRequirements(caseObj, reqModuleMap);
  const modExtra = resolvedMod && resolvedMod !== '未分组' ? { resolved_module: resolvedMod } : {};
  if (found.last_run_id) {
    const resRow = one(
      'SELECT * FROM results WHERE run_id = ? AND case_id = ? ORDER BY id DESC LIMIT 1',
      [found.last_run_id, candMeta.case_id],
      root,
    );
    if (resRow) {
      const runRow = one('SELECT * FROM runs WHERE id = ?', [resRow.run_id], root);
      const valid = Boolean(runRow && executionInputs.resultEvidence(runRow, resRow, caseObj, { root }));
      return {
        definition: caseObj,
        result: { ...resRow, run_trigger: runRow?.trigger ?? '', detail: parseJson(resRow.detail, {}) },
        run_id: resRow.run_id,
        evidence_valid: valid,
        ...modExtra,
        ...(caseObj.extensions?.recording_result ? { recording_result: caseObj.extensions.recording_result } : {}),
        note: found.unpublished_reason || (valid ? '' : '执行证据不足或未通过冷启验真'),
      };
    }
  }
  const fallbackReason = found.unpublished_reason || '尚未通过冷启验真';
  return {
    definition: caseObj,
    result: null,
    run_id: found.last_run_id || '',
    evidence_valid: false,
    ...modExtra,
    note: fallbackReason,
    ...(found.unpublished_reason ? { recording_result: { status: 'Fail', reason: found.unpublished_reason } } : {}),
  };
}

function overallProjectStatus(cases) {
  let hasBlocked = false;
  let hasPass = false;
  for (const item of cases) {
    const c = observationConclusionStatus(item);
    if (c === 'Fail') return 'Fail';
    if (c === 'Blocked') hasBlocked = true;
    if (c === 'Pass') hasPass = true;
  }
  if (hasBlocked) return 'Blocked';
  return hasPass ? 'Pass' : 'Unverified';
}

export function projectDeliverySnapshot(projectId, {
  checklist = null,
  includeCandidates = true,
  verificationRunIds = [],
  coverageReason = '',
  blocker = null,
  root = workspace(),
} = {}) {
  const projectInfo = readProjectInfo(projectId, root);
  const reqModuleMap = resolveRequirementModuleMap(projectId, root);
  const ids = checklist ? new Set(checklist.items.map((item) => item.done).filter(Boolean)) : null;
  const definitions = projects.cases(projectId, { root }).filter((c) => !ids || ids.has(c.id));
  const latest = latestPublishedResults(projectId, definitions, root, { runIds: ids ? verificationRunIds : null });
  const cases = [];
  const runIds = new Set(Array.isArray(verificationRunIds) ? verificationRunIds.filter(Boolean) : []);
  for (const c of definitions) {
    const item = currentCaseItem(projectId, c, latest[c.id] ?? null, { root, reqModuleMap });
    cases.push(item);
    if (item.run_id) runIds.add(item.run_id);
  }
  if (includeCandidates) {
    for (const candMeta of candidatePublication.listUnpublished({ projectIds: [projectId], root })) {
      if (ids && !ids.has(candMeta.case_id)) continue;
      const item = candidateDeliveryItem(candMeta, { root, reqModuleMap });
      cases.push(item);
      if (item.run_id) runIds.add(item.run_id);
    }
  }
  const targetUrl = formatTargetUrl(projectInfo.start_url, projectInfo.base_url, projectId);
  const environment = targetUrl ? [`被测地址：${targetUrl}`] : [];
  const loginId = projects.auth(projectId, root)?.ui_case;
  const account = loginAccount(loginId ? definitions.find((c) => c.id === loginId) : null);
  const summaryRows = cases.map((item) => item.result).filter(Boolean);
  const times = summaryRows.map((r) => r.started_at).filter(Boolean).sort();
  return {
    schema: 1,
    kind: 'project',
    task_id: `project-${projectId}`,
    project_id: projectId,
    project: projectInfo,
    title: `${projectInfo.name || projectId} 测试报告`,
    status: overallProjectStatus(cases),
    run_ids: [...runIds],
    cases,
    results: summaryRows,
    environment,
    notes: [
      ...(checklist
        ? [
            `本次清单共 ${checklist.items.length} 项，已提交 ${checklist.items.filter((i) => i.done).length} 项。`,
            ...checklist.items.filter((i) => !i.done).map((i) => `未提交：${i.title}`),
          ]
        : []),
      '通过冷启验真且具备独立断言证据的用例已入正式用例库；缺少断言证据的通过记录标记为未验证。',
    ],
    crud: { modules: crudCoverage(cases.map((item) => item.definition)), reason: String(coverageReason || '').trim() },
    ...(isRecord(blocker) ? { blocker: { category: String(blocker.category || ''), reason: String(blocker.reason || '') } } : {}),
    metadata: {
      created_at: times[0] ?? null,
      finished_at: times[times.length - 1] ?? null,
      case_ids: cases.map((item) => item.definition.id),
      ...(account ? { account_label: account } : {}),
    },
  };
}

export const result_status = resultStatus;
export const current_case_item = currentCaseItem;
export const case_verdict = caseVerdict;
export const observation_verdict = observationVerdict;
export const logical_cases = logicalCases;
export const account_display = accountDisplay;
export const istqb_summary = istqbSummary;
export const task_summary = taskSummary;
export const run_snapshot = runSnapshot;
export const recording_identity = recordingIdentity;
export const recording_snapshot = recordingSnapshot;
