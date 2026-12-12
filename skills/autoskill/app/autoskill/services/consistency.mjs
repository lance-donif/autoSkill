import { isRecord } from '../files.mjs';

function toTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, idx) => deepEqual(item, right[idx]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => key in right && deepEqual(left[key], right[key]));
  }
  return false;
}

function evaluateEventualConsistency(rule, observations) {
  const violations = [];
  const sourceState = isRecord(observations?.source) ? observations.source : {};
  const targetState = isRecord(observations?.target) ? observations.target : {};
  const fields = Array.isArray(rule.compare_fields) && rule.compare_fields.length > 0
    ? rule.compare_fields
    : Object.keys(sourceState);
  const maxLagMs = Number.isFinite(rule.max_lag_ms) ? rule.max_lag_ms : Number.POSITIVE_INFINITY;

  const sourceTs = toTimestampMs(observations?.source_timestamp);
  const targetTs = toTimestampMs(observations?.target_timestamp);
  const lagMs = sourceTs !== null && targetTs !== null ? Math.max(0, targetTs - sourceTs) : null;

  if (lagMs !== null && lagMs > maxLagMs) {
    violations.push({
      code: 'CONVERGENCE_LAG_EXCEEDED',
      message: `Convergence lag ${lagMs}ms exceeded max_lag_ms ${maxLagMs}ms`,
      expected: maxLagMs,
      actual: lagMs,
    });
  }

  for (const field of fields) {
    if (!deepEqual(sourceState[field], targetState[field])) {
      violations.push({
        code: 'STATE_DIVERGENCE',
        field,
        message: `Field "${field}" diverged between ${rule.source_service ?? 'source'} and ${rule.target_service ?? 'target'}`,
        expected: sourceState[field],
        actual: targetState[field],
      });
    }
  }

  return {
    rule_id: rule.rule_id ?? 'eventual_consistency',
    kind: 'eventual_consistency',
    passed: violations.length === 0,
    lag_ms: lagMs,
    violations,
  };
}

function evaluateIdempotency(rule, observations) {
  const violations = [];
  const attempts = Array.isArray(observations?.attempts) ? observations.attempts : [];
  if (attempts.length < 2) {
    violations.push({
      code: 'INSUFFICIENT_REPLAY_ATTEMPTS',
      message: 'Idempotency check requires at least 2 delivery/request attempts',
      expected: '>= 2',
      actual: attempts.length,
    });
    return {
      rule_id: rule.rule_id ?? 'idempotency',
      kind: 'idempotency',
      passed: false,
      violations,
    };
  }

  const sideEffectCount = observations?.side_effect_count;
  const expectedSideEffects = Number.isInteger(rule.expected_side_effects) ? rule.expected_side_effects : 1;
  if (sideEffectCount !== undefined && sideEffectCount !== expectedSideEffects) {
    violations.push({
      code: 'DUPLICATE_SIDE_EFFECT',
      message: `Expected ${expectedSideEffects} side effect(s) across ${attempts.length} replays, observed ${sideEffectCount}`,
      expected: expectedSideEffects,
      actual: sideEffectCount,
    });
  }

  const first = attempts[0];
  for (let i = 1; i < attempts.length; i += 1) {
    const current = attempts[i];
    if (rule.require_same_status !== false && first.status !== current.status) {
      violations.push({
        code: 'INCONSISTENT_REPLAY_STATUS',
        message: `Attempt ${i + 1} status (${current.status}) differed from attempt 1 (${first.status})`,
        expected: first.status,
        actual: current.status,
      });
    }
    if (rule.require_same_result === true && !deepEqual(first.result, current.result)) {
      violations.push({
        code: 'INCONSISTENT_REPLAY_RESULT',
        message: `Attempt ${i + 1} result differed from attempt 1`,
        expected: first.result,
        actual: current.result,
      });
    }
  }

  return {
    rule_id: rule.rule_id ?? 'idempotency',
    kind: 'idempotency',
    passed: violations.length === 0,
    violations,
  };
}

function evaluateSagaRollback(rule, observations) {
  const violations = [];
  const completedSteps = Array.isArray(observations?.completed_steps) ? observations.completed_steps : [];
  const compensations = Array.isArray(observations?.compensations) ? observations.compensations : [];
  const expectedOrder = [...completedSteps].reverse();

  const executedNames = compensations
    .filter((entry) => (isRecord(entry) ? entry.status === 'completed' || entry.status === 'ok' : typeof entry === 'string'))
    .map((entry) => (isRecord(entry) ? entry.step_id : entry));

  for (const stepId of expectedOrder) {
    if (!executedNames.includes(stepId)) {
      violations.push({
        code: 'MISSING_COMPENSATION',
        field: stepId,
        message: `Completed step "${stepId}" was not compensated during saga rollback`,
        expected: 'completed compensation',
        actual: 'missing',
      });
    }
  }

  if (rule.enforce_reverse_order !== false && executedNames.length === expectedOrder.length) {
    const orderMatches = expectedOrder.every((stepId, idx) => executedNames[idx] === stepId);
    if (!orderMatches) {
      violations.push({
        code: 'COMPENSATION_ORDER_MISMATCH',
        message: `Compensations executed out of reverse order: expected [${expectedOrder.join(', ')}], got [${executedNames.join(', ')}]`,
        expected: expectedOrder,
        actual: executedNames,
      });
    }
  }

  if (rule.expected_final_state !== undefined && !deepEqual(observations?.final_state, rule.expected_final_state)) {
    violations.push({
      code: 'FINAL_STATE_MISMATCH',
      message: 'Final state after saga rollback did not match expected clean state',
      expected: rule.expected_final_state,
      actual: observations?.final_state,
    });
  }

  return {
    rule_id: rule.rule_id ?? 'saga_rollback',
    kind: 'saga_rollback',
    passed: violations.length === 0,
    violations,
  };
}

export function evaluateConsistencyChecks(rules, observationsByRule = {}) {
  const ruleList = Array.isArray(rules) ? rules : [];
  const results = [];

  for (let i = 0; i < ruleList.length; i += 1) {
    const rule = isRecord(ruleList[i]) ? ruleList[i] : {};
    const ruleId = rule.rule_id ?? `rule_${i + 1}`;
    const obs = Array.isArray(observationsByRule)
      ? observationsByRule[i]
      : isRecord(observationsByRule) && ruleId in observationsByRule
        ? observationsByRule[ruleId]
        : observationsByRule;

    if (rule.kind === 'idempotency') {
      results.push(evaluateIdempotency({ ...rule, rule_id: ruleId }, obs));
    } else if (rule.kind === 'saga_rollback' || rule.kind === 'compensation') {
      results.push(evaluateSagaRollback({ ...rule, rule_id: ruleId }, obs));
    } else {
      results.push(evaluateEventualConsistency({ ...rule, rule_id: ruleId }, obs));
    }
  }

  const passedCount = results.filter((item) => item.passed).length;
  return {
    passed: passedCount === results.length,
    total: results.length,
    passed_count: passedCount,
    failed_count: results.length - passedCount,
    results,
  };
}

export function buildSagaCheckpoints(sagaDefinition) {
  if (!isRecord(sagaDefinition)) {
    throw new TypeError('sagaDefinition must be an object');
  }
  const sagaId = typeof sagaDefinition.saga_id === 'string' && sagaDefinition.saga_id.trim()
    ? sagaDefinition.saga_id.trim()
    : 'saga-default';
  const name = typeof sagaDefinition.name === 'string' && sagaDefinition.name.trim()
    ? sagaDefinition.name.trim()
    : sagaId;
  const rawSteps = Array.isArray(sagaDefinition.steps) ? sagaDefinition.steps : [];

  const steps = rawSteps.map((step, index) => ({
    step_id: typeof step?.step_id === 'string' && step.step_id.trim() ? step.step_id.trim() : `step_${index + 1}`,
    service_id: typeof step?.service_id === 'string' ? step.service_id.trim() : '',
    action: typeof step?.action === 'string' ? step.action.trim() : '',
    compensation: typeof step?.compensation === 'string' ? step.compensation.trim() : '',
    verify_forward: step?.verify_forward ?? null,
    verify_rollback: step?.verify_rollback ?? null,
    timeout_ms: Number.isFinite(step?.timeout_ms) ? step.timeout_ms : 5000,
  }));

  const forwardCheckpoints = steps.map((step, index) => ({
    order: index + 1,
    step_id: step.step_id,
    service_id: step.service_id,
    action: step.action,
    timeout_ms: step.timeout_ms,
    assertion: step.verify_forward ?? `State committed in ${step.service_id || step.step_id}`,
  }));

  const rollbackMatrix = steps.map((failedStep, failIndex) => {
    const compensations = steps
      .slice(0, failIndex)
      .reverse()
      .map((prevStep, compIdx) => ({
        order: compIdx + 1,
        step_id: prevStep.step_id,
        service_id: prevStep.service_id,
        compensation: prevStep.compensation || `compensate_${prevStep.step_id}`,
        assertion: prevStep.verify_rollback ?? `Side effects reverted in ${prevStep.service_id || prevStep.step_id}`,
      }));

    return {
      failure_at_step: failedStep.step_id,
      failure_service: failedStep.service_id,
      expected_compensations: compensations,
      clean_state_assertion: `All ${compensations.length} prior step(s) rolled back cleanly after ${failedStep.step_id} fails`,
    };
  });

  const idempotencyProbes = steps.map((step) => ({
    step_id: step.step_id,
    service_id: step.service_id,
    forward_replay: { action: step.action, replay_count: 2, expected_side_effects: 1 },
    compensation_replay: {
      action: step.compensation || `compensate_${step.step_id}`,
      replay_count: 2,
      expected_side_effects: 1,
    },
  }));

  return {
    saga_id: sagaId,
    name,
    step_count: steps.length,
    forward_checkpoints: forwardCheckpoints,
    rollback_matrix: rollbackMatrix,
    idempotency_probes: idempotencyProbes,
  };
}
