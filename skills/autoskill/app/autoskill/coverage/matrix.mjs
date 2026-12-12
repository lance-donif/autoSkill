// Full traceability matrix builder and 8-metric coverage engine.
// Traceability chain: source -> feature_id -> scenario_id -> method -> input -> expected -> case_id -> execution -> assertion_verified -> replay -> status

function ratio(numerator, denominator) {
  if (!denominator || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

function metricEntry(numerator, denominator) {
  return {
    rate: ratio(numerator, denominator),
    numerator,
    denominator,
  };
}

function deriveRowStatus(scenario, caseEv) {
  if (scenario.out_of_scope) return 'out_of_scope';
  if (!scenario.designed) return 'missing_scenario';
  if (!caseEv) return 'missing_case';
  if (caseEv.passed) return 'covered_pass';
  if (caseEv.failed) return 'covered_fail';
  if (caseEv.blocked) return 'blocked';
  if (caseEv.unverified) return 'unverified';
  return 'not_run';
}

function buildMatrixRows(obligations, evidence) {
  const rows = [];
  for (const sc of obligations.scenarios) {
    const linked = evidence.byScenarioId.get(sc.scenario_id) || [];
    if (linked.length === 0) {
      rows.push({
        source: sc.source,
        feature_id: sc.feature_id,
        feature_name: sc.feature_name,
        scenario_id: sc.scenario_id,
        scenario_name: sc.name,
        scenario_type: sc.scenario_type,
        method: sc.method || 'functional',
        input: sc.input || '',
        expected: sc.expected || '',
        case_id: null,
        execution: sc.designed ? 'not_run' : 'undesigned',
        assertion_verified: false,
        replay: 'not_replayed',
        status: deriveRowStatus(sc, null),
        out_of_scope: sc.out_of_scope,
        out_of_scope_reason: sc.out_of_scope_reason,
      });
      continue;
    }
    for (const caseEv of linked) {
      rows.push({
        source: sc.source,
        feature_id: sc.feature_id,
        feature_name: sc.feature_name,
        scenario_id: sc.scenario_id,
        scenario_name: sc.name,
        scenario_type: sc.scenario_type,
        method: caseEv.method || sc.method || 'functional',
        input: caseEv.input || sc.input || '',
        expected: caseEv.expected || sc.expected || '',
        case_id: caseEv.case_id,
        execution: caseEv.execution_status,
        assertion_verified: caseEv.assertion_verified,
        replay: caseEv.replay_status,
        status: deriveRowStatus(sc, caseEv),
        out_of_scope: sc.out_of_scope || caseEv.out_of_scope,
        out_of_scope_reason: sc.out_of_scope_reason,
      });
    }
  }
  return rows;
}

function hasVerifiedExecution(caseList) {
  return caseList.some((c) => c.executed && c.assertion_verified);
}

function casesForBoundary(boundary, evidence, scenarios) {
  const direct = evidence.byBoundaryId.get(boundary.id) || [];
  if (direct.length > 0) return direct;
  if (boundary.scenario_id) {
    const bySc = evidence.byScenarioId.get(boundary.scenario_id) || [];
    if (bySc.length > 0) return bySc;
  }
  const boundaryScenarios = scenarios.filter(
    (sc) => sc.feature_id === boundary.feature_id && (sc.scenario_type === '边界' || sc.method.toUpperCase() === 'BVA'),
  );
  const collected = [];
  for (const sc of boundaryScenarios) {
    collected.push(...(evidence.byScenarioId.get(sc.scenario_id) || []));
  }
  return collected;
}

function casesForEquivalence(eq, evidence, scenarios) {
  const direct = evidence.byEquivalenceId.get(eq.id) || [];
  if (direct.length > 0) return direct;
  if (eq.scenario_id) {
    const bySc = evidence.byScenarioId.get(eq.scenario_id) || [];
    if (bySc.length > 0) return bySc;
  }
  const wantedType = eq.partition_type === 'invalid' ? '无效' : (eq.partition_type === 'option' ? '选项' : '正常');
  const matchingScenarios = scenarios.filter(
    (sc) => sc.feature_id === eq.feature_id && sc.scenario_type === wantedType,
  );
  const collected = [];
  for (const sc of matchingScenarios) {
    collected.push(...(evidence.byScenarioId.get(sc.scenario_id) || []));
  }
  return collected;
}

function casesForRequirement(req, evidence) {
  const direct = evidence.byRequirementId.get(req.id) || [];
  const collected = [...direct];
  for (const cid of req.case_ids || []) {
    const found = evidence.byCaseId.get(cid);
    if (found) collected.push(found);
  }
  for (const sid of req.scenario_ids || []) {
    collected.push(...(evidence.byScenarioId.get(sid) || []));
  }
  for (const fid of req.feature_ids || []) {
    collected.push(...(evidence.byFeatureId.get(fid) || []));
  }
  return collected;
}

function computeEightMetrics(obligations, evidence) {
  const inScopeFeatures = obligations.features.filter((f) => !f.out_of_scope);
  const designedFeatures = inScopeFeatures.filter((f) => f.designed).length;

  const inScopeMandatoryScenarios = obligations.scenarios.filter((s) => s.mandatory && !s.out_of_scope);
  const designedMandatoryScenarios = inScopeMandatoryScenarios.filter((s) => s.designed).length;

  const inScopeBoundaries = obligations.boundaries.filter((b) => !b.out_of_scope);
  let verifiedBoundaries = 0;
  const unverifiedBoundaries = [];
  for (const b of inScopeBoundaries) {
    const linked = casesForBoundary(b, evidence, obligations.scenarios);
    if (hasVerifiedExecution(linked)) verifiedBoundaries += 1;
    else unverifiedBoundaries.push(b);
  }

  const inScopeEquivalence = obligations.equivalence_classes.filter((eq) => !eq.out_of_scope);
  let verifiedEquivalence = 0;
  const unverifiedEquivalence = [];
  for (const eq of inScopeEquivalence) {
    const linked = casesForEquivalence(eq, evidence, obligations.scenarios);
    if (hasVerifiedExecution(linked)) verifiedEquivalence += 1;
    else unverifiedEquivalence.push(eq);
  }

  const plannedCases = evidence.cases.filter((c) => !c.out_of_scope);
  const executedCases = plannedCases.filter((c) => c.executed);
  const assertionVerifiedCases = executedCases.filter((c) => c.assertion_verified);
  const automatableCases = plannedCases.filter((c) => c.automatable);
  const replayVerifiedCases = automatableCases.filter((c) => c.replay_verified);

  const inScopeRequirements = obligations.requirements.filter((r) => !r.out_of_scope);
  let verifiedRequirements = 0;
  const unverifiedRequirements = [];
  for (const req of inScopeRequirements) {
    const linked = casesForRequirement(req, evidence);
    if (hasVerifiedExecution(linked)) verifiedRequirements += 1;
    else unverifiedRequirements.push(req);
  }

  const metric_details = {
    feature_design_coverage: metricEntry(designedFeatures, inScopeFeatures.length),
    scenario_design_coverage: metricEntry(designedMandatoryScenarios, inScopeMandatoryScenarios.length),
    boundary_coverage: metricEntry(verifiedBoundaries, inScopeBoundaries.length),
    equivalence_coverage: metricEntry(verifiedEquivalence, inScopeEquivalence.length),
    execution_coverage: metricEntry(executedCases.length, plannedCases.length),
    assertion_coverage: metricEntry(assertionVerifiedCases.length, executedCases.length),
    automation_coverage: metricEntry(replayVerifiedCases.length, automatableCases.length),
    requirement_coverage: metricEntry(verifiedRequirements, inScopeRequirements.length),
  };

  const metrics = {
    feature_design_coverage: metric_details.feature_design_coverage.rate,
    scenario_design_coverage: metric_details.scenario_design_coverage.rate,
    boundary_coverage: metric_details.boundary_coverage.rate,
    equivalence_coverage: metric_details.equivalence_coverage.rate,
    execution_coverage: metric_details.execution_coverage.rate,
    assertion_coverage: metric_details.assertion_coverage.rate,
    automation_coverage: metric_details.automation_coverage.rate,
    requirement_coverage: metric_details.requirement_coverage.rate,
  };

  return {
    metrics,
    metric_details,
    unverifiedBoundaries,
    unverifiedEquivalence,
    unverifiedRequirements,
  };
}

export function buildCoverageMatrix({ obligations, evidence }) {
  const matrix = buildMatrixRows(obligations, evidence);
  const computed = computeEightMetrics(obligations, evidence);

  const blockedItems = evidence.buckets.blocked.map((c) => ({
    case_id: c.case_id,
    title: c.title,
    feature_id: c.feature_id,
    scenario_ids: c.scenario_ids,
    reason: c.reason || '执行受阻',
  }));
  const unverifiedItems = evidence.buckets.unverified.map((c) => ({
    case_id: c.case_id,
    title: c.title,
    feature_id: c.feature_id,
    scenario_ids: c.scenario_ids,
    reason: c.reason || '缺少有效执行或断言证据',
  }));
  const unknownScopeItems = [
    ...obligations.unknown_constraints.map((u) => ({ kind: 'unknown_constraint', ...u })),
    ...evidence.buckets.unknown_scope,
  ];

  return {
    matrix,
    metrics: computed.metrics,
    metric_details: computed.metric_details,
    pass_rate: evidence.pass_rate,
    blocked: {
      count: blockedItems.length,
      case_ids: blockedItems.map((i) => i.case_id),
      items: blockedItems,
    },
    unverified: {
      count: unverifiedItems.length,
      case_ids: unverifiedItems.map((i) => i.case_id),
      items: unverifiedItems,
    },
    unknown_scope: {
      count: unknownScopeItems.length,
      items: unknownScopeItems,
    },
    unverified_boundaries: computed.unverifiedBoundaries,
    unverified_equivalence: computed.unverifiedEquivalence,
    unverified_requirements: computed.unverifiedRequirements,
  };
}
