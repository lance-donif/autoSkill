// Execution policy distinguishing exploration/login from design-bound formal business execution.
import { isRecord } from '../files.mts';
import { workspace } from '../paths.mts';
import { getDesignPlan, getLifecycle, PHASES, shouldBlockScopeAutoFreeze } from './lifecycle.mts';

export const EXECUTION_MODES = Object.freeze({
  EXPLORE: 'explore',
  EXECUTE: 'execute',
} as const);

export type ExecutionMode = (typeof EXECUTION_MODES)[keyof typeof EXECUTION_MODES];

export interface PolicyError extends Error {
  code?: string;
  [key: string]: unknown;
}

export interface ExecutionPolicyEvaluationInput {
  phase?: string;
  action?: unknown;
  mode?: unknown;
  isLogin?: boolean;
  caseId?: unknown;
  designId?: unknown;
  scenarioId?: unknown;
  designHash?: unknown;
  frozenDesignHash?: unknown;
  designVersion?: unknown;
  frozenDesignVersion?: unknown;
  createDesignOnStop?: boolean;
}

export interface ExecutionPolicyVerdict {
  allowed: boolean;
  mode: ExecutionMode;
  code: string;
  reason: string;
}

export interface FrozenDesignContext {
  project_id: string;
  task_id: string;
  design_version: unknown;
  design_hash: string;
  cases: unknown[];
  scenarios?: unknown[];
}

const EXECUTABLE_PHASES = new Set<string>([PHASES.READY, PHASES.EXECUTING]);

export const EXPLORATION_ACTIONS = Object.freeze(
  new Set([
    'open',
    'navigate',
    'goto',
    'reload',
    'back',
    'forward',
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
    'diag',
    'describe',
    'links',
    'probe',
    'screenshot',
    'scroll',
    'scrollintoview',
    'hover',
    'wait',
    'get',
    'is',
    'tab',
    'frame',
    'shadow',
    'context',
    'status',
    'read',
  ]),
);

const EXPLORATION_ALLOWED_PHASES = new Set<string>([
  PHASES.INITIALIZED,
  PHASES.DISCOVERING,
  PHASES.DESIGNING,
  PHASES.REVIEWING,
  PHASES.READY,
  PHASES.EXECUTING,
  PHASES.VERIFYING,
  PHASES.AUDITING,
]);

const EXECUTION_ALLOWED_PHASES = new Set<string>([PHASES.READY, PHASES.EXECUTING]);

const POST_HOC_ACTIONS = new Set([
  'post_hoc_design',
  'create_design_at_stop',
  'backfill_design_on_stop',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function cleanToken(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function makePolicyError(code: string, message: string, extra: Record<string, unknown> = {}): PolicyError {
  const err = new Error(message) as PolicyError;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function classifyAction(
  action: unknown,
  { mode = null, isLogin = false }: { mode?: unknown; isLogin?: boolean } = {},
): ExecutionMode {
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

function checkDesignTokens({
  designId,
  caseId,
  scenarioId,
  designHash,
  frozenDesignHash,
  designVersion,
  frozenDesignVersion,
}: {
  designId: unknown;
  caseId: unknown;
  scenarioId: unknown;
  designHash: unknown;
  frozenDesignHash: unknown;
  designVersion: unknown;
  frozenDesignVersion: unknown;
}): { code: string; reason: string } | null {
  const boundDesign = cleanToken(caseId) || cleanToken(designId) || cleanToken(scenarioId);
  if (!boundDesign) {
    return {
      code: 'MISSING_DESIGN_BINDING',
      reason: 'Formal business execution requires a bound case_id, design_id, or scenario_id.',
    };
  }
  const activeHash = cleanToken(designHash);
  const frozenHash = cleanToken(frozenDesignHash);
  if (!activeHash && !frozenHash) {
    return {
      code: 'MISSING_FROZEN_DESIGN_HASH',
      reason: 'Formal business execution requires a frozen design_hash.',
    };
  }
  if (activeHash && frozenHash && activeHash !== frozenHash) {
    return {
      code: 'DESIGN_HASH_MISMATCH',
      reason: 'Execution design_hash does not match the frozen design_hash.',
    };
  }
  if (
    designVersion != null
    && frozenDesignVersion != null
    && String(designVersion) !== String(frozenDesignVersion)
  ) {
    return {
      code: 'DESIGN_VERSION_MISMATCH',
      reason: `Execution design_version (${String(designVersion)}) does not match frozen design_version (${String(frozenDesignVersion)}).`,
    };
  }
  return null;
}

export function evaluateExecutionPolicy({
  phase = PHASES.INITIALIZED,
  action = '',
  mode = null,
  isLogin = false,
  caseId = null,
  designId = null,
  scenarioId = null,
  designHash = null,
  frozenDesignHash = null,
  designVersion = null,
  frozenDesignVersion = null,
  createDesignOnStop = false,
}: ExecutionPolicyEvaluationInput = {}): ExecutionPolicyVerdict {
  const normalizedAction = cleanToken(action).toLowerCase();
  if (createDesignOnStop || POST_HOC_ACTIONS.has(normalizedAction)) {
    return {
      allowed: false,
      mode: EXECUTION_MODES.EXECUTE,
      code: 'POST_HOC_DESIGN_FORBIDDEN',
      reason:
        '禁止在结束录制时通过 --design 事后补写测试设计；必须在正式业务执行前先冻结测试设计。',
    };
  }

  const effectiveMode = classifyAction(normalizedAction, { mode, isLogin });
  if (effectiveMode === EXECUTION_MODES.EXPLORE) {
    if (!EXPLORATION_ALLOWED_PHASES.has(phase)) {
      return {
        allowed: false,
        mode: effectiveMode,
        code: 'EXPLORATION_PHASE_CLOSED',
        reason: `Exploration action "${String(action || 'explore')}" is not allowed in phase ${phase}.`,
      };
    }
    return { allowed: true, mode: effectiveMode, code: 'ALLOWED', reason: '' };
  }

  if (!EXECUTION_ALLOWED_PHASES.has(phase)) {
    return {
      allowed: false,
      mode: effectiveMode,
      code: 'PHASE_NOT_EXECUTABLE',
      reason: `Formal execution action "${String(action || 'execute')}" is only allowed in READY or EXECUTING phase (current: ${phase}).`,
    };
  }

  const mismatch = checkDesignTokens({
    caseId,
    designId,
    scenarioId,
    designHash,
    frozenDesignHash,
    designVersion,
    frozenDesignVersion,
  });
  if (mismatch) {
    return { allowed: false, mode: effectiveMode, ...mismatch };
  }
  return { allowed: true, mode: effectiveMode, code: 'ALLOWED', reason: '' };
}

export function assertNoPostHocDesign(input: unknown = {}): true {
  const isPostHocPayload =
    typeof input === 'string'
    || (isPlainRecord(input)
      && !Object.hasOwn(input, 'hasPreExecutionDesign')
      && (Object.hasOwn(input, 'module')
        || Object.hasOwn(input, 'steps')
        || Object.hasOwn(input, 'expected')
        || Object.hasOwn(input, 'preconditions')));

  const createOnStop = isPlainRecord(input) && Boolean(input.createDesignOnStop);
  const hasPreDesign = isPlainRecord(input) && Boolean(input.hasPreExecutionDesign);
  const hash = isPlainRecord(input) ? cleanToken(input.designHash ?? input.design_hash) : '';

  if (isPostHocPayload || createOnStop || !hasPreDesign || !hash) {
    throw makePolicyError(
      'POST_HOC_DESIGN_FORBIDDEN',
      '禁止在结束录制时通过 --design 事后补写测试设计；必须在正式执行前冻结测试设计并绑定用例编号。',
    );
  }
  return true;
}

export function assertNoExploratoryPackaging({
  mode = '',
  steps = [],
  asLogin = false,
  hasStartBinding = true,
}: {
  mode?: unknown;
  steps?: unknown;
  asLogin?: boolean;
  hasStartBinding?: boolean;
} = {}): true {
  if (asLogin) return true;
  const isExploreMode = cleanToken(mode).toLowerCase() === EXECUTION_MODES.EXPLORE;
  const hasExploreWriteSteps =
    Array.isArray(steps)
    && steps.some(
      (step) =>
        isPlainRecord(step)
        && !Object.hasOwn(step, 'assertion')
        && cleanToken(step.mode).toLowerCase() === EXECUTION_MODES.EXPLORE
        && !EXPLORATION_ACTIONS.has(cleanToken(step.action).toLowerCase()),
    );
  if (isExploreMode || (hasExploreWriteSteps && !hasStartBinding)) {
    throw makePolicyError(
      'EXPLORATION_PACKAGING_FORBIDDEN',
      '禁止把探索阶段（explore）录制的操作事后包装提交为正式通过用例；请先冻结测试设计并绑定 case_id 后重新执行。',
    );
  }
  return true;
}

function resolveFrozenDesignContext(params: Record<string, unknown>): FrozenDesignContext | null {
  const projectId = cleanToken(params.projectId ?? params.project_id);
  const taskId = cleanToken(
    params.taskId ?? params.task_id ?? params.session ?? params.sessionId ?? params.session_id,
  );
  if (isPlainRecord(params.frozen) && cleanToken(params.frozen.design_hash ?? params.frozen.designHash)) {
    return {
      project_id: projectId,
      task_id: taskId || 'default',
      design_version: params.frozen.design_version ?? params.frozen.designVersion ?? 1,
      design_hash: cleanToken(params.frozen.design_hash ?? params.frozen.designHash),
      cases: Array.isArray(params.frozen.cases) ? params.frozen.cases : [],
    };
  }
  if (isPlainRecord(params.sheet) && cleanToken(params.sheet.design_hash)) {
    return {
      project_id: projectId || cleanToken(params.sheet.project),
      task_id: taskId || cleanToken(params.sheet.task_id) || 'default',
      design_version: params.sheet.design_version ?? 1,
      design_hash: cleanToken(params.sheet.design_hash),
      cases: Array.isArray(params.sheet.cases) ? params.sheet.cases : [],
    };
  }
  if (!projectId) return null;
  const scope: Record<string, unknown> = { taskId, session: taskId, root: params.root };
  const lc = getLifecycle(projectId, scope);
  const dp = getDesignPlan(projectId, scope);
  if (!EXECUTABLE_PHASES.has(lc.phase) || !cleanToken(lc.frozen_at) || !cleanToken(lc.design_hash) || !lc.design_version) {
    return null;
  }
  return {
    project_id: projectId,
    task_id: lc.task_id || taskId || 'default',
    design_version: lc.design_version,
    design_hash: lc.design_hash ?? '',
    cases: Array.isArray(dp.cases) ? dp.cases : [],
  };
}

export function assertFormalRecordingStart(params: Record<string, unknown> = {}): {
  allowed: true;
  mode: ExecutionMode;
  binding: {
    project_id: string;
    task_id: string;
    feature_id: string;
    scenario_id: string;
    case_id: string;
    design_version: unknown;
    design_hash: string;
  } | null;
} {
  const asLogin = Boolean(params.asLogin ?? params.as_login);
  const requestedMode = cleanToken(params.mode).toLowerCase();
  if (asLogin || requestedMode === EXECUTION_MODES.EXPLORE) {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE, binding: null };
  }

  const caseId = cleanToken(
    params.caseId ?? params.case_id ?? params.planCase ?? params.plan_case ?? params.designId ?? params.design_id,
  );
  if (!caseId) {
    throw makePolicyError(
      'MISSING_PRE_EXECUTION_CASE_BINDING',
      '禁止在未绑定用例编号的情况下启动正式业务录制；请先冻结测试设计并在启动时传入 --plan <TC-编号>（登录录制请加 --as-login）。',
    );
  }

  const frozen = resolveFrozenDesignContext(params);
  if (!frozen || !cleanToken(frozen.design_hash)) {
    const projectId = cleanToken(params.projectId ?? params.project_id);
    const taskId = cleanToken(params.taskId ?? params.task_id ?? params.session) || 'default';
    const root = typeof params.root === 'string' && params.root ? params.root : workspace();
    const scopeBlocked = projectId ? shouldBlockScopeAutoFreeze(projectId, taskId, root) : false;
    throw makePolicyError(
      'DESIGN_NOT_FROZEN',
      scopeBlocked
        ? '禁止在测试设计冻结前启动正式业务录制；当前项目已有盘点或处于全覆盖模式，请通过 design.append（如需覆盖或精简可传 replace:true 或 remove_case_ids）+ design.review(freeze:true) 完成设计冻结。'
        : '禁止在测试设计冻结前启动正式业务录制；请先完成设计冻结（plan write / design.review freeze:true / scope.set）。',
    );
  }

  const matched =
    frozen.cases.find(
      (item): item is Record<string, unknown> =>
        isPlainRecord(item) && cleanToken(item.case_id ?? item.id) === caseId,
    ) ?? null;
  if (frozen.cases.length > 0 && !matched) {
    throw makePolicyError(
      'UNKNOWN_DESIGN_CASE',
      `冻结设计中不存在用例编号 ${caseId}，禁止绑定未冻结的用例编号执行。`,
    );
  }
  if (frozen.cases.length === 0) {
    const requestedScenario = cleanToken(params.scenarioId ?? params.scenario_id);
    const scenarios = Array.isArray(frozen.scenarios)
      ? frozen.scenarios
      : (() => {
          try {
            const dp = getDesignPlan(frozen.project_id, {
              taskId: frozen.task_id,
              session: frozen.task_id,
              root: typeof params.root === 'string' ? params.root : workspace(),
            }) as unknown as Record<string, unknown>;
            return Array.isArray(dp.scenarios) ? dp.scenarios : [];
          } catch {
            return [];
          }
        })();
    const hasScenario = requestedScenario && scenarios.some(
      (item): item is Record<string, unknown> =>
        isPlainRecord(item) && cleanToken(item.scenario_id ?? item.id) === requestedScenario,
    );
    if (!hasScenario && scenarios.length > 0) {
      throw makePolicyError(
        'UNKNOWN_DESIGN_CASE',
        `冻结设计未登记用例 ${caseId} 且缺少匹配的冻结 scenario_id，禁止绕过设计绑定。`,
      );
    }
  }

  const featureId =
    cleanToken(params.featureId ?? params.feature_id ?? matched?.feature_id) || 'F-001';
  const scenarioId =
    cleanToken(
      params.scenarioId ?? params.scenario_id ?? matched?.scenario_id ?? matched?.scenario,
    ) || `S-${caseId}`;

  return {
    allowed: true,
    mode: EXECUTION_MODES.EXECUTE,
    binding: {
      project_id: frozen.project_id,
      task_id: frozen.task_id,
      feature_id: featureId,
      scenario_id: scenarioId,
      case_id: caseId,
      design_version: frozen.design_version,
      design_hash: frozen.design_hash,
    },
  };
}

export function assertFormalRecordingAction(params: Record<string, unknown> = {}): {
  allowed: true;
  mode: ExecutionMode;
  frozen?: FrozenDesignContext;
} {
  const isLogin = Boolean(params.isLogin ?? params.is_login ?? params.asLogin ?? params.as_login);
  const action = cleanToken(params.action);
  const classified = classifyAction(action, { mode: params.mode, isLogin });
  if (classified === EXECUTION_MODES.EXPLORE) {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE };
  }
  const frozen = resolveFrozenDesignContext(params);
  if (!frozen) {
    throw makePolicyError(
      'DESIGN_NOT_FROZEN',
      `禁止在未冻结测试设计时执行正式业务写操作 "${action}"；请先冻结测试设计并绑定 case_id。`,
    );
  }
  const boundCase = cleanToken(
    params.caseId ?? params.case_id ?? params.planCase ?? params.plan_case ?? params.designId ?? params.design_id,
  );
  if (!boundCase && !cleanToken(params.scenarioId ?? params.scenario_id)) {
    throw makePolicyError(
      'MISSING_DESIGN_BINDING',
      `正式业务写操作 "${action}" 缺少已绑定的冻结设计用例编号（case_id / scenario_id）。`,
    );
  }
  return { allowed: true, mode: EXECUTION_MODES.EXECUTE, frozen };
}

export function assertFormalRecordingStop(params: Record<string, unknown> = {}): {
  allowed: true;
  as_login?: true;
  case_id?: string;
  frozen?: FrozenDesignContext;
} {
  const rawRec = params.rec ?? params.recording;
  const rec = isPlainRecord(rawRec) ? rawRec : {};
  const recBinding = isPlainRecord(rec.binding) ? rec.binding : null;
  const recPlanAtStart = isPlainRecord(rec.plan_at_start) ? rec.plan_at_start : null;

  if (params.design !== undefined && params.design !== null) {
    assertNoPostHocDesign(params.design);
  }
  if (params.createDesignOnStop) {
    assertNoPostHocDesign({ createDesignOnStop: true });
  }

  const asLogin = Boolean(params.asLogin ?? params.as_login ?? rec.as_login);
  if (asLogin) return { allowed: true, as_login: true };

  const startBound = cleanToken(
    params.startBoundCase ?? params.planned_case ?? rec.plan_case_id ?? rec.planned_case ?? recBinding?.case_id,
  );
  const stopCase = cleanToken(params.planCase ?? params.plan_case ?? startBound);

  assertNoExploratoryPackaging({
    mode: params.mode ?? (rec.explore === true ? EXECUTION_MODES.EXPLORE : rec.mode),
    steps: params.steps ?? rec.steps ?? [],
    asLogin: false,
    hasStartBinding: Boolean(startBound),
  });

  if (!startBound) {
    throw makePolicyError(
      'POST_HOC_CASE_SELECTION_FORBIDDEN',
      '禁止在录制结束时才首次选择用例编号；必须在录制开始前通过 record start --plan <TC-编号> 绑定已冻结设计。',
    );
  }
  if (stopCase && stopCase !== startBound) {
    throw makePolicyError(
      'CASE_BINDING_CHANGED_AT_STOP',
      `禁止在结束录制时更换用例编号（启动绑定 ${startBound}，结束传入 ${stopCase}）。`,
    );
  }

  const frozen = resolveFrozenDesignContext({
    ...params,
    projectId: params.projectId ?? params.project_id ?? rec.project_id,
    taskId: params.taskId ?? params.task_id ?? rec.session_id,
    sheet: params.sheet ?? rec.plan_at_start,
  });
  if (!frozen) {
    throw makePolicyError(
      'DESIGN_NOT_FROZEN',
      '当前录制未关联有效的冻结测试设计，禁止作为正式用例提交。',
    );
  }

  const startVer = params.designVersion ?? recBinding?.design_version ?? recPlanAtStart?.design_version;
  const startHash = cleanToken(
    params.designHash ?? recBinding?.design_hash ?? recPlanAtStart?.design_hash,
  );
  if (startVer != null && String(startVer) !== String(frozen.design_version)) {
    let unchangedInLineage = false;
    const reqVerNum = Number(startVer);
    const curVerNum = Number(frozen.design_version);
    if (Number.isInteger(reqVerNum) && reqVerNum >= 1 && Number.isInteger(curVerNum) && reqVerNum <= curVerNum) {
      const dp = getDesignPlan(frozen.project_id, {
        taskId: frozen.task_id,
        session: frozen.task_id,
        root: typeof params.root === 'string' ? params.root : workspace(),
      }) as unknown as Record<string, unknown>;
      const lineageMap = isPlainRecord(dp.case_lineage) ? dp.case_lineage : null;
      const entry = lineageMap && isPlainRecord(lineageMap[startBound]) ? lineageMap[startBound] : null;
      const minVerNum = Number(entry?.design_version ?? entry?.introduced_version ?? 0);
      if (minVerNum >= 1 && reqVerNum >= minVerNum) {
        unchangedInLineage = true;
      }
    }
    if (!unchangedInLineage) {
      throw makePolicyError(
        'DESIGN_VERSION_MISMATCH',
        `录制期间设计已升版（录制绑定 v${String(startVer)}，当前冻结 v${String(frozen.design_version)}），旧版录制不能充当新版通过证据。`,
      );
    }
  }
  if (startHash && startHash !== frozen.design_hash) {
    throw makePolicyError(
      'DESIGN_HASH_MISMATCH',
      '录制期间冻结设计哈希已变化，旧设计录制结果不能绑定到新版设计。',
    );
  }

  return { allowed: true, case_id: startBound, frozen };
}
