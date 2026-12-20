// Canonical pure leaf module for coverage mode intent, unified workflow phases, and write gating.

export const COVERAGE_MODES = Object.freeze(['targeted', 'full_coverage'] as const);
export type CoverageMode = (typeof COVERAGE_MODES)[number];

const EXPLICIT_FULL_COVERAGE_RE = /完整测试|全站测试|全面测试|全量测试|全面验收|全系统验收|full[\s_-]?coverage|entire\s+site|all\s+pages/i;
const EXPLICIT_TARGETED_RE = /(?:只|仅)(?:测|测试|验证|检查|回归|看|针对|排查)|单独(?:测|测试|验证)|targeted|single[\s_-]?page|smoke[\s_-]?only/i;
const PROJECT_LEVEL_FULL_RE = /(?:测试|验收|测一遍|测完|巡检)(?:这[个套]|整[个套])?(?:项目|系统|站点|应用|平台|网站)|(?:这[个套]|整[个套])(?:项目|系统|站点|应用|平台|网站).{0,12}(?:所有|全部|完整|全面|都测|测一遍|验收)|(?:所有|全部)(?:模块|功能|页面|菜单|路由).{0,8}(?:都测|测一遍|测完|测试|验收|覆盖)|test\s+(?:this|the)\s+(?:whole\s+|entire\s+)?(?:project|system|app|application|site)|all\s+(?:modules|features)/i;

export function detectCoverageMode(text: string): CoverageMode {
  const input = String(text || '').trim();
  if (!input) return 'targeted';
  if (EXPLICIT_FULL_COVERAGE_RE.test(input)) return 'full_coverage';
  if (EXPLICIT_TARGETED_RE.test(input)) return 'targeted';
  return PROJECT_LEVEL_FULL_RE.test(input) ? 'full_coverage' : 'targeted';
}

export function normalizeCoverageMode(value: unknown): CoverageMode {
  return value === 'full_coverage' ? 'full_coverage' : 'targeted';
}

export const WORKFLOW_PHASES = Object.freeze([
  'INITIALIZED',
  'DISCOVERING',
  'INVENTORY_READY',
  'DESIGNING',
  'DESIGN_REVIEWED',
  'FROZEN',
  'EXECUTING',
  'VERIFYING',
  'REPLAYING',
  'COMPLETED',
  'INCOMPLETE',
] as const);

export type WorkflowPhase = (typeof WORKFLOW_PHASES)[number];

const READ_ONLY_OPS: ReadonlySet<string> = new Set([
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
]);

const WRITE_OPS: ReadonlySet<string> = new Set([
  'write',
  'batch',
  'execute',
  'submit',
  'click',
  'dblclick',
  'fill',
  'type',
  'select',
  'check',
  'uncheck',
  'upload',
  'drag',
  'press',
  'dialog',
  'captcha',
]);

const FROZEN_OR_LATER_PHASES: ReadonlySet<string> = new Set([
  'FROZEN',
  'READY',
  'EXECUTING',
  'VERIFYING',
  'AUDITING',
  'REPLAYING',
  'COMPLETED',
]);

export interface WorkflowGateContext {
  phase?: string | null;
  coverage_mode?: CoverageMode | string | null;
  mode?: string | null;
  design_hash?: string | null;
  design_version?: number | string | null;
  frozen?: boolean;
  case_id?: string | null;
  design_id?: string | null;
  scenario_id?: string | null;
  is_login?: boolean;
  is_write?: boolean;
  strict?: boolean;
}

export interface WorkflowGateDecision {
  allowed: boolean;
  code: string;
  reason: string;
  required_phase: WorkflowPhase | null;
  coverage_mode: CoverageMode;
}

export interface WorkflowGateError extends Error {
  code: string;
  required_phase: WorkflowPhase | null;
  coverage_mode: CoverageMode;
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function makeDecision(
  allowed: boolean,
  code: string,
  reason: string,
  required_phase: WorkflowPhase | null,
  coverage_mode: CoverageMode,
  strict: boolean,
): WorkflowGateDecision {
  const decision: WorkflowGateDecision = {
    allowed,
    code,
    reason,
    required_phase,
    coverage_mode,
  };
  if (!allowed && strict) {
    const err = new Error(reason) as WorkflowGateError;
    err.code = code;
    err.required_phase = required_phase;
    err.coverage_mode = coverage_mode;
    throw err;
  }
  return decision;
}

export function assertWorkflowGate(
  op: string,
  ctx: WorkflowGateContext = {},
): WorkflowGateDecision {
  const normalizedOp = cleanStr(op).toLowerCase();
  const coverageMode = normalizeCoverageMode(ctx.coverage_mode);
  const strict = Boolean(ctx.strict);
  const mode = cleanStr(ctx.mode).toLowerCase();
  const phase = cleanStr(ctx.phase).toUpperCase();

  if (ctx.is_login) {
    return makeDecision(true, 'OK', '', null, coverageMode, strict);
  }

  const explicitWrite = ctx.is_write === true;
  const isReadOnly = !explicitWrite && READ_ONLY_OPS.has(normalizedOp);
  if (isReadOnly) {
    return makeDecision(true, 'OK', '', null, coverageMode, strict);
  }

  const isWriteOp = explicitWrite || WRITE_OPS.has(normalizedOp);
  if (!isWriteOp) {
    return makeDecision(true, 'OK', '', null, coverageMode, strict);
  }

  if (mode === 'explore') {
    return makeDecision(
      false,
      'EXPLORE_MODE_WRITE_FORBIDDEN',
      `探索模式（mode: explore）仅允许只读与导航操作，禁止执行写操作: ${normalizedOp || 'unknown'}；请先冻结设计并切换到 bound execute 模式。`,
      'FROZEN',
      coverageMode,
      strict,
    );
  }

  const hasDesignHash = Boolean(cleanStr(ctx.design_hash));
  const hasDesignVersion =
    ctx.design_version !== null
    && ctx.design_version !== undefined
    && ctx.design_version !== ''
    && String(ctx.design_version) !== '0';
  const isFrozen = Boolean(
    ctx.frozen
    || hasDesignHash
    || (hasDesignVersion && FROZEN_OR_LATER_PHASES.has(phase))
    || FROZEN_OR_LATER_PHASES.has(phase),
  );

  if (phase && !isFrozen) {
    return makeDecision(
      false,
      'DESIGN_NOT_FROZEN',
      `禁止在未冻结测试设计（当前阶段: ${phase}）时执行写操作: ${normalizedOp || 'unknown'}；请先完成 design.generate -> design.append -> design.review(freeze:true)。`,
      'FROZEN',
      coverageMode,
      strict,
    );
  }

  if (mode === 'execute') {
    const bound =
      cleanStr(ctx.case_id)
      || cleanStr(ctx.design_id)
      || cleanStr(ctx.scenario_id);
    if (!bound) {
      return makeDecision(
        false,
        'MISSING_DESIGN_BINDING',
        '正式业务执行录制（mode: execute）必须绑定非空 case_id / design_id 或 scenario_id',
        'EXECUTING',
        coverageMode,
        strict,
      );
    }
    if (!isFrozen) {
      return makeDecision(
        false,
        'DESIGN_NOT_FROZEN',
        '禁止在未冻结测试设计的情况下对页面执行正式业务写操作；请先通过 design.generate -> design.append -> design.review(freeze:true)（或 scope.set / plan.write）冻结测试设计并绑定用例后再执行。',
        'FROZEN',
        coverageMode,
        strict,
      );
    }
  }

  return makeDecision(true, 'OK', '', null, coverageMode, strict);
}
