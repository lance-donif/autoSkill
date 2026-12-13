// Pre-execution design readiness and 7-field binding validation gate.
import { isRecord } from '../files.mjs';
import {
  assertFormalRecordingAction,
  assertFormalRecordingStart,
  assertFormalRecordingStop,
  assertNoExploratoryPackaging,
} from './execution-policy.mjs';
import { getDesignPlan, getLifecycle, PHASES } from './lifecycle.mjs';

const PLACEHOLDER_RE = /^(待确认|待补充|tbd|todo|none|n\/a|-+)$/i;
const EXECUTABLE_PHASES = new Set([PHASES.READY, PHASES.EXECUTING]);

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

export function extractBindingFields(target) {
  const rec = isRecord(target) ? target : {};
  const ext = isRecord(rec.extensions) ? rec.extensions : {};
  const binding = isRecord(ext.design_binding)
    ? ext.design_binding
    : isRecord(rec.design_binding)
      ? rec.design_binding
      : {};
  const doc = isRecord(ext.test_case_document) ? ext.test_case_document : {};
  const docSource = isRecord(doc.source) ? doc.source : {};

  const caseId = cleanString(
    rec.case_id
      || rec.plan_case
      || rec.plan
      || rec.design_id
      || binding.case_id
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
  const projectId = cleanString(rec.project_id || rec.projectId || binding.project_id);
  const taskId = cleanString(
    rec.task_id || rec.taskId || binding.task_id || docSource.task_id,
  );
  const designVersion =
    rec.design_version ?? binding.design_version ?? docSource.design_version ?? null;
  const designHash = cleanString(
    rec.design_hash
      || rec.plan_design_hash
      || binding.design_hash
      || docSource.plan_design_hash
      || docSource.design_hash,
  );

  return {
    project_id: projectId || null,
    task_id: taskId || null,
    feature_id: featureId || null,
    scenario_id: scenarioId || null,
    case_id: caseId || null,
    design_id: caseId || null,
    design_version: designVersion,
    design_hash: designHash || null,
  };
}

export function buildFormalDesignBinding(target, frozen = null, defaults = {}) {
  const extracted = extractBindingFields(target);
  const frozenRec = isRecord(frozen) ? frozen : {};
  const caseId = cleanString(extracted.case_id ?? defaults.case_id ?? defaults.caseId);
  const scenarioId =
    cleanString(extracted.scenario_id ?? defaults.scenario_id ?? defaults.scenarioId)
    || (caseId ? `S-${caseId}` : '');
  const featureId =
    cleanString(extracted.feature_id ?? defaults.feature_id ?? defaults.featureId) || 'F-001';
  const projectId = cleanString(
    extracted.project_id ?? frozenRec.project_id ?? defaults.project_id ?? defaults.projectId,
  );
  const taskId =
    cleanString(extracted.task_id ?? frozenRec.task_id ?? defaults.task_id ?? defaults.taskId)
    || 'default';
  const designVersion =
    extracted.design_version
    ?? frozenRec.design_version
    ?? frozenRec.designVersion
    ?? defaults.design_version
    ?? null;
  const designHash = cleanString(
    extracted.design_hash
      ?? frozenRec.design_hash
      ?? frozenRec.designHash
      ?? defaults.design_hash,
  );

  return {
    project_id: projectId || null,
    task_id: taskId || null,
    feature_id: featureId || null,
    scenario_id: scenarioId || null,
    case_id: caseId || null,
    design_id: caseId || null,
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
      ? auto.actions.filter(
          (step) =>
            isRecord(step)
            && (nonEmptyString(step.assertion)
              || (isRecord(step.expect) && (nonEmptyString(step.expect.kind) || nonEmptyString(step.expect.assertion)))),
        )
      : [];
    return (
      explicit.some((step) => isRecord(step) && nonEmptyString(step.assertion)) || inline.length > 0
    );
  }

  if (Array.isArray(target.assertions)) {
    return target.assertions.some(
      (step) => isRecord(step) && (nonEmptyString(step.assertion) || nonEmptyString(step.type)),
    );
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
    const hasStep = actions.some(
      (step) =>
        isRecord(step)
        && (nonEmptyString(step.action)
          || nonEmptyString(step.assertion)
          || (isRecord(step.expect) && nonEmptyString(step.expect.kind))),
    );
    return hasStep || (nonEmptyString(auto.start_url) && hasValidAssertions(target));
  }

  if (Array.isArray(target.actions)) {
    return target.actions.some(
      (step) =>
        isRecord(step)
        && (nonEmptyString(step.action)
          || nonEmptyString(step.type)
          || nonEmptyString(step.assertion)),
    );
  }
  return isSubstantiveText(target.steps);
}

export function validateDesignBinding(target, frozen = null) {
  const binding = extractBindingFields(target);
  const errors = [];

  if (!binding.case_id && !binding.design_id && !binding.scenario_id) {
    errors.push('Missing design binding: non-empty case_id, design_id, or scenario_id is required.');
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
      if (
        binding.design_version === null
        || binding.design_version === undefined
        || binding.design_version === ''
      ) {
        errors.push('Missing design_version: target must bind to the frozen design_version.');
      } else if (String(binding.design_version) !== String(frozenVersion)) {
        errors.push(
          `Design version mismatch: expected ${frozenVersion}, got ${binding.design_version}.`,
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    binding,
  };
}

function assertLifecycleContextReady(context) {
  const projectId = cleanString(context.projectId ?? context.project_id);
  const taskId = cleanString(
    context.taskId ?? context.task_id ?? context.sessionId ?? context.session_id ?? context.session,
  );
  const lc = getLifecycle(projectId, { taskId, session: taskId, root: context.root });
  const dp = getDesignPlan(projectId, { taskId, session: taskId, root: context.root });
  const errors = [];

  if (!EXECUTABLE_PHASES.has(lc.phase)) {
    errors.push(
      `Lifecycle phase must be READY or EXECUTING before formal execution (current: ${lc.phase}).`,
    );
  }
  if (!cleanString(lc.design_hash) || !lc.design_version) {
    errors.push('Frozen design (design_version & design_hash) is required before execution.');
  }
  if (errors.length > 0) {
    const error = new Error(`Design gate failed: ${errors.join(' ')}`);
    error.code = 'DESIGN_GATE_FAILED';
    error.errors = errors;
    throw error;
  }
  return {
    ready: true,
    lifecycle: lc,
    design: dp,
    binding: {
      project_id: projectId,
      task_id: lc.task_id,
      design_version: lc.design_version,
      design_hash: lc.design_hash,
    },
  };
}

function isLifecycleLookupQuery(target, frozen) {
  if (!isRecord(target) || frozen !== null) return false;
  const hasProject = Boolean(cleanString(target.projectId ?? target.project_id));
  const hasTargetShape =
    Object.hasOwn(target, 'actions')
    || Object.hasOwn(target, 'steps')
    || Object.hasOwn(target, 'extensions')
    || Object.hasOwn(target, 'kind')
    || Object.hasOwn(target, 'method');
  return hasProject && !hasTargetShape;
}

export function assertDesignReadyForExecution(target, frozen = null) {
  if (isLifecycleLookupQuery(target, frozen)) {
    return assertLifecycleContextReady(target);
  }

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

export {
  assertFormalRecordingAction,
  assertFormalRecordingStart,
  assertFormalRecordingStop,
  assertNoExploratoryPackaging,
};
