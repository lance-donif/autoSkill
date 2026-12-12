// Deterministic test design quality and omission validator.
// Checks missing assertions, missing boundary/equivalence coverage for constrained controls,
// shallow happy-path-only design, unmapped feature_id/scenario_id, and unknown constraints.

import { isUnknownBound, normalizeFeatureId } from './boundary.mjs';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function hasBoundaryConstraint(control) {
  if (!isRecord(control)) return false;
  const boundFields = [
    control.min,
    control.max,
    control.minlength,
    control.maxlength,
    control.minLength,
    control.maxLength,
    control.minDate,
    control.maxDate,
    control.minSize,
    control.maxSize,
    control.min_size_bytes,
    control.max_size_bytes,
    control.maxFiles,
    control.max_files,
  ];
  return boundFields.some((val) => val !== undefined && val !== null && val !== '' && !isUnknownBound(val));
}

function hasEquivalenceConstraint(control) {
  if (!isRecord(control)) return false;
  const type = cleanText(control.type || control.inputType || control.dataType).toLowerCase();
  return Boolean(
    control.required
    || control.pattern
    || control.accept
    || Array.isArray(control.options)
    || ['number', 'integer', 'decimal', 'email', 'url', 'date', 'file', 'select'].includes(type),
  );
}

function checkScenarioIntegrity(scenarios, issues) {
  const seenIds = new Set();
  for (let i = 0; i < scenarios.length; i += 1) {
    const sc = scenarios[i];
    const sid = cleanText(sc.scenario_id || sc.id);
    const fid = cleanText(sc.feature_id);
    const expected = cleanText(sc.expected);
    const outcome = cleanText(sc.expect_outcome);

    if (!sid) {
      issues.push({
        code: 'unmapped_scenario_id',
        severity: 'error',
        index: i,
        message: `Scenario at index ${i} is missing scenario_id.`,
      });
    } else if (seenIds.has(sid)) {
      issues.push({
        code: 'duplicate_scenario_id',
        severity: 'error',
        scenario_id: sid,
        message: `Duplicate scenario_id detected: "${sid}".`,
      });
    } else {
      seenIds.add(sid);
    }

    if (!fid) {
      issues.push({
        code: 'unmapped_feature_id',
        severity: 'error',
        scenario_id: sid || `#${i}`,
        message: `Scenario "${sid || `#${i}`}" is missing feature_id.`,
      });
    }

    if (!expected || (outcome && outcome !== 'accept' && outcome !== 'reject')) {
      issues.push({
        code: 'missing_assertion',
        severity: 'error',
        scenario_id: sid || `#${i}`,
        message: `Scenario "${sid || `#${i}`}" is missing a valid expected assertion or expect_outcome.`,
      });
    }
  }
}

function checkControlCoverage(scenarios, controls, issues) {
  if (!Array.isArray(controls) || controls.length === 0) return;

  const methodsByFeature = new Map();
  for (const sc of scenarios) {
    const fid = normalizeFeatureId(sc.feature_id);
    if (!methodsByFeature.has(fid)) methodsByFeature.set(fid, new Set());
    methodsByFeature.get(fid).add(cleanText(sc.method).toLowerCase());
  }

  for (const ctrl of controls) {
    if (!isRecord(ctrl)) continue;
    const fid = normalizeFeatureId(ctrl);
    const coveredMethods = methodsByFeature.get(fid) || new Set();

    if (hasBoundaryConstraint(ctrl) && !coveredMethods.has('boundary')) {
      issues.push({
        code: 'missing_boundary_coverage',
        severity: 'error',
        feature_id: fid,
        message: `Constrained control "${fid}" lacks boundary value scenarios.`,
      });
    }

    if (hasEquivalenceConstraint(ctrl) && !coveredMethods.has('equivalence')) {
      issues.push({
        code: 'missing_equivalence_coverage',
        severity: 'error',
        feature_id: fid,
        message: `Constrained control "${fid}" lacks equivalence partition scenarios.`,
      });
    }
  }
}

function checkShallowHappyPath(scenarios, controls, issues) {
  if (scenarios.length === 0) return;
  const rejectCount = scenarios.filter((sc) => sc.expect_outcome === 'reject').length;
  const hasConstrainedControls = Array.isArray(controls)
    && controls.some((ctrl) => hasBoundaryConstraint(ctrl) || hasEquivalenceConstraint(ctrl));

  if (rejectCount === 0 && (hasConstrainedControls || scenarios.length >= 2)) {
    issues.push({
      code: 'shallow_happy_path_only',
      severity: hasConstrainedControls ? 'error' : 'warning',
      message: `Design contains ${scenarios.length} scenario(s) with 0 reject/negative cases (shallow happy-path-only design).`,
    });
  }
}

function checkUnknownConstraints(notes, issues) {
  if (!Array.isArray(notes)) return;
  for (const note of notes) {
    if (!isRecord(note) || note.code !== 'unknown_bound') continue;
    issues.push({
      code: 'unknown_constraint',
      severity: 'warning',
      feature_id: cleanText(note.feature_id),
      field: cleanText(note.field),
      bound: cleanText(note.bound),
      message: cleanText(note.message) || `Unknown constraint "${note.bound}" on "${note.field}".`,
    });
  }
}

export function validateDesign(designOrScenarios, context = {}) {
  const scenarios = Array.isArray(designOrScenarios)
    ? designOrScenarios.filter(isRecord)
    : (Array.isArray(designOrScenarios?.scenarios) ? designOrScenarios.scenarios.filter(isRecord) : []);
  const controls = Array.isArray(context.controls)
    ? context.controls
    : (Array.isArray(designOrScenarios?.controls) ? designOrScenarios.controls : []);
  const notes = Array.isArray(context.notes)
    ? context.notes
    : (Array.isArray(designOrScenarios?.notes) ? designOrScenarios.notes : []);

  const issues = [];
  checkScenarioIntegrity(scenarios, issues);
  checkControlCoverage(scenarios, controls, issues);
  checkShallowHappyPath(scenarios, controls, issues);
  checkUnknownConstraints(notes, issues);

  const errorCount = issues.filter((item) => item.severity === 'error').length;
  const warningCount = issues.filter((item) => item.severity === 'warning').length;
  const score = Math.max(0, 100 - errorCount * 20 - warningCount * 5);

  return {
    ok: errorCount === 0,
    score,
    issues,
    summary: {
      total_scenarios: scenarios.length,
      error_count: errorCount,
      warning_count: warningCount,
    },
  };
}
