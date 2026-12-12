// Execution policy distinguishing exploration/login from design-bound formal business execution.
import { PHASES } from './lifecycle.mjs';

export const EXECUTION_MODES = Object.freeze({
  EXPLORE: 'explore',
  EXECUTE: 'execute',
});

export const EXPLORATION_ACTIONS = Object.freeze(new Set([
  'open',
  'navigate',
  'goto',
  'login',
  'inspect',
  'inspect_menu',
  'inspect_menus',
  'inspect_tab',
  'inspect_tabs',
  'inspect_dialog',
  'inspect_dialogs',
  'snapshot',
  'discover',
  'describe',
  'screenshot',
  'scroll',
  'hover',
  'status',
  'read',
]));

export const FORMAL_EXECUTION_ACTIONS = Object.freeze(new Set([
  'record',
  'record_start',
  'record_step',
  'record_stop',
  'execute',
  'submit',
  'click',
  'dblclick',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'press',
  'upload',
  'captcha',
  'dialog',
  'assert',
  'verify',
]));

const EXPLORATION_ALLOWED_PHASES = new Set([
  PHASES.INITIALIZED,
  PHASES.DISCOVERING,
  PHASES.DESIGNING,
  PHASES.REVIEWING,
  PHASES.READY,
  PHASES.EXECUTING,
]);

const EXECUTION_ALLOWED_PHASES = new Set([
  PHASES.READY,
  PHASES.EXECUTING,
]);

const POST_HOC_ACTIONS = new Set([
  'post_hoc_design',
  'create_design_at_stop',
  'backfill_design_on_stop',
]);

function cleanToken(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function classifyAction(action, { mode = null, isLogin = false } = {}) {
  if (isLogin) return EXECUTION_MODES.EXPLORE;
  const normalizedAction = cleanToken(action).toLowerCase();
  const normalizedMode = cleanToken(mode).toLowerCase();
  if (POST_HOC_ACTIONS.has(normalizedAction)) return EXECUTION_MODES.EXECUTE;
  if (normalizedMode === EXECUTION_MODES.EXECUTE) return EXECUTION_MODES.EXECUTE;
  if (normalizedMode === EXECUTION_MODES.EXPLORE && EXPLORATION_ACTIONS.has(normalizedAction)) {
    return EXECUTION_MODES.EXPLORE;
  }
  if (EXPLORATION_ACTIONS.has(normalizedAction)) return EXECUTION_MODES.EXPLORE;
  return EXECUTION_MODES.EXECUTE;
}

export function evaluateExecutionPolicy({
  phase = PHASES.INITIALIZED,
  action = '',
  mode = null,
  isLogin = false,
  designId = null,
  scenarioId = null,
  designHash = null,
  frozenDesignHash = null,
  createDesignOnStop = false,
} = {}) {
  const normalizedAction = cleanToken(action).toLowerCase();
  if (createDesignOnStop || POST_HOC_ACTIONS.has(normalizedAction)) {
    return {
      allowed: false,
      mode: EXECUTION_MODES.EXECUTE,
      code: 'POST_HOC_DESIGN_FORBIDDEN',
      reason: 'Post-hoc design creation at stop time is forbidden; freeze test design before execution.',
    };
  }

  const effectiveMode = classifyAction(normalizedAction, { mode, isLogin });
  if (effectiveMode === EXECUTION_MODES.EXPLORE) {
    if (!EXPLORATION_ALLOWED_PHASES.has(phase)) {
      return {
        allowed: false,
        mode: effectiveMode,
        code: 'EXPLORATION_PHASE_CLOSED',
        reason: `Exploration action "${action || 'explore'}" is not allowed in phase ${phase}.`,
      };
    }
    return { allowed: true, mode: effectiveMode, code: 'ALLOWED', reason: '' };
  }

  if (!EXECUTION_ALLOWED_PHASES.has(phase)) {
    return {
      allowed: false,
      mode: effectiveMode,
      code: 'PHASE_NOT_EXECUTABLE',
      reason: `Formal execution action "${action || 'execute'}" is only allowed in READY or EXECUTING phase (current: ${phase}).`,
    };
  }

  const boundDesign = cleanToken(designId) || cleanToken(scenarioId);
  if (!boundDesign) {
    return {
      allowed: false,
      mode: effectiveMode,
      code: 'MISSING_DESIGN_BINDING',
      reason: 'Formal business execution requires a bound design_id or scenario_id.',
    };
  }

  const activeHash = cleanToken(designHash);
  const frozenHash = cleanToken(frozenDesignHash);
  if (!activeHash && !frozenHash) {
    return {
      allowed: false,
      mode: effectiveMode,
      code: 'MISSING_FROZEN_DESIGN_HASH',
      reason: 'Formal business execution requires a frozen design_hash.',
    };
  }
  if (activeHash && frozenHash && activeHash !== frozenHash) {
    return {
      allowed: false,
      mode: effectiveMode,
      code: 'DESIGN_HASH_MISMATCH',
      reason: 'Execution design_hash does not match the frozen design_hash.',
    };
  }

  return { allowed: true, mode: effectiveMode, code: 'ALLOWED', reason: '' };
}

export function assertActionAllowed(params = {}) {
  const verdict = evaluateExecutionPolicy(params);
  if (!verdict.allowed) {
    const error = new Error(verdict.reason);
    error.code = verdict.code;
    throw error;
  }
  return verdict;
}

export function assertNoPostHocDesign({
  hasPreExecutionDesign = false,
  designHash = null,
  createDesignOnStop = false,
} = {}) {
  if (createDesignOnStop || !hasPreExecutionDesign || !cleanToken(designHash)) {
    const error = new Error('Post-hoc design creation at stop time is forbidden; design must be frozen prior to execution.');
    error.code = 'POST_HOC_DESIGN_FORBIDDEN';
    throw error;
  }
  return true;
}
