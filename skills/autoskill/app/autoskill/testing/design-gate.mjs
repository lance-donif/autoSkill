// Pre-execution design readiness and binding validation gate.
import { isRecord } from '../files.mjs';

const PLACEHOLDER_RE = /^(待确认|待补充|tbd|todo|none|n\/a|-+)$/i;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isSubstantiveText(value) {
  if (Array.isArray(value)) {
    return value.some((item) => isSubstantiveText(item));
  }
  const text = cleanString(value);
  return Boolean(text && !PLACEHOLDER_RE.test(text));
}

function extractBindingFields(target) {
  const rec = isRecord(target) ? target : {};
  const ext = isRecord(rec.extensions) ? rec.extensions : {};
  const binding = isRecord(ext.design_binding) ? ext.design_binding : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const docSource = isRecord(doc.source) ? doc.source : {};

  const designId = cleanString(
    rec.design_id
    || rec.plan_case
    || binding.design_id
    || docSource.case_id,
  );
  const scenarioId = cleanString(
    rec.scenario_id
    || rec.scenario
    || binding.scenario_id
    || doc.scenario_id
    || (Array.isArray(rec.covers) ? rec.covers.find(nonEmptyString) : '')
    || (Array.isArray(ext.covers) ? ext.covers.find(nonEmptyString) : ''),
  );
  const featureId = cleanString(rec.feature_id || binding.feature_id || doc.feature_id);
  const designVersion = rec.design_version ?? binding.design_version ?? docSource.design_version ?? null;
  const designHash = cleanString(
    rec.design_hash
    || rec.plan_design_hash
    || binding.design_hash
    || docSource.plan_design_hash
    || docSource.design_hash,
  );

  return {
    design_id: designId || null,
    scenario_id: scenarioId || null,
    feature_id: featureId || null,
    design_version: designVersion,
    design_hash: designHash || null,
  };
}

export function hasValidAssertions(target) {
  if (!isRecord(target)) return false;
  const kind = cleanString(target.kind).toLowerCase();
  const auto = isRecord(target.extensions?.automation) ? target.extensions.automation : null;

  if (kind === 'api') {
    const apiAsserts = isRecord(target.assertions) ? target.assertions : null;
    return Boolean(apiAsserts && Number.isInteger(apiAsserts.status));
  }

  if (auto) {
    const explicit = Array.isArray(auto.assertions) ? auto.assertions : [];
    const inline = Array.isArray(auto.actions)
      ? auto.actions.filter((step) => isRecord(step) && nonEmptyString(step.assertion))
      : [];
    return explicit.some((step) => isRecord(step) && nonEmptyString(step.assertion)) || inline.length > 0;
  }

  if (Array.isArray(target.assertions)) {
    return target.assertions.some((step) => isRecord(step) && (nonEmptyString(step.assertion) || nonEmptyString(step.type)));
  }
  if (isRecord(target.assertions) && Number.isInteger(target.assertions.status)) {
    return true;
  }
  return isSubstantiveText(target.expected);
}

export function hasBusinessActions(target) {
  if (!isRecord(target)) return false;
  const kind = cleanString(target.kind).toLowerCase();
  const auto = isRecord(target.extensions?.automation) ? target.extensions.automation : null;

  if (kind === 'api') {
    return nonEmptyString(target.method) && nonEmptyString(target.path);
  }

  if (auto) {
    const actions = Array.isArray(auto.actions) ? auto.actions : [];
    return actions.some((step) => isRecord(step) && (nonEmptyString(step.action) || nonEmptyString(step.assertion)));
  }

  if (Array.isArray(target.actions)) {
    return target.actions.some((step) => isRecord(step) && (nonEmptyString(step.action) || nonEmptyString(step.type) || nonEmptyString(step.assertion)));
  }
  return isSubstantiveText(target.steps);
}

export function validateDesignBinding(target, frozen = null) {
  const binding = extractBindingFields(target);
  const errors = [];

  if (!binding.design_id && !binding.scenario_id) {
    errors.push('Missing design binding: non-empty design_id or scenario_id is required.');
  }

  if (isRecord(frozen)) {
    const frozenHash = cleanString(frozen.design_hash ?? frozen.designHash);
    const frozenVersion = frozen.design_version ?? frozen.designVersion ?? null;
    if (frozenHash) {
      if (!binding.design_hash) {
        errors.push('Missing design_hash: target must bind to the frozen design_hash.');
      } else if (binding.design_hash !== frozenHash) {
        errors.push(`Design hash mismatch: expected ${frozenHash}, got ${binding.design_hash}.`);
      }
    }
    if (frozenVersion !== null && frozenVersion !== undefined && frozenVersion !== '') {
      if (binding.design_version === null || binding.design_version === undefined || binding.design_version === '') {
        errors.push('Missing design_version: target must bind to the frozen design_version.');
      } else if (String(binding.design_version) !== String(frozenVersion)) {
        errors.push(`Design version mismatch: expected ${frozenVersion}, got ${binding.design_version}.`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    binding,
  };
}

export function assertDesignReadyForExecution(target, frozen = null) {
  const { errors, binding } = validateDesignBinding(target, frozen);
  const allErrors = [...errors];

  if (!hasBusinessActions(target)) {
    allErrors.push('Design has no executable business steps or actions.');
  }
  if (!hasValidAssertions(target)) {
    allErrors.push('Design has no valid business assertions or expected outcomes.');
  }
  if (isRecord(frozen) && !cleanString(frozen.design_hash ?? frozen.designHash)) {
    allErrors.push('Frozen design state is missing design_hash.');
  }

  if (allErrors.length > 0) {
    const error = new Error(`Design gate failed: ${allErrors.join(' ')}`);
    error.code = 'DESIGN_GATE_FAILED';
    error.errors = allErrors;
    throw error;
  }

  return { ready: true, binding };
}
