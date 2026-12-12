// Map cases, execution results, assertion verification flags, and cold-replay results to obligations.
// CRITICAL RULE: Failed cases count as executed & covered in execution/coverage metrics, NEVER in pass rate.
// Blocked, unverified, and unknown-scope items are tracked separately.

const PLACEHOLDER_TEXT = /^(?:待确认|待补充|tbd|todo|none|n\/a|-+|—+)$/i;

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').trim();
}

function toStringList(raw) {
  if (typeof raw === 'string') {
    const text = cleanText(raw);
    return text ? [text] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const text = cleanText(item);
    if (text) out.push(text);
  }
  return out;
}

export function normalizeExecutionStatus(raw) {
  const text = cleanText(raw).toLowerCase();
  if (!text) return 'not_run';
  if (/^(?:pass|passed|ok|success|通过|成功)$/.test(text)) return 'pass';
  if (/^(?:fail|failed|error|failure|失败|异常)$/.test(text)) return 'fail';
  if (/^(?:blocked|block|permission_denied|forbidden|unauthorized|阻塞|无权限|受阻)$/.test(text)) return 'blocked';
  if (/^(?:unverified|missing_evidence|pending_verification|未验证|待验证|证据缺失)$/.test(text)) return 'unverified';
  if (/^(?:not_run|notrun|pending|skipped|unexecuted|未执行|跳过)$/.test(text)) return 'not_run';
  if (/fail|失败/.test(text)) return 'fail';
  if (/block|阻塞|无权限/.test(text)) return 'blocked';
  if (/pass|通过/.test(text)) return 'pass';
  return 'unverified';
}

export function isExecutedStatus(status) {
  return status === 'pass' || status === 'fail';
}

function indexByCaseId(source) {
  const map = new Map();
  if (!source) return map;
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) map.set(String(k), v);
    return map;
  }
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!isRecord(item)) continue;
      const cid = cleanText(item.case_id ?? item.id);
      if (cid) map.set(cid, item);
    }
    return map;
  }
  if (isRecord(source)) {
    for (const [k, v] of Object.entries(source)) {
      map.set(String(k), typeof v === 'string' ? { status: v } : v);
    }
  }
  return map;
}

function hasCaseAssertions(caseItem, execResult) {
  if (Array.isArray(caseItem?.assertions) && caseItem.assertions.length > 0) return true;
  if (isRecord(caseItem?.assertions) && Object.keys(caseItem.assertions).length > 0) return true;
  const auto = caseItem?.extensions?.automation;
  if (Array.isArray(auto?.assertions) && auto.assertions.length > 0) return true;
  if (Array.isArray(auto?.actions) && auto.actions.some((s) => Boolean(s?.assertion))) return true;
  if (Array.isArray(execResult?.detail?.assertions) && execResult.detail.assertions.length > 0) return true;
  const expected = caseItem?.expected;
  if (Array.isArray(expected)) {
    return expected.some((line) => {
      const text = cleanText(line);
      return Boolean(text) && !PLACEHOLDER_TEXT.test(text);
    });
  }
  const expText = cleanText(expected);
  return Boolean(expText) && !PLACEHOLDER_TEXT.test(expText);
}

export function evaluateAssertionVerification(caseItem, execResult, executionStatus) {
  if (typeof execResult?.assertion_verified === 'boolean') {
    return execResult.assertion_verified;
  }
  if (typeof caseItem?.assertion_verified === 'boolean') {
    return caseItem.assertion_verified;
  }
  if (!isExecutedStatus(executionStatus)) return false;
  if (execResult?.evidence_valid === false) return false;
  return hasCaseAssertions(caseItem, execResult);
}

export function evaluateReplayEvidence(caseItem, replayResult, execResult) {
  const automatable = caseItem?.automatable !== false && caseItem?.manual_only !== true;
  if (!automatable) {
    return { automatable: false, replay_status: 'not_automatable', replay_verified: false };
  }
  const replay = replayResult ?? caseItem?.replay ?? execResult?.replay ?? null;
  if (!replay) {
    return { automatable: true, replay_status: 'not_replayed', replay_verified: false };
  }
  if (replay === true || replay?.verified === true || replay?.cold_replay_passed === true) {
    return { automatable: true, replay_status: 'verified', replay_verified: true };
  }
  const status = normalizeExecutionStatus(typeof replay === 'string' ? replay : replay.status);
  if (status === 'pass') {
    return { automatable: true, replay_status: 'verified', replay_verified: true };
  }
  if (status === 'fail') {
    return { automatable: true, replay_status: 'failed', replay_verified: false };
  }
  return { automatable: true, replay_status: 'not_replayed', replay_verified: false };
}

function summarizeText(value) {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean).join('; ');
  if (isRecord(value)) return JSON.stringify(value);
  return cleanText(value);
}

function resolveExecutionStatus(caseItem, execResult) {
  const rawStatus = execResult?.status ?? caseItem?.execution_status ?? caseItem?.status ?? '';
  let status = normalizeExecutionStatus(rawStatus);
  if (status === 'pass' && execResult?.evidence_valid === false) {
    status = 'unverified';
  }
  return status;
}

function addToIndex(indexMap, key, value) {
  if (!key) return;
  if (!indexMap.has(key)) indexMap.set(key, []);
  indexMap.get(key).push(value);
}

function computePassRate(passed, failed) {
  const judged = passed + failed;
  return {
    rate: judged > 0 ? Number((passed / judged).toFixed(4)) : null,
    passed,
    failed,
    judged,
  };
}

function collectKnownIds(obligations) {
  const features = new Set((obligations?.features || []).map((f) => f.feature_id));
  const scenarios = new Set((obligations?.scenarios || []).map((s) => s.scenario_id));
  return { features, scenarios };
}

export function collectEvidence({ cases = [], executions = null, replays = null, obligations = null } = {}) {
  const execMap = indexByCaseId(executions);
  const replayMap = indexByCaseId(replays);
  const known = collectKnownIds(obligations);

  const caseEvidence = [];
  const byCaseId = new Map();
  const byScenarioId = new Map();
  const byFeatureId = new Map();
  const byBoundaryId = new Map();
  const byEquivalenceId = new Map();
  const byRequirementId = new Map();

  const buckets = {
    executed: [],
    passed: [],
    failed: [],
    blocked: [],
    unverified: [],
    not_run: [],
    assertion_verified: [],
    assertionless: [],
    automatable: [],
    replay_verified: [],
    unknown_scope: [],
  };

  for (let i = 0; i < (Array.isArray(cases) ? cases.length : 0); i += 1) {
    const item = cases[i];
    if (!isRecord(item)) continue;
    const caseId = cleanText(item.id ?? item.case_id) || `TC-${String(i + 1).padStart(3, '0')}`;
    const execResult = execMap.get(caseId) || null;
    const replayResult = replayMap.get(caseId) || null;
    const execStatus = resolveExecutionStatus(item, execResult);
    const executed = isExecutedStatus(execStatus);
    const passed = execStatus === 'pass';
    const failed = execStatus === 'fail';
    const blocked = execStatus === 'blocked';
    const unverified = execStatus === 'unverified';
    const hasAssertions = hasCaseAssertions(item, execResult);
    const assertionVerified = evaluateAssertionVerification(item, execResult, execStatus);
    const replayEval = evaluateReplayEvidence(item, replayResult, execResult);

    const scenarioIds = toStringList(item.covers ?? item.scenarios ?? item.scenario ?? item.scenario_id);
    const featureId = cleanText(item.feature_id);
    const boundaryIds = toStringList(item.boundary_ids ?? item.boundary_id);
    const equivalenceIds = toStringList(item.equivalence_ids ?? item.equivalence_id);
    const requirementIds = toStringList(item.requirement_ids ?? item.requirement_id);
    const reason = cleanText(execResult?.blocked_reason ?? execResult?.reason ?? item.reason);

    const record = {
      case_id: caseId,
      title: cleanText(item.title) || caseId,
      feature_id: featureId,
      scenario_ids: scenarioIds,
      boundary_ids: boundaryIds,
      equivalence_ids: equivalenceIds,
      requirement_ids: requirementIds,
      method: cleanText(item.method ?? item.design_method),
      input: summarizeText(item.input ?? item.inputs ?? item.test_data),
      expected: summarizeText(item.expected),
      execution_status: execStatus,
      executed,
      passed,
      failed,
      blocked,
      unverified,
      has_assertions: hasAssertions,
      assertion_verified: assertionVerified,
      automatable: replayEval.automatable,
      replay_status: replayEval.replay_status,
      replay_verified: replayEval.replay_verified,
      out_of_scope: Boolean(item.out_of_scope),
      reason,
    };

    caseEvidence.push(record);
    byCaseId.set(caseId, record);
    addToIndex(byFeatureId, featureId, record);
    for (const sid of scenarioIds) addToIndex(byScenarioId, sid, record);
    for (const bid of boundaryIds) addToIndex(byBoundaryId, bid, record);
    for (const eqId of equivalenceIds) addToIndex(byEquivalenceId, eqId, record);
    for (const reqId of requirementIds) addToIndex(byRequirementId, reqId, record);

    if (executed) buckets.executed.push(record);
    if (passed) buckets.passed.push(record);
    if (failed) buckets.failed.push(record);
    if (blocked) buckets.blocked.push(record);
    if (unverified) buckets.unverified.push(record);
    if (execStatus === 'not_run') buckets.not_run.push(record);
    if (executed && assertionVerified) buckets.assertion_verified.push(record);
    if (executed && !assertionVerified) buckets.assertionless.push(record);
    if (replayEval.automatable) buckets.automatable.push(record);
    if (replayEval.replay_verified) buckets.replay_verified.push(record);

    if (obligations && !record.out_of_scope) {
      const mapsToKnownScenario = scenarioIds.some((sid) => known.scenarios.has(sid));
      const mapsToKnownFeature = Boolean(featureId) && known.features.has(featureId);
      if (!mapsToKnownScenario && !mapsToKnownFeature) {
        buckets.unknown_scope.push({
          kind: 'unmapped_case',
          case_id: caseId,
          label: `${caseId}(${record.title})`,
          reason: '用例未关联到已登记的功能点或场景义务',
        });
      }
    }
  }

  return {
    cases: caseEvidence,
    byCaseId,
    byScenarioId,
    byFeatureId,
    byBoundaryId,
    byEquivalenceId,
    byRequirementId,
    buckets,
    pass_rate: computePassRate(buckets.passed.length, buckets.failed.length),
  };
}
