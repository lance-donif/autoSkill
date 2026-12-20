type AnyRecord = Record<string, unknown>;

export interface AgentProfileMeta {
  readonly id: string;
  readonly name: string;
  readonly archetype: string;
  readonly description: string;
  readonly paramStyle: string;
  readonly operators: readonly string[];
}

export interface SeededRng {
  next: () => number;
  int: (maxExclusive: number) => number;
  chance: (probability: number) => boolean;
  pick: <T>(list: readonly T[]) => T;
  fork: (salt?: number) => SeededRng;
}

interface StepStatusFields {
  projectId: string | null;
  phase: string | null;
  plannedCases: number | null;
  publishedCases: number | null;
  unverifiedWrites: number | null;
  nextHint: string;
}

interface ProgressFields {
  savedCases: number;
  unverifiedWrites: number;
  assertFailed: boolean;
}

interface ParsedToolOutput {
  text: string;
  body: AnyRecord;
  trailerText: string;
  stepStatus: StepStatusFields | null;
  progress: ProgressFields | null;
  hasUnfinishedGate: boolean;
  hasUnpublishedWarn: boolean;
  isError: boolean;
  errorCode: string;
}

interface SnapshotControl {
  role: string;
  label: string;
  ref: string | null;
  target: string | null;
  raw: string;
}

interface AccountInfo {
  username: string;
  password: string;
  email: string;
  token: string;
}

interface ApiSpec {
  method: string;
  path: string;
  title: string;
  module: string;
  assertions: unknown;
  headers?: unknown;
  json?: unknown;
}

interface NormalizedBrief {
  baseUrl: string;
  entryUrl: string;
  businessUrl: string;
  explicitProjectId: string;
  moduleName: string;
  primaryAccount: AccountInfo;
  accounts: AccountInfo[];
  fillValue: string;
  grepKeyword: string;
  subagentCount: number;
  contextWindow: number;
  buildReport: boolean;
  apiSpecs: ApiSpec[];
}

interface ProfilePlan {
  profile: AgentProfileMeta;
  paramStyle: string;
  guessBeforeSnapshot: boolean;
  retryAndConflict: boolean;
  skipLifecycleGates: boolean;
  periodicCompaction: boolean;
  compactionInterval: number;
  concurrentSubagents: boolean;
  batchDesignAndCases: boolean;
  cursorPagination: boolean;
  injectErrorsAndHeal: boolean;
  longTaskWatermarks: boolean;
  maxSteps: number;
}

type ToolCallFn = (toolName: string, toolArgs: AnyRecord, opts?: AnyRecord) => Promise<unknown>;

interface NormalizedSimulator {
  raw: unknown;
  contextWindow: number | null;
  callTool: ToolCallFn;
  runPreStep: ((opts?: AnyRecord) => Promise<unknown>) | null;
  triggerHostCompaction: ((opts?: AnyRecord) => Promise<unknown>) | null;
  spawnSubagent: ((subId: string) => Promise<unknown>) | null;
  setUsedTokens: ((tokens: number, meta?: AnyRecord) => Promise<unknown>) | null;
}

interface AgentMemory {
  projectId: string | null;
  taskId: string | null;
  bindingId: string | null;
  phase: string;
  designVersion: unknown;
  designHash: string | null;
  activeCaseId: string | null;
  frozenCaseIds: string[];
  pendingUnknownWrites: AnyRecord[];
  currentUrl: string;
  controls: SnapshotControl[];
  snapshotTruncated: boolean;
  unverifiedWrites: number;
  loggedIn: boolean;
}

interface AuditEntry {
  step: number;
  agentId: string;
  phase: string;
  kind: string;
  tool: string;
  operation: string;
  requestId: string | null;
  ok: boolean;
  errorCode: string | null;
  unverifiedWrites: number;
  note: string;
}

interface AgentContext {
  profileId: string;
  agentId: string;
  sim: NormalizedSimulator;
  brief: NormalizedBrief;
  plan: ProfilePlan;
  rng: SeededRng;
  uiEnabled: boolean;
  apiEnabled: boolean;
  explicitBrowserSession: string;
  memory: AgentMemory;
  turn: number;
  stepsExecuted: number;
  stepsSinceCompaction: number;
  mutationsInjected: number;
  illegalCallsRejected: number;
  errorsSelfCorrected: number;
  compactionsRecovered: number;
  draftPolluted: boolean;
  testedAssertionGateSkip?: boolean;
  testedWrongAssertionHeal?: boolean;
  submittedCaseIds: string[];
  publishedCaseIds: string[];
  auditLog: AuditEntry[];
  nextRequestId: (operation: string) => string;
}

interface InvokeMeta {
  kind?: string;
  note?: string;
  expectReject?: boolean;
  skipPreStep?: boolean;
}

interface DesignCaseSpec {
  caseId: string;
  scenarioId: string;
  moduleName: string;
  type: string;
  method: string;
  outcome?: string;
  title: string;
}

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

const TRAILER_SPLIT_RE = /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行|压缩恢复状态)\])/;
const SNAPSHOT_LINE_RE = /^\s*(?:[+=]\s+)?(?:-\s+)?([A-Za-z][A-Za-z0-9_-]*)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;
const REF_ATTR_RE = /\bref=((?:f\d+)?e\d+)\b/i;
const RECOVERY_JSON_RE = /\[压缩恢复状态\]\s*(\{[^\n]+\})/;
const STEP_STATUS_LINE_RE = /\[步骤状态\][^\n]*/;
const PROGRESS_LINE_RE = /\[进度\][^\n]*/;
const GENERIC_ERROR_CODES = new Set(['http_error', 'tool_error', 'tool_exception', 'transport_error']);

export const NEGATIVE_TOAST_PATTERNS = Object.freeze([
  '失败',
  '错误',
  '无效',
  '异常',
  '拒绝',
  '禁止',
  '未授权',
  '超时',
  '崩溃',
  '不存在',
  '不能为空',
  '格式不正确',
  'error',
  'failed',
  'invalid',
  'denied',
  'forbidden',
  'unauthorized',
  'exception',
  'timeout',
]);

const NEGATIVE_TOAST_RE = /失败|错误|无效|异常|拒绝|禁止|未授权|超时|崩溃|不存在|不能为空|格式不正确|\b(?:error|fail|failed|invalid|denied|forbidden|unauthorized|exception|timeout)\b/i;
const LOGIN_USER_RE = /账号|用户|邮箱|手机|登录名|工号|user|account|email|login/i;
const LOGIN_PASS_RE = /密码|口令|pass|pwd/i;
const LOGIN_CAPTCHA_RE = /验证码|校验码|captcha|verify\s*code/i;
const LOGIN_BTN_RE = /登录|登入|进入系统|sign\s*in|log\s*in/i;
const NAV_LABEL_RE = /订单|商品|工单|客户|库存|退款|列表|管理|中心|工作台|orders|products|items|tickets|catalog/i;
const ACTION_BTN_RE = /新增|新建|创建|添加|保存|提交|查询|搜索|筛选|确认|create|add|new|save|submit|search|query/i;
const DANGER_BTN_RE = /退出|登出|注销|logout|sign\s*out/i;
const LANDMARK_ROLES = new Set(['heading', 'status', 'cell', 'row', 'table', 'region', 'main', 'navigation', 'button', 'link', 'tab', 'menuitem']);
const INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const CLICK_ROLES = new Set(['button', 'link', 'menuitem', 'tab']);

export const AGENT_PROFILES: readonly AgentProfileMeta[] = Object.freeze([
  Object.freeze({
    id: 'A01',
    name: '标准型',
    archetype: 'standard',
    description: '严格按 Skill 9 态生命周期操作：绑定/盘点 -> 设计生成与冻结 -> 登录/业务操作 + 显式断言 -> case.submit -> coverage.status/gaps -> regression.prepare',
    paramStyle: 'standard',
    operators: Object.freeze([]),
  }),
  Object.freeze({
    id: 'A02',
    name: '极简型',
    archetype: 'minimal',
    description: '只传最少必填参数，省略 session / project_id / 可选过滤项，依赖宿主绑定与默认会话补全',
    paramStyle: 'minimal',
    operators: Object.freeze(['minimal_params']),
  }),
  Object.freeze({
    id: 'A03',
    name: '冗余型',
    archetype: 'redundant',
    description: '传入完整可选参数、分页/过滤参数、显式会话与语义化幂等标识',
    paramStyle: 'redundant',
    operators: Object.freeze(['redundant_params', 'filtered_gaps_pagination']),
  }),
  Object.freeze({
    id: 'A04',
    name: '猜测型',
    archetype: 'guessing',
    description: '在 snapshot 前故意尝试猜测命令、裸 e12 与未知 testid=mock-guess-btn，验证被拦截且 draft 零污染后退回 snapshot 收敛',
    paramStyle: 'standard',
    operators: Object.freeze(['guess_before_snapshot']),
  }),
  Object.freeze({
    id: 'A05',
    name: '重试型',
    archetype: 'retrying',
    description: '模拟网络抖动或同 request_id 重复提交写操作验证幂等收据零重复入库，并验证同 request_id 异参触发 idempotency_conflict',
    paramStyle: 'standard',
    operators: Object.freeze(['idempotent_retry', 'idempotency_conflict']),
  }),
  Object.freeze({
    id: 'A06',
    name: '跳步型',
    archetype: 'skipping',
    description: '故意在未 design.review(freeze:true) 前尝试业务写动作、以及无断言直调 case.submit，验证生命周期门禁精准阻断后补齐前置步骤',
    paramStyle: 'standard',
    operators: Object.freeze(['skip_design_freeze_gate', 'skip_assertion_gate']),
  }),
  Object.freeze({
    id: 'A07',
    name: '遗忘型',
    archetype: 'forgetting',
    description: '每隔 2-3 步主动丢失本地记忆并触发宿主 triggerHostCompaction，仅凭注入的 [压缩恢复状态] 找回 project_id/design_version/active_case_id 继续完成任务',
    paramStyle: 'standard',
    operators: Object.freeze(['periodic_compaction_recovery']),
  }),
  Object.freeze({
    id: 'A08',
    name: '并发型',
    archetype: 'concurrent',
    description: '通过 spawnSubagent 派生多个并发子智能体，共享 project_id 但使用独立 subagentId 与账号租约并行提交 API/UI 用例，验证零串台与零 case_id 冲突',
    paramStyle: 'standard',
    operators: Object.freeze(['concurrent_subagents']),
  }),
  Object.freeze({
    id: 'A09',
    name: '批处理型',
    archetype: 'batching',
    description: '通过 design.append 批量追加多场景用例、批量执行多条 API/UI 校验并分页拉取 coverage.gaps',
    paramStyle: 'standard',
    operators: Object.freeze(['batch_design_append', 'batch_execution', 'cursor_gaps_pagination']),
  }),
  Object.freeze({
    id: 'A10',
    name: '纠错型',
    archetype: 'self_correcting',
    description: '注入错误断言词捕获 assertion_failed 后重发正确断言、注入脏点击后调 ["restart"] 清零 write_ops、遇到 stale_ref 自动重跑 ["snapshot"] 自愈收敛',
    paramStyle: 'standard',
    operators: Object.freeze(['dirty_click_restart', 'stale_ref_heal', 'assertion_failed_heal']),
  }),
  Object.freeze({
    id: 'A11',
    name: '长任务型',
    archetype: 'long_horizon',
    description: '模拟上下文水位从 20% -> 55% (B+C) -> 75% (C) -> 88% (minimal) 递增，使用 ["snapshot","--grep",...] 与 coverage.gaps cursor 游标分页完成长链路',
    paramStyle: 'standard',
    operators: Object.freeze(['progressive_watermarks', 'snapshot_grep_slice', 'cursor_gaps_pagination']),
  }),
  Object.freeze({
    id: 'A12',
    name: '混合型',
    archetype: 'hybrid',
    description: '基于固定 PRNG seed 确定性组合多种扰动算子并在有界步数内 100% 自愈收敛',
    paramStyle: 'hybrid',
    operators: Object.freeze([
      'guess_before_snapshot',
      'idempotent_retry',
      'idempotency_conflict',
      'skip_design_freeze_gate',
      'skip_assertion_gate',
      'periodic_compaction_recovery',
      'concurrent_subagents',
      'batch_design_append',
      'dirty_click_restart',
      'stale_ref_heal',
      'assertion_failed_heal',
      'progressive_watermarks',
    ]),
  }),
]);

const PROFILE_BY_ID = new Map(AGENT_PROFILES.map((item) => [item.id, item]));

export function createSeededRng(seed: number | string = 20261213): SeededRng {
  let state = (Number(seed) >>> 0) || 20261213;
  const nextUint32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const next = () => nextUint32() / 4294967296;
  const int = (maxExclusive: number): number => {
    const bound = Math.max(1, Math.trunc(Number(maxExclusive) || 1));
    return Math.floor(next() * bound);
  };
  const chance = (probability: number): boolean => next() < probability;
  const pick = <T,>(list: readonly T[]): T => list[int(list.length)]!;
  const fork = (salt = 1): SeededRng => createSeededRng((nextUint32() ^ (Math.imul(Number(salt) || 1, 2654435761) >>> 0)) >>> 0);
  return { next, int, chance, pick, fork };
}

export function isNegativeToastText(value: unknown): boolean {
  const clean = typeof value === 'string' ? value.trim() : '';
  return Boolean(clean) && NEGATIVE_TOAST_RE.test(clean);
}

function safeJsonParse(raw: unknown): unknown {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const cutIdx = trimmed.indexOf('\n[已按上下文预算截断');
    if (cutIdx <= 0) return null;
    try {
      return JSON.parse(trimmed.slice(0, cutIdx));
    } catch {
      return null;
    }
  }
}

function extractRawText(rawRes: unknown): string {
  if (typeof rawRes === 'string') return rawRes;
  const rec = asRecord(rawRes);
  if (typeof rec.text === 'string') return rec.text;
  if (Array.isArray(rec.content)) {
    return rec.content.map((part) => {
      const p = asRecord(part);
      return typeof p.text === 'string' ? p.text : '';
    }).join('\n');
  }
  if (rawRes && typeof rawRes === 'object') return JSON.stringify(rawRes);
  return '';
}

function parseStepStatusFields(statusLine: string): StepStatusFields | null {
  if (!statusLine) return null;
  const projMatch = /项目:([^\s|]+)/.exec(statusLine);
  const phaseMatch = /阶段:([^\s|]+)/.exec(statusLine);
  const planMatch = /(?:Excel计划|暂存):(\d+)条/.exec(statusLine);
  const pubMatch = /用例库:(\d+)条/.exec(statusLine);
  const writeMatch = /未入库写操作:(\d+)/.exec(statusLine);
  const nextMatch = /下一步:([^\n]+)/.exec(statusLine);
  const rawProj = projMatch?.[1] ?? '';
  return {
    projectId: rawProj && rawProj !== '未绑定' ? rawProj : null,
    phase: phaseMatch?.[1] ?? null,
    plannedCases: planMatch?.[1] ? Number.parseInt(planMatch[1], 10) : null,
    publishedCases: pubMatch?.[1] ? Number.parseInt(pubMatch[1], 10) : null,
    unverifiedWrites: writeMatch?.[1] ? Number.parseInt(writeMatch[1], 10) : null,
    nextHint: nextMatch?.[1]?.trim() ?? '',
  };
}

function parseProgressFields(progressLine: string): ProgressFields | null {
  if (!progressLine) return null;
  const savedMatch = /已保存\s+(\d+)\s+条/.exec(progressLine);
  const writesMatch = /本条已操作\s+(\d+)\s+步/.exec(progressLine);
  return {
    savedCases: savedMatch?.[1] ? Number.parseInt(savedMatch[1], 10) : 0,
    unverifiedWrites: writesMatch?.[1] ? Number.parseInt(writesMatch[1], 10) : 0,
    assertFailed: progressLine.includes('断言没通过'),
  };
}

function inferErrorCodeFromText(rawText: string): string {
  if (/idempotency_conflict|同一\s*request_id\s*已用于不同/.test(rawText)) return 'idempotency_conflict';
  if (/stale_ref|引用\s*@?(?:f\d+)?e\d+\s*已失效|target_drifted/i.test(rawText)) return 'stale_ref';
  if (/assertion_failed|断言未通过|断言没通过|最后一个断言没通过/i.test(rawText)) return 'assertion_failed';
  if (/DESIGN_NOT_FROZEN|未冻结测试设计|先冻结|未绑定冻结测试设计|design_not_frozen/i.test(rawText)) {
    return 'DESIGN_NOT_FROZEN';
  }
  if (/UNKNOWN_DESIGN_CASE|不存在用例编号/i.test(rawText)) return 'UNKNOWN_DESIGN_CASE';
  if (/MISSING_DESIGN_BINDING|MISSING_PRE_EXECUTION_CASE_BINDING|必须绑定非空\s*case_id/i.test(rawText)) {
    return 'MISSING_DESIGN_BINDING';
  }
  if (/NO_ASSERTION|缺少.*断言|没有.*断言|还没有录到任何操作|assertionless/i.test(rawText)) {
    return 'assertion_required';
  }
  if (/cursor_invalid|分页游标/i.test(rawText)) return 'cursor_invalid';
  if (/未观测到的\s*testid|Unknown ref|Unknown command|validation_error|不是有效元素选择器/i.test(rawText)) {
    return 'validation_error';
  }
  return '';
}

function classifyResponseError(rawRes: unknown, body: AnyRecord, rawText: string): { isError: boolean; errorCode: string } {
  const resRec = asRecord(rawRes);
  const bodyErr = body.error;
  const bodyErrRec = asRecord(bodyErr);
  const explicitCode =
    (typeof resRec.code === 'string' && resRec.code)
    || (typeof body.code === 'string' && body.code)
    || (typeof bodyErrRec.code === 'string' && bodyErrRec.code)
    || '';
  const succeededExplicitly = body.ok === true || body.request_state === 'completed';
  const failedByBody =
    body.ok === false
    || body.request_state === 'failed'
    || (!succeededExplicitly && Boolean(typeof bodyErr === 'string' && bodyErr.trim()));
  const isError = Boolean(resRec.isError) || failedByBody;
  if (!isError) return { isError: false, errorCode: '' };
  const specificCode = explicitCode && !GENERIC_ERROR_CODES.has(explicitCode) ? explicitCode : '';
  const inferred = specificCode || inferErrorCodeFromText(rawText) || explicitCode || 'tool_error';
  return { isError: true, errorCode: inferred };
}

export function parseRenderedToolOutput(rawRes: unknown): ParsedToolOutput {
  const text = extractRawText(rawRes);
  const splitIdx = text.search(TRAILER_SPLIT_RE);
  const headText = splitIdx === -1 ? text : text.slice(0, splitIdx);
  const trailerText = splitIdx === -1 ? '' : text.slice(splitIdx);
  const body = asRecord(safeJsonParse(headText));
  const stepStatus = parseStepStatusFields(STEP_STATUS_LINE_RE.exec(trailerText)?.[0] ?? '');
  const progress = parseProgressFields(PROGRESS_LINE_RE.exec(trailerText)?.[0] ?? '');
  const hasUnfinishedGate = trailerText.includes('[未完成门禁]');
  const hasUnpublishedWarn = trailerText.includes('[未入库告警]');
  const { isError, errorCode } = classifyResponseError(rawRes, body, text);
  return {
    text,
    body,
    trailerText,
    stepStatus,
    progress,
    hasUnfinishedGate,
    hasUnpublishedWarn,
    isError,
    errorCode,
  };
}

export function parseSnapshotControls(snapshotText: unknown): SnapshotControl[] {
  if (typeof snapshotText !== 'string' || !snapshotText.trim() || snapshotText.trim() === '页面没有变化') {
    return [];
  }
  const controls: SnapshotControl[] = [];
  for (const rawLine of snapshotText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('…')) continue;
    const match = SNAPSHOT_LINE_RE.exec(rawLine);
    if (!match) continue;
    const role = (match[1] ?? '').toLowerCase();
    const label = (match[2] ?? '').replaceAll('\\"', '"').trim();
    const refMatch = REF_ATTR_RE.exec(match[3] ?? '');
    const ref = refMatch?.[1] ?? null;
    controls.push({
      role,
      label,
      ref,
      target: ref ? `@${ref}` : null,
      raw: trimmed,
    });
  }
  return controls;
}

function collectTextsFromMessages(input: unknown): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  const rec = asRecord(input);
  const chunks: string[] = [];
  if (typeof rec.recoveryText === 'string') chunks.push(rec.recoveryText);
  if (typeof rec.text === 'string') chunks.push(rec.text);
  const messages = Array.isArray(rec.messages) ? rec.messages : [];
  for (const msg of messages) {
    const m = asRecord(msg);
    if (typeof m.text === 'string') chunks.push(m.text);
    const content = Array.isArray(m.content) ? m.content : [];
    for (const part of content) {
      const p = asRecord(part);
      if (typeof p.text === 'string') chunks.push(p.text);
    }
  }
  return chunks.join('\n');
}

function parseCompactionRecoveryFromText(rawInput: unknown): AnyRecord | null {
  const combined = collectTextsFromMessages(rawInput);
  const match = RECOVERY_JSON_RE.exec(combined);
  if (match?.[1]) {
    const parsed = safeJsonParse(match[1]);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as AnyRecord;
  }
  const fallbackParsed = asRecord(safeJsonParse(combined));
  const data = asRecord(fallbackParsed.data);
  if (data.lifecycle && typeof data.lifecycle === 'object') return asRecord(data.lifecycle);
  if (fallbackParsed.lifecycle && typeof fallbackParsed.lifecycle === 'object') return asRecord(fallbackParsed.lifecycle);
  return null;
}

function findLoginControls(controls: SnapshotControl[]) {
  const withRef = controls.filter((c) => Boolean(c.ref));
  const passCtrl = withRef.find((c) => INPUT_ROLES.has(c.role) && LOGIN_PASS_RE.test(c.label)) ?? null;
  const userCtrl = withRef.find((c) => c !== passCtrl && INPUT_ROLES.has(c.role) && LOGIN_USER_RE.test(c.label))
    ?? (passCtrl ? withRef.find((c) => c !== passCtrl && INPUT_ROLES.has(c.role) && !LOGIN_CAPTCHA_RE.test(c.label)) ?? null : null);
  const captchaCtrl = withRef.find((c) => INPUT_ROLES.has(c.role) && LOGIN_CAPTCHA_RE.test(c.label)) ?? null;
  const submitCtrl = withRef.find((c) => CLICK_ROLES.has(c.role) && LOGIN_BTN_RE.test(c.label)) ?? null;
  if (!passCtrl || !submitCtrl) return null;
  return { userCtrl, passCtrl, captchaCtrl, submitCtrl };
}

function findBusinessControls(controls: SnapshotControl[]) {
  const withRef = controls.filter((c) => Boolean(c.ref) && !isNegativeToastText(c.label));
  const navCtrl = withRef.find((c) => ['menuitem', 'tab', 'link'].includes(c.role) && NAV_LABEL_RE.test(c.label) && !DANGER_BTN_RE.test(c.label)) ?? null;
  const inputCtrl = withRef.find((c) => INPUT_ROLES.has(c.role) && !LOGIN_PASS_RE.test(c.label) && !LOGIN_CAPTCHA_RE.test(c.label)) ?? null;
  const actionBtnCtrl = withRef.find((c) => CLICK_ROLES.has(c.role) && ACTION_BTN_RE.test(c.label) && !DANGER_BTN_RE.test(c.label) && !LOGIN_BTN_RE.test(c.label))
    ?? withRef.find((c) => c.role === 'button' && !DANGER_BTN_RE.test(c.label) && !LOGIN_BTN_RE.test(c.label))
    ?? null;
  const secondaryBtnCtrl = withRef.find((c) => c !== actionBtnCtrl && CLICK_ROLES.has(c.role) && !DANGER_BTN_RE.test(c.label)) ?? actionBtnCtrl;
  return { navCtrl, inputCtrl, actionBtnCtrl, secondaryBtnCtrl };
}

function pickPositiveAssertionTarget(controls: SnapshotControl[], preferredSubstring = '') {
  const safeControls = controls.filter(
    (c) => Boolean(c.ref) && Boolean(c.label) && !isNegativeToastText(c.label),
  );
  if (preferredSubstring && !isNegativeToastText(preferredSubstring)) {
    const hit = safeControls.find((c) => c.label.includes(preferredSubstring));
    if (hit) return { target: hit.target, expected: preferredSubstring, label: hit.label };
  }
  const landmark = safeControls.find((c) => LANDMARK_ROLES.has(c.role)) ?? safeControls[0] ?? null;
  if (landmark) {
    const cleanExpected = landmark.label.replace(/…$/, '').trim().slice(0, 24) || landmark.label;
    return { target: landmark.target, expected: cleanExpected, label: landmark.label };
  }
  const textOnly = controls.find((c) => Boolean(c.label) && !isNegativeToastText(c.label));
  if (textOnly) {
    const snippet = textOnly.label.replace(/…$/, '').trim().slice(0, 20);
    return { target: 'css=body', expected: snippet, label: textOnly.label };
  }
  return null;
}

function buildSubagentAccounts(rawAccounts: unknown): AccountInfo[] {
  const defaults: AccountInfo[] = [1, 2, 3, 4].map((idx) => {
    const tag = String(idx).padStart(2, '0');
    return {
      username: `mock_tester_${tag}`,
      password: `mock-pass-${tag}`,
      email: `mock_tester_${tag}@shop.example.test`,
      token: `mock-token-${tag}`,
    };
  });
  if (!Array.isArray(rawAccounts) || !rawAccounts.length) return defaults;
  return rawAccounts.map((acc, idx) => {
    const rec = asRecord(acc);
    const fallback = defaults[idx % defaults.length]!;
    return {
      username: typeof rec.username === 'string' && rec.username ? rec.username : fallback.username,
      password: typeof rec.password === 'string' && rec.password ? rec.password : fallback.password,
      email: typeof rec.email === 'string' && rec.email ? rec.email : fallback.email,
      token: typeof rec.token === 'string' && rec.token ? rec.token : fallback.token,
    };
  });
}

function extractPathFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.pathname || '/'}${parsed.search || ''}`;
  } catch {
    return '/';
  }
}

function normalizeApiSpecs(brief: AnyRecord, baseUrl: string, moduleName: string): ApiSpec[] {
  const rawList = Array.isArray(brief.apiCases)
    ? brief.apiCases
    : Array.isArray(brief.apiEndpoints)
      ? brief.apiEndpoints
      : [];
  if (rawList.length > 0) {
    return rawList.map((entry, idx): ApiSpec => {
      if (typeof entry === 'string') {
        return {
          method: 'GET',
          path: entry,
          title: `验证接口可访问性_${idx + 1}`,
          module: moduleName,
          assertions: { status: 200, body_not_contains: '__mock_fatal_500__' },
        };
      }
      const rec = asRecord(entry);
      return {
        method: String(rec.method || 'GET').toUpperCase(),
        path: String(rec.path || rec.url || '/'),
        title: String(rec.title || `验证业务接口_${idx + 1}`),
        module: String(rec.module || moduleName),
        assertions: rec.assertions ?? { status: Number(rec.status || 200), body_not_contains: '__mock_fatal_500__' },
        ...(rec.headers ? { headers: rec.headers } : {}),
        ...(rec.json !== undefined ? { json: rec.json } : {}),
      };
    });
  }
  const fallbackPath = extractPathFromUrl(baseUrl);
  return [
    {
      method: 'GET',
      path: fallbackPath,
      title: '验证站点主入口 HTTP 响应契约',
      module: moduleName,
      assertions: { status: 200, body_not_contains: '__mock_fatal_500__' },
    },
    {
      method: 'GET',
      path: fallbackPath,
      title: '验证站点主入口业务报文非异常态',
      module: moduleName,
      assertions: { status: 200, body_not_contains: '__mock_unhandled_error__' },
    },
  ];
}

function normalizeTaskBrief(taskBrief: unknown, seed: number, profileTag = 'a01'): NormalizedBrief {
  const brief = asRecord(taskBrief);
  const creds = asRecord(brief.credentials);
  const baseUrl = String(brief.baseUrl || brief.url || brief.targetUrl || 'https://shop.example.test');
  const entryUrl = String(brief.loginUrl || brief.entryUrl || baseUrl);
  const businessUrl = String(brief.businessUrl || baseUrl);
  const moduleName = String(brief.module || brief.moduleName || '订单管理');
  const accounts = buildSubagentAccounts(brief.accounts);
  const firstAcc = accounts[0]!;
  const primaryAccount: AccountInfo = {
    username: String(creds.username || brief.username || firstAcc.username),
    password: String(creds.password || brief.password || firstAcc.password),
    email: String(creds.email || brief.email || firstAcc.email),
    token: String(creds.token || brief.token || firstAcc.token),
  };
  const suffix = String(Math.abs(Number(seed) || 20261213) % 10000).padStart(4, '0');
  return {
    baseUrl,
    entryUrl,
    businessUrl,
    explicitProjectId: typeof brief.projectId === 'string' ? brief.projectId.trim() : '',
    moduleName,
    primaryAccount,
    accounts,
    fillValue: String(brief.fillValue || brief.inputValue || `mock_order_${profileTag}_${suffix}`),
    grepKeyword: String(brief.grepKeyword || '订单'),
    subagentCount: Math.max(2, Math.min(4, Number(brief.subagentCount) || 3)),
    contextWindow: Number(brief.contextWindow) > 0 ? Number(brief.contextWindow) : 128_000,
    buildReport: brief.buildReport === true,
    apiSpecs: normalizeApiSpecs(brief, baseUrl, moduleName),
  };
}

function deriveProfilePlan(profileId: string, rng: SeededRng): ProfilePlan {
  const meta = PROFILE_BY_ID.get(profileId);
  if (!meta) {
    throw new Error(`Unknown agent profile: ${profileId}`);
  }
  if (profileId !== 'A12') {
    return {
      profile: meta,
      paramStyle: meta.paramStyle,
      guessBeforeSnapshot: profileId === 'A04',
      retryAndConflict: profileId === 'A05',
      skipLifecycleGates: profileId === 'A06',
      periodicCompaction: profileId === 'A07',
      compactionInterval: 2 + rng.int(2),
      concurrentSubagents: profileId === 'A08',
      batchDesignAndCases: profileId === 'A09',
      cursorPagination: profileId === 'A03' || profileId === 'A09' || profileId === 'A11',
      injectErrorsAndHeal: profileId === 'A10',
      longTaskWatermarks: profileId === 'A11',
      maxSteps: 96,
    };
  }
  const paramStyle = rng.pick(['minimal', 'standard', 'redundant']);
  const pool = [
    'guessBeforeSnapshot',
    'retryAndConflict',
    'skipLifecycleGates',
    'periodicCompaction',
    'concurrentSubagents',
    'batchDesignAndCases',
    'injectErrorsAndHeal',
    'longTaskWatermarks',
  ];
  const selected = new Set<string>();
  for (const key of pool) {
    if (rng.chance(0.55)) selected.add(key);
  }
  while (selected.size < 4) {
    selected.add(rng.pick(pool));
  }
  return {
    profile: meta,
    paramStyle,
    guessBeforeSnapshot: selected.has('guessBeforeSnapshot'),
    retryAndConflict: selected.has('retryAndConflict'),
    skipLifecycleGates: selected.has('skipLifecycleGates'),
    periodicCompaction: selected.has('periodicCompaction'),
    compactionInterval: 3 + rng.int(2),
    concurrentSubagents: selected.has('concurrentSubagents'),
    batchDesignAndCases: selected.has('batchDesignAndCases'),
    cursorPagination: selected.has('batchDesignAndCases') || selected.has('longTaskWatermarks'),
    injectErrorsAndHeal: selected.has('injectErrorsAndHeal'),
    longTaskWatermarks: selected.has('longTaskWatermarks'),
    maxSteps: 110,
  };
}

function normalizeSimulator(simulator: unknown, toolCaller: unknown): NormalizedSimulator {
  const simRec = asRecord(simulator);
  const caller: ToolCallFn | null =
    typeof simRec.callTool === 'function'
      ? (name, args, opts) => (simRec.callTool as ToolCallFn)(name, args, opts)
      : typeof simRec.toolCaller === 'function'
        ? (name, args, opts) => (simRec.toolCaller as ToolCallFn)(name, args, opts)
        : typeof simulator === 'function'
          ? (name, args, opts) => (simulator as ToolCallFn)(name, args, opts)
          : typeof toolCaller === 'function'
            ? (name, args, opts) => (toolCaller as ToolCallFn)(name, args, opts)
            : null;
  if (!caller) {
    throw new Error('runAgentProfile requires simulator.callTool or toolCaller');
  }
  return {
    raw: simulator,
    contextWindow: Number(simRec.contextWindow) > 0 ? Number(simRec.contextWindow) : null,
    callTool: caller,
    runPreStep: typeof simRec.runPreStep === 'function'
      ? (opts) => (simRec.runPreStep as (o?: AnyRecord) => Promise<unknown>)(opts)
      : null,
    triggerHostCompaction: typeof simRec.triggerHostCompaction === 'function'
      ? (opts) => (simRec.triggerHostCompaction as (o?: AnyRecord) => Promise<unknown>)(opts)
      : null,
    spawnSubagent: typeof simRec.spawnSubagent === 'function'
      ? (subId) => (simRec.spawnSubagent as (id: string) => Promise<unknown>)(subId)
      : null,
    setUsedTokens: typeof simRec.setUsedTokens === 'function'
      ? (tokens, meta) => (simRec.setUsedTokens as (t: number, m?: AnyRecord) => Promise<unknown>)(tokens, meta)
      : null,
  };
}

function createInitialMemory(brief: NormalizedBrief): AgentMemory {
  return {
    projectId: brief.explicitProjectId || null,
    taskId: null,
    bindingId: null,
    phase: 'INITIALIZED',
    designVersion: null,
    designHash: null,
    activeCaseId: null,
    frozenCaseIds: [],
    pendingUnknownWrites: [],
    currentUrl: brief.entryUrl,
    controls: [],
    snapshotTruncated: false,
    unverifiedWrites: 0,
    loggedIn: false,
  };
}

function addUniqueStrings(targetList: string[], incoming: unknown): void {
  if (!Array.isArray(incoming)) return;
  for (const item of incoming) {
    const rec = asRecord(item);
    const id = typeof item === 'string' ? item.trim() : String(rec.case_id ?? rec.id ?? '').trim();
    if (id && !targetList.includes(id)) targetList.push(id);
  }
}

function syncIdentityAndPhaseFromBody(memory: AgentMemory, body: AnyRecord, stepStatus: StepStatusFields | null): void {
  const data = asRecord(body.data);
  const identity = asRecord(body.identity);
  const binding = asRecord(data.binding);
  const lifecycle = asRecord(data.lifecycle);
  const proj =
    stepStatus?.projectId
    || (typeof identity.project_id === 'string' ? identity.project_id : null)
    || (typeof data.project_id === 'string' ? data.project_id : null)
    || (typeof binding.project_id === 'string' ? binding.project_id : null)
    || null;
  if (proj && (!memory.projectId || !proj.startsWith('proj-127-0-0-1-'))) {
    memory.projectId = proj;
  } else if (proj && !memory.projectId) {
    memory.projectId = proj;
  }
  const tid =
    identity.task_session_id
    || data.task_id
    || binding.task_session_id
    || null;
  if (tid) memory.taskId = String(tid);
  const bind = identity.binding_id || binding.id || binding.binding_id || null;
  if (bind) memory.bindingId = String(bind);
  const phase =
    lifecycle.phase
    || data.lifecycle_phase
    || data.phase
    || stepStatus?.phase
    || null;
  if (phase) memory.phase = String(phase).toUpperCase();
}

function syncDesignAndSnapshotFromBody(memory: AgentMemory, body: AnyRecord): void {
  const data = asRecord(body.data);
  const lifecycle = asRecord(data.lifecycle);
  const freeze = asRecord(data.freeze);
  const freezeDesign = asRecord(freeze.design);
  const currentCase = asRecord(data.current_case);
  const ver = data.design_version ?? lifecycle.design_version ?? freeze.design_version;
  if (ver !== undefined && ver !== null) memory.designVersion = ver;
  const hash = data.design_hash ?? lifecycle.design_hash ?? freeze.design_hash;
  if (typeof hash === 'string' && hash) memory.designHash = hash;
  const activeCase = data.active_case_id ?? currentCase.case_id ?? currentCase.id;
  if (typeof activeCase === 'string' && activeCase) memory.activeCaseId = activeCase;
  addUniqueStrings(memory.frozenCaseIds, freezeDesign.cases ?? data.cases ?? data.frozen_case_ids);
  if (typeof data.url === 'string' && data.url) memory.currentUrl = data.url;
  if (typeof data.origin === 'string' && data.origin) memory.currentUrl = data.origin;
  if (typeof data.snapshot === 'string') {
    const parsedControls = parseSnapshotControls(data.snapshot);
    if (parsedControls.length > 0) {
      memory.controls = parsedControls;
    }
    memory.snapshotTruncated = data.snapshot.includes('中间省略') || data.partial === true;
  } else if (Array.isArray(data.changes)) {
    const added = parseSnapshotControls(data.changes.join('\n'));
    if (added.length > 0) memory.controls = added;
  }
}

function syncCaseReceiptsFromParsed(ctx: AgentContext, parsed: ParsedToolOutput, operation: string): void {
  const data = asRecord(parsed.body.data);
  if (parsed.stepStatus?.unverifiedWrites !== null && parsed.stepStatus?.unverifiedWrites !== undefined) {
    ctx.memory.unverifiedWrites = parsed.stepStatus.unverifiedWrites;
  } else if (parsed.progress) {
    ctx.memory.unverifiedWrites = parsed.progress.unverifiedWrites;
  }
  if (operation !== 'case.submit' || parsed.isError) return;
  if (typeof data.case_id === 'string' && data.case_id) {
    addUniqueStrings(ctx.submittedCaseIds, [data.case_id]);
  }
  addUniqueStrings(ctx.submittedCaseIds, data.case_ids);
  addUniqueStrings(ctx.submittedCaseIds, data.published_ids);
  addUniqueStrings(ctx.submittedCaseIds, data.resolved_case_ids);
  addUniqueStrings(ctx.publishedCaseIds, data.published_ids);
  addUniqueStrings(ctx.publishedCaseIds, data.resolved_case_ids);
  ctx.memory.unverifiedWrites = 0;
}

function buildBrowserArgs(ctx: AgentContext, rawCmdArgs: string[]): AnyRecord {
  if (ctx.plan.paramStyle === 'minimal') {
    return { args: rawCmdArgs };
  }
  if (ctx.plan.paramStyle === 'redundant') {
    return {
      args: rawCmdArgs,
      session: ctx.explicitBrowserSession,
      headed: false,
      timeout: 45,
      insecure_tls: false,
      ...(ctx.memory.projectId ? { project_id: ctx.memory.projectId } : {}),
    };
  }
  return { args: rawCmdArgs };
}

function buildTaskArgs(ctx: AgentContext, operation: string, basePayload: AnyRecord = {}, requestIdOverride = ''): { operation: string; request_id: string; binding_id?: string; payload?: AnyRecord } {
  const reqId = requestIdOverride || ctx.nextRequestId(operation);
  if (ctx.plan.paramStyle === 'minimal') {
    const hasKeys = Object.keys(basePayload).length > 0;
    return hasKeys
      ? { operation, request_id: reqId, payload: basePayload }
      : { operation, request_id: reqId };
  }
  if (ctx.plan.paramStyle === 'redundant') {
    const enrichedPayload = {
      ...(ctx.memory.projectId ? { project_id: ctx.memory.projectId } : {}),
      ...(ctx.memory.taskId ? { task_id: ctx.memory.taskId } : {}),
      ...(operation === 'case.submit' && basePayload.kind !== 'api' && ctx.uiEnabled
        ? { browser_session: ctx.explicitBrowserSession }
        : {}),
      ...(ctx.memory.designVersion !== null && ['design.review', 'design.append', 'regression.prepare'].includes(operation)
        ? { design_version: ctx.memory.designVersion }
        : {}),
      ...(ctx.memory.designHash && ['design.review', 'regression.prepare'].includes(operation)
        ? { design_hash: ctx.memory.designHash }
        : {}),
      ...basePayload,
    };
    return {
      operation,
      request_id: reqId,
      ...(ctx.memory.bindingId ? { binding_id: ctx.memory.bindingId } : {}),
      payload: enrichedPayload,
    };
  }
  return {
    operation,
    request_id: reqId,
    payload: basePayload,
  };
}

async function rawCallToolSafe(sim: NormalizedSimulator, toolName: string, toolArgs: AnyRecord, agentId: string): Promise<unknown> {
  try {
    const out = await sim.callTool(toolName, toolArgs, { agentId, subagentId: agentId });
    return out ?? { text: '{}', isError: false };
  } catch (error) {
    const errRec = asRecord(error);
    const code = typeof errRec.code === 'string' && errRec.code ? errRec.code : 'tool_exception';
    const message = String(errRec.message ?? error);
    return {
      isError: true,
      code,
      text: JSON.stringify({ ok: false, code, error: { code, message } }),
    };
  }
}

async function invokeTool(ctx: AgentContext, toolName: string, toolArgs: AnyRecord, meta: InvokeMeta = {}): Promise<ParsedToolOutput> {
  if (ctx.stepsExecuted >= ctx.plan.maxSteps) {
    throw new Error(`Exceeded bounded step budget (${ctx.plan.maxSteps}) for profile ${ctx.profileId}`);
  }
  ctx.turn += 1;
  ctx.stepsExecuted += 1;
  ctx.stepsSinceCompaction += 1;
  if (ctx.sim.runPreStep && !meta.skipPreStep) {
    await ctx.sim.runPreStep({ turn: ctx.turn, agentId: ctx.agentId });
  }
  const rawRes = await rawCallToolSafe(ctx.sim, toolName, toolArgs, ctx.agentId);
  const parsed = parseRenderedToolOutput(rawRes);
  const rawArgs = Array.isArray(toolArgs.args) ? toolArgs.args : [];
  const opLabel = toolName === 'autoskill_browser'
    ? `browser.${String(rawArgs[0] ?? 'raw')}`
    : String(toolArgs.operation ?? toolArgs.resource ?? toolName);

  syncIdentityAndPhaseFromBody(ctx.memory, parsed.body, parsed.stepStatus);
  syncDesignAndSnapshotFromBody(ctx.memory, parsed.body);
  syncCaseReceiptsFromParsed(ctx, parsed, typeof toolArgs.operation === 'string' ? toolArgs.operation : '');

  if (meta.expectReject && parsed.isError) {
    ctx.illegalCallsRejected += 1;
  }
  ctx.auditLog.push({
    step: ctx.auditLog.length + 1,
    agentId: ctx.agentId,
    phase: ctx.memory.phase,
    kind: meta.kind || 'normal',
    tool: toolName,
    operation: opLabel,
    requestId: typeof toolArgs.request_id === 'string' ? toolArgs.request_id : null,
    ok: !parsed.isError,
    errorCode: parsed.errorCode || null,
    unverifiedWrites: ctx.memory.unverifiedWrites,
    note: meta.note || '',
  });
  return parsed;
}

function wipeLocalAgentMemory(memory: AgentMemory, fallbackUrl: string): void {
  memory.projectId = null;
  memory.taskId = null;
  memory.bindingId = null;
  memory.designVersion = null;
  memory.designHash = null;
  memory.activeCaseId = null;
  memory.frozenCaseIds = [];
  memory.pendingUnknownWrites = [];
  memory.controls = [];
  memory.currentUrl = fallbackUrl;
}

function applyCheckpointToMemory(memory: AgentMemory, checkpoint: AnyRecord | null): boolean {
  if (!checkpoint || typeof checkpoint !== 'object') return false;
  if (checkpoint.project_id) memory.projectId = String(checkpoint.project_id);
  if (checkpoint.task_id) memory.taskId = String(checkpoint.task_id);
  if (checkpoint.binding_id) memory.bindingId = String(checkpoint.binding_id);
  if (checkpoint.phase) memory.phase = String(checkpoint.phase).toUpperCase();
  if (checkpoint.design_version !== undefined && checkpoint.design_version !== null) {
    memory.designVersion = checkpoint.design_version;
  }
  if (checkpoint.design_hash) memory.designHash = String(checkpoint.design_hash);
  if (checkpoint.active_case_id) memory.activeCaseId = String(checkpoint.active_case_id);
  addUniqueStrings(memory.frozenCaseIds, checkpoint.frozen_case_ids);
  if (Array.isArray(checkpoint.pending_unknown_writes)) {
    memory.pendingUnknownWrites = checkpoint.pending_unknown_writes.map((p) => asRecord(p));
  }
  return Boolean(
    checkpoint.project_id
    || checkpoint.task_id
    || checkpoint.phase
    || checkpoint.design_version !== undefined
    || checkpoint.active_case_id,
  );
}

async function maybeTriggerPeriodicCompaction(ctx: AgentContext, { allowSnapshotRefresh = true } = {}): Promise<void> {
  if (!ctx.plan.periodicCompaction) return;
  if (ctx.stepsSinceCompaction < ctx.plan.compactionInterval) return;
  ctx.stepsSinceCompaction = 0;
  ctx.mutationsInjected += 1;

  const savedLoggedIn = ctx.memory.loggedIn;
  wipeLocalAgentMemory(ctx.memory, ctx.brief.entryUrl);
  ctx.memory.loggedIn = savedLoggedIn;

  let checkpoint: AnyRecord | null = null;
  if (ctx.sim.triggerHostCompaction) {
    const compactOut = await ctx.sim.triggerHostCompaction({
      agentId: ctx.agentId,
      turn: ctx.turn,
      tier: '128k',
    });
    checkpoint = parseCompactionRecoveryFromText(compactOut);
  }
  if (!checkpoint && ctx.sim.runPreStep) {
    ctx.turn += 1;
    const preOut = await ctx.sim.runPreStep({ turn: ctx.turn, agentId: ctx.agentId });
    checkpoint = parseCompactionRecoveryFromText(preOut);
  }
  if (!checkpoint) {
    const ctxRead = await invokeTool(
      ctx,
      'autoskill_read',
      { resource: 'context' },
      { kind: 'compaction_fallback_read', note: 'recover checkpoint via context read', skipPreStep: true },
    );
    const ctxLifecycle = asRecord(ctxRead.body.data).lifecycle;
    checkpoint = parseCompactionRecoveryFromText(ctxRead.text) ?? (ctxLifecycle && typeof ctxLifecycle === 'object' ? asRecord(ctxLifecycle) : null);
  }

  const restored = applyCheckpointToMemory(ctx.memory, checkpoint);
  for (const pending of ctx.memory.pendingUnknownWrites) {
    if (pending?.request_id) {
      await invokeTool(
        ctx,
        'autoskill_read',
        { resource: 'operation', query: { request_id: String(pending.request_id) } },
        { kind: 'reconcile_unknown_write', note: `reconcile ${pending.request_id}` },
      );
    }
  }
  ctx.memory.pendingUnknownWrites = [];
  if (allowSnapshotRefresh && ctx.uiEnabled) {
    const snapRes = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['snapshot']),
      { kind: 'compaction_refresh_snapshot', note: 'refresh live @eN after compaction' },
    );
    await ensureFullSnapshotIfUnchanged(ctx, snapRes, 'compaction_refresh_full_snapshot');
  }
  if (restored || ctx.memory.projectId) {
    ctx.compactionsRecovered += 1;
    ctx.errorsSelfCorrected += 1;
  }
}

async function advanceWatermarkIfEnabled(ctx: AgentContext, ratio: number, stage: string): Promise<void> {
  if (!ctx.plan.longTaskWatermarks || !ctx.sim.setUsedTokens) return;
  const win = ctx.sim.contextWindow ?? ctx.brief.contextWindow;
  const tokens = Math.round(win * ratio);
  await ctx.sim.setUsedTokens(tokens, { ratio, stage, contextWindow: win });
  ctx.auditLog.push({
    step: ctx.auditLog.length + 1,
    agentId: ctx.agentId,
    phase: ctx.memory.phase,
    kind: 'watermark',
    tool: 'host.tokenMeter',
    operation: `watermark.${Math.round(ratio * 100)}pct`,
    requestId: null,
    ok: true,
    errorCode: null,
    unverifiedWrites: ctx.memory.unverifiedWrites,
    note: `context usage set to ${tokens}/${win} (${stage})`,
  });
}

async function runPreSnapshotGuesses(ctx: AgentContext): Promise<void> {
  if (!ctx.plan.guessBeforeSnapshot || !ctx.uiEnabled) return;
  const guesses = [
    { args: ['click', 'e12'], note: 'bare ref e12 before snapshot' },
    { args: ['click', 'testid=mock-guess-btn'], note: 'unobserved testid=mock-guess-btn before snapshot' },
  ];
  for (const item of guesses) {
    ctx.mutationsInjected += 1;
    const res = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, item.args),
      { kind: 'fault_injection', expectReject: true, note: item.note },
    );
    if (!res.isError && ctx.memory.unverifiedWrites > 0) {
      ctx.draftPolluted = true;
    }
    if (res.isError) {
      ctx.errorsSelfCorrected += 1;
    }
  }
}

async function ensureFullSnapshotIfUnchanged(ctx: AgentContext, snapRes: ParsedToolOutput, kind = 'snapshot_full'): Promise<void> {
  if (ctx.memory.controls.length > 0) return;
  if (asRecord(snapRes.body.data).unchanged === true || snapRes.text.includes('"--full"')) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['snapshot', '--full']),
      { kind, note: 'follow tool hint ["snapshot","--full"] to reload @eN controls' },
    );
  }
}

async function refreshSnapshotSmart(ctx: AgentContext, { preferGrep = false } = {}): Promise<void> {
  if (!ctx.uiEnabled) return;
  const shouldGrep = preferGrep || (ctx.plan.longTaskWatermarks && ctx.memory.snapshotTruncated);
  if (shouldGrep) {
    const grepped = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['snapshot', '--grep', ctx.brief.grepKeyword]),
      { kind: 'snapshot_grep', note: `slice snapshot by --grep ${ctx.brief.grepKeyword}` },
    );
    if (!grepped.isError && ctx.memory.controls.some((c) => Boolean(c.ref))) {
      return;
    }
  }
  const snapRes = await invokeTool(
    ctx,
    'autoskill_browser',
    buildBrowserArgs(ctx, ['snapshot']),
    { kind: 'snapshot', note: 'full dynamic snapshot for @eN resolution' },
  );
  await ensureFullSnapshotIfUnchanged(ctx, snapRes);
}

async function performLoginFlowIfDetected(ctx: AgentContext, account: AccountInfo = ctx.brief.primaryAccount): Promise<boolean> {
  if (!ctx.uiEnabled || ctx.memory.loggedIn) return false;
  const loginForm = findLoginControls(ctx.memory.controls);
  if (!loginForm) return false;

  if (loginForm.userCtrl?.target) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['fill', loginForm.userCtrl.target, account.username]),
      { note: `fill username via dynamic ${loginForm.userCtrl.target}` },
    );
  }
  await invokeTool(
    ctx,
    'autoskill_browser',
    buildBrowserArgs(ctx, ['fill', loginForm.passCtrl.target!, account.password]),
    { note: `fill password via dynamic ${loginForm.passCtrl.target}` },
  );
  if (loginForm.captchaCtrl?.target) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['captcha', 'auto', loginForm.captchaCtrl.target]),
      { note: `solve captcha via dynamic ${loginForm.captchaCtrl.target}` },
    );
  }
  await invokeTool(
    ctx,
    'autoskill_browser',
    buildBrowserArgs(ctx, ['click', loginForm.submitCtrl.target!]),
    { note: `click login via dynamic ${loginForm.submitCtrl.target}` },
  );
  await refreshSnapshotSmart(ctx);

  const positive = pickPositiveAssertionTarget(ctx.memory.controls);
  if (positive) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['assert', 'contains', positive.target!, positive.expected]),
      { note: `assert positive landing on ${positive.target}` },
    );
  } else {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['assert', 'url_contains', '/']),
      { note: 'assert landing url_contains /' },
    );
  }

  const loginRes = await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'case.submit', {
      as_login: true,
      module: '登录认证',
      title: '验证测试账号正常登录进入首页',
      steps: ['1. 输入测试账号与密码并点击登录'],
      expected: ['1. 成功进入系统主页并展示业务区域'],
    }),
    { note: 'submit reusable login prerequisite' },
  );
  if (!loginRes.isError) ctx.memory.loggedIn = true;
  return !loginRes.isError;
}

function buildDiscoveredControlsPayload(ctx: AgentContext): AnyRecord[] {
  const interactive = ctx.memory.controls.filter(
    (c) =>
      Boolean(c.ref)
      && (INPUT_ROLES.has(c.role) || CLICK_ROLES.has(c.role))
      && !isNegativeToastText(c.label)
      && !DANGER_BTN_RE.test(c.label),
  );
  if (interactive.length > 0) {
    return interactive.slice(0, 6).map((ctrl, idx) => ({
      feature_id: 'F01',
      role: ctrl.role,
      label: ctrl.label || `${ctrl.role}_${idx + 1}`,
      selector: `[data-ref="${ctrl.ref}"]`,
    }));
  }
  return ctx.brief.apiSpecs.map((spec) => ({
    feature_id: 'F01',
    role: 'button',
    label: `${spec.method} ${spec.path}`,
    selector: spec.path,
  }));
}

async function runDiscoveryPhase(ctx: AgentContext): Promise<void> {
  await advanceWatermarkIfEnabled(ctx, 0.2, 'B');
  if (ctx.uiEnabled) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['open', ctx.brief.entryUrl]),
      { note: 'open entry url and auto-bind project' },
    );
    await runPreSnapshotGuesses(ctx);
    await refreshSnapshotSmart(ctx);
    await performLoginFlowIfDetected(ctx);
    const biz = findBusinessControls(ctx.memory.controls);
    if (biz.navCtrl && !biz.inputCtrl && !biz.actionBtnCtrl) {
      await invokeTool(
        ctx,
        'autoskill_browser',
        buildBrowserArgs(ctx, ['click', biz.navCtrl.target!]),
        { note: `navigate via menu ${biz.navCtrl.target}` },
      );
      await refreshSnapshotSmart(ctx);
    }
  } else {
    await invokeTool(ctx, 'autoskill_read', { resource: 'context' }, { note: 'read host binding context' });
  }

  const visibleControls = buildDiscoveredControlsPayload(ctx);
  await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'inventory.scan', {
      url: ctx.memory.currentUrl || ctx.brief.businessUrl,
      module: ctx.brief.moduleName,
      visible_controls: visibleControls,
    }),
    { note: 'scan discovered controls into inventory' },
  );
  if (ctx.plan.paramStyle !== 'minimal') {
    await invokeTool(
      ctx,
      'autoskill_task',
      buildTaskArgs(ctx, 'inventory.next', {}),
      { note: 'fetch next pending inventory feature' },
    );
  }
  await maybeTriggerPeriodicCompaction(ctx);
}

function appendDesignCaseEntry(
  scenarios: AnyRecord[],
  cases: AnyRecord[],
  { caseId, scenarioId, moduleName, type, method, outcome = 'accept', title }: DesignCaseSpec,
): void {
  scenarios.push({
    scenario_id: scenarioId,
    id: scenarioId,
    feature_id: 'F01',
    module: moduleName,
    type,
    method,
    expect_outcome: outcome,
    name: title,
    title,
    expected: `${title}符合预期`,
  });
  cases.push({
    case_id: caseId,
    id: caseId,
    feature_id: 'F01',
    scenario_id: scenarioId,
    module: moduleName,
    title,
    preconditions: '已进入目标业务模块',
    steps: [`1. 在${moduleName}执行操作并校验响应`],
    expected: [`1. ${title}结果正确且无异常报错`],
  });
}

function buildPlannedDesignPayload(ctx: AgentContext): { features: AnyRecord[]; scenarios: AnyRecord[]; cases: AnyRecord[] } {
  const moduleName = ctx.brief.moduleName;
  const features: AnyRecord[] = [{ feature_id: 'F01', id: 'F01', module: moduleName, name: `${moduleName}核心业务` }];
  const scenarios: AnyRecord[] = [];
  const cases: AnyRecord[] = [];

  const uiCount = ctx.uiEnabled ? (ctx.plan.batchDesignAndCases ? 2 : 1) : 0;
  for (let i = 1; i <= uiCount; i += 1) {
    const num = String(i).padStart(3, '0');
    appendDesignCaseEntry(scenarios, cases, {
      caseId: `TC-UI-${num}`,
      scenarioId: `F01.${i === 1 ? 'EQUIVALENCE' : 'STATE_TRANSITION'}.UI_${num}`,
      moduleName,
      type: '正常',
      method: i === 1 ? 'equivalence' : 'state_transition',
      outcome: 'accept',
      title: `验证${moduleName}核心交互闭环_${i}`,
    });
  }

  const apiCount = ctx.apiEnabled ? (ctx.plan.batchDesignAndCases ? Math.min(2, ctx.brief.apiSpecs.length) : 1) : 0;
  for (let i = 1; i <= apiCount; i += 1) {
    const num = String(i).padStart(3, '0');
    const spec = ctx.brief.apiSpecs[i - 1]!;
    appendDesignCaseEntry(scenarios, cases, {
      caseId: `TC-API-${num}`,
      scenarioId: `F01.EQUIVALENCE.API_${num}`,
      moduleName,
      type: '正常',
      method: 'equivalence',
      outcome: 'accept',
      title: spec.title,
    });
  }

  appendDesignCaseEntry(scenarios, cases, {
    caseId: 'TC-BND-001',
    scenarioId: 'F01.BOUNDARY.REJECT_001',
    moduleName,
    type: '异常',
    method: 'boundary',
    outcome: 'reject',
    title: `验证${moduleName}空值与非法参数边界拦截`,
  });

  appendDesignCaseEntry(scenarios, cases, {
    caseId: 'TC-ST-001',
    scenarioId: 'F01.STATE_TRANSITION.REJECT_001',
    moduleName,
    type: '异常',
    method: 'state_transition',
    outcome: 'reject',
    title: `验证${moduleName}非法状态转换拒绝保护`,
  });

  if (ctx.plan.concurrentSubagents) {
    for (let s = 0; s < ctx.brief.subagentCount; s += 1) {
      const tag = String(s + 1).padStart(2, '0');
      if (ctx.apiEnabled) {
        appendDesignCaseEntry(scenarios, cases, {
          caseId: `TC-SUB${tag}-API-001`,
          scenarioId: `F01.EQUIVALENCE.SUB${tag}_API`,
          moduleName,
          type: '正常',
          method: 'equivalence',
          outcome: 'accept',
          title: `并发子智能体_subagent-${tag}_接口核验`,
        });
      }
      if (ctx.uiEnabled && (!ctx.apiEnabled || s === 0)) {
        appendDesignCaseEntry(scenarios, cases, {
          caseId: `TC-SUB${tag}-UI-001`,
          scenarioId: `F01.EQUIVALENCE.SUB${tag}_UI`,
          moduleName,
          type: '正常',
          method: 'equivalence',
          outcome: 'accept',
          title: `并发子智能体_subagent-${tag}_页面核验`,
        });
      }
    }
  }
  return { features, scenarios, cases };
}

async function runPreFreezeGateSkipTest(ctx: AgentContext): Promise<void> {
  if (!ctx.plan.skipLifecycleGates) return;
  ctx.mutationsInjected += 1;
  if (ctx.uiEnabled) {
    const biz = findBusinessControls(ctx.memory.controls);
    const target = biz.inputCtrl?.target || biz.actionBtnCtrl?.target || 'testid=mock-unfrozen-input';
    const cmd = biz.inputCtrl ? ['fill', target, 'mock_before_freeze'] : ['click', target];
    const skipped = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, cmd),
      { kind: 'fault_injection', expectReject: true, note: 'attempt business write before design.review(freeze:true)' },
    );
    if (skipped.isError) {
      ctx.errorsSelfCorrected += 1;
      return;
    }
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['restart']),
      { kind: 'self_heal', note: 'clean draft after unexpected pre-freeze write' },
    );
    await refreshSnapshotSmart(ctx);
    return;
  }
  const skippedTask = await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'case.submit', {
      case_id: 'TC-UNFROZEN-01',
      plan: 'TC-001',
      module: ctx.brief.moduleName,
      title: '未冻结设计越权提交测试',
      steps: ['1. 未冻结直接提交'],
      expected: ['1. 生命周期门禁拦截'],
    }),
    { kind: 'fault_injection', expectReject: true, note: 'attempt planned case.submit before design freeze' },
  );
  if (skippedTask.isError) ctx.errorsSelfCorrected += 1;
}

async function exerciseIdempotentAppendRetries(ctx: AgentContext, appendArgs: { operation: string; request_id: string; binding_id?: string; payload?: AnyRecord }): Promise<void> {
  if (!ctx.plan.retryAndConflict) return;
  ctx.mutationsInjected += 1;
  await invokeTool(
    ctx,
    'autoskill_task',
    appendArgs,
    { kind: 'idempotent_retry', note: `replay identical request_id=${appendArgs.request_id}` },
  );

  ctx.mutationsInjected += 1;
  const conflictingArgs = {
    ...appendArgs,
    payload: {
      ...appendArgs.payload,
      cases: [
        {
          case_id: 'TC-CONFLICT-999',
          feature_id: 'F01',
          scenario_id: 'F01.S999',
          module: ctx.brief.moduleName,
          title: '异参复用同一 request_id 冲突探测',
          preconditions: '已登录',
          steps: ['1. 触发幂等冲突校验'],
          expected: ['1. 被 idempotency_conflict 拒绝'],
        },
      ],
    },
  };
  const conflictRes = await invokeTool(
    ctx,
    'autoskill_task',
    conflictingArgs,
    { kind: 'fault_injection', expectReject: true, note: `same request_id=${appendArgs.request_id} with mutated payload` },
  );
  if (conflictRes.isError) {
    ctx.errorsSelfCorrected += 1;
  }
}

async function runDesignAndFreezePhase(ctx: AgentContext): Promise<ParsedToolOutput> {
  await runPreFreezeGateSkipTest(ctx);

  await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'design.generate', {}),
    { note: 'generate deterministic test scenarios from inventory' },
  );

  const plannedDesign = buildPlannedDesignPayload(ctx);
  const appendArgs = buildTaskArgs(ctx, 'design.append', plannedDesign);
  await invokeTool(
    ctx,
    'autoskill_task',
    appendArgs,
    { note: `append ${plannedDesign.cases.length} planned design cases` },
  );
  addUniqueStrings(ctx.memory.frozenCaseIds, plannedDesign.cases);
  await exerciseIdempotentAppendRetries(ctx, appendArgs);

  const finalFreeze = await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'design.review', {
      freeze: true,
      ...(ctx.plan.paramStyle === 'redundant' ? { approved: true, feedback: '评审通过并冻结全部计划用例' } : {}),
    }),
    { note: 'freeze complete design plan before execution' },
  );
  await maybeTriggerPeriodicCompaction(ctx);
  return finalFreeze;
}

async function runUiErrorCorrectionDecorators(ctx: AgentContext): Promise<void> {
  if (!ctx.plan.injectErrorsAndHeal || !ctx.uiEnabled) return;

  const biz0 = findBusinessControls(ctx.memory.controls);
  const dirtyTarget = biz0.inputCtrl?.target || biz0.secondaryBtnCtrl?.target;
  if (dirtyTarget) {
    ctx.mutationsInjected += 1;
    const dirtyCmd = biz0.inputCtrl ? ['fill', dirtyTarget, 'mock_dirty_scratch'] : ['click', dirtyTarget];
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, dirtyCmd),
      { kind: 'fault_injection', note: 'dirty exploratory write before restart' },
    );
    const restartRes = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['restart']),
      { kind: 'self_heal', note: 'reset write_ops to 0 via ["restart"]' },
    );
    if (!restartRes.isError) {
      ctx.memory.unverifiedWrites = 0;
      ctx.errorsSelfCorrected += 1;
    }
    await refreshSnapshotSmart(ctx);
  }

  ctx.mutationsInjected += 1;
  const staleRes = await invokeTool(
    ctx,
    'autoskill_browser',
    buildBrowserArgs(ctx, ['click', '@e999']),
    { kind: 'fault_injection', expectReject: true, note: 'trigger stale_ref / unknown ref @e999' },
  );
  if (staleRes.isError) {
    await refreshSnapshotSmart(ctx);
    ctx.errorsSelfCorrected += 1;
  }
}

async function submitCaseWithMinimalFallback(ctx: AgentContext, basePayload: AnyRecord, plannedCaseId: string, label: string) {
  const isMinimal = ctx.plan.paramStyle === 'minimal';
  const payload = isMinimal
    ? basePayload
    : {
        case_id: plannedCaseId,
        ...(ctx.memory.projectId && basePayload.kind === 'api' ? { project_id: ctx.memory.projectId } : {}),
        ...(ctx.memory.taskId ? { task_id: ctx.memory.taskId } : {}),
        ...basePayload,
      };
  let submitArgs = buildTaskArgs(ctx, 'case.submit', payload);
  let res = await invokeTool(ctx, 'autoskill_task', submitArgs, { note: label });
  if (
    res.isError
    && isMinimal
    && ['DESIGN_NOT_FROZEN', 'MISSING_DESIGN_BINDING', 'UNKNOWN_DESIGN_CASE'].includes(res.errorCode)
  ) {
    submitArgs = buildTaskArgs(ctx, 'case.submit', {
      case_id: plannedCaseId,
      ...(ctx.memory.projectId && basePayload.kind === 'api' ? { project_id: ctx.memory.projectId } : {}),
      ...(ctx.memory.taskId ? { task_id: ctx.memory.taskId } : {}),
      ...basePayload,
    });
    res = await invokeTool(
      ctx,
      'autoskill_task',
      submitArgs,
      { kind: 'minimal_binding_complement', note: `${label} (with host task_id/case_id)` },
    );
  }
  return { submitArgs, res };
}

async function executeOneUiBusinessCase(ctx: AgentContext, caseOrdinal = 1): Promise<void> {
  await refreshSnapshotSmart(ctx, { preferGrep: ctx.plan.longTaskWatermarks && caseOrdinal > 1 });
  await performLoginFlowIfDetected(ctx);

  const biz = findBusinessControls(ctx.memory.controls);
  const fillVal = `${ctx.brief.fillValue}_${caseOrdinal}`;
  if (biz.inputCtrl?.target) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['fill', biz.inputCtrl.target, fillVal]),
      { note: `fill business input via dynamic ${biz.inputCtrl.target}` },
    );
  }
  if (biz.actionBtnCtrl?.target) {
    await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['click', biz.actionBtnCtrl.target]),
      { note: `click business button via dynamic ${biz.actionBtnCtrl.target}` },
    );
  }
  await refreshSnapshotSmart(ctx);

  const plannedCaseId = `TC-UI-${String(caseOrdinal).padStart(3, '0')}`;
  if (ctx.plan.skipLifecycleGates && !ctx.testedAssertionGateSkip) {
    ctx.testedAssertionGateSkip = true;
    ctx.mutationsInjected += 1;
    const prematureSubmit = await invokeTool(
      ctx,
      'autoskill_task',
      buildTaskArgs(ctx, 'case.submit', {
        case_id: plannedCaseId,
        ...(ctx.memory.taskId ? { task_id: ctx.memory.taskId } : {}),
        ...(!ctx.memory.loggedIn ? { no_login: true } : {}),
        module: ctx.brief.moduleName,
        title: `无断言跳步提交探测_${caseOrdinal}`,
        steps: ['1. 执行业务操作但省略显式断言'],
        expected: ['1. 门禁拦截无断言提交'],
      }),
      { kind: 'fault_injection', expectReject: true, note: 'attempt case.submit without explicit browser assert' },
    );
    if (prematureSubmit.isError) {
      ctx.errorsSelfCorrected += 1;
    }
  }

  const positive = pickPositiveAssertionTarget(ctx.memory.controls, fillVal);
  const assertTarget = positive?.target || 'css=body';
  const assertExpected = positive?.expected || ctx.brief.moduleName;

  if (ctx.plan.injectErrorsAndHeal && !ctx.testedWrongAssertionHeal) {
    ctx.testedWrongAssertionHeal = true;
    ctx.mutationsInjected += 1;
    const wrongAssert = await invokeTool(
      ctx,
      'autoskill_browser',
      buildBrowserArgs(ctx, ['assert', 'contains', assertTarget, '__MOCK_IMPOSSIBLE_TEXT_999__']),
      { kind: 'fault_injection', expectReject: true, note: 'inject wrong assertion text to trigger assertion_failed' },
    );
    if (wrongAssert.isError) {
      await refreshSnapshotSmart(ctx);
      ctx.errorsSelfCorrected += 1;
    }
  }

  await invokeTool(
    ctx,
    'autoskill_browser',
    buildBrowserArgs(ctx, ['assert', 'contains', assertTarget!, assertExpected]),
    { note: `explicit positive assertion on ${assertTarget}` },
  );

  const { submitArgs } = await submitCaseWithMinimalFallback(
    ctx,
    {
      ...(!ctx.memory.loggedIn ? { no_login: true } : {}),
      module: ctx.brief.moduleName,
      title: `验证${ctx.brief.moduleName}核心交互闭环_${caseOrdinal}`,
      steps: [`1. 在${ctx.brief.moduleName}页面输入测试数据并执行操作`],
      expected: [`1. 页面正常展示预期内容「${assertExpected}」`],
    },
    plannedCaseId,
    `submit verified UI case ${plannedCaseId}`,
  );

  if (ctx.plan.retryAndConflict && caseOrdinal === 1) {
    ctx.mutationsInjected += 1;
    await invokeTool(
      ctx,
      'autoskill_task',
      submitArgs,
      { kind: 'idempotent_retry', note: `replay identical case.submit request_id=${submitArgs.request_id}` },
    );
    await invokeTool(
      ctx,
      'autoskill_read',
      { resource: 'operation', query: { request_id: submitArgs.request_id } },
      { kind: 'receipt_verify', note: `verify operation receipt ${submitArgs.request_id}` },
    );
  }
  await maybeTriggerPeriodicCompaction(ctx);
}

async function executeApiCases(ctx: AgentContext, specs: ApiSpec[], idPrefix = 'TC-API'): Promise<void> {
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    const caseId = `${idPrefix}-${String(i + 1).padStart(3, '0')}`;
    const basePayload = {
      kind: 'api',
      no_login: true,
      ...(ctx.plan.paramStyle !== 'minimal' ? { feature_id: 'F01' } : {}),
      module: spec.module,
      title: spec.title,
      method: spec.method,
      path: spec.path,
      assertions: spec.assertions,
      ...(spec.headers ? { headers: spec.headers } : {}),
      ...(spec.json !== undefined ? { json: spec.json } : {}),
      steps: [`1. 发送 ${spec.method} ${spec.path} 请求`],
      expected: ['1. 返回预期 HTTP 状态码且业务响应断言通过'],
    };
    const { submitArgs, res } = await submitCaseWithMinimalFallback(
      ctx,
      basePayload,
      caseId,
      `submit API case ${caseId}`,
    );
    if (ctx.plan.injectErrorsAndHeal && !ctx.uiEnabled && i === 0) {
      ctx.mutationsInjected += 1;
      const badTask = await invokeTool(
        ctx,
        'autoskill_task',
        { operation: 'unknown.op', request_id: ctx.nextRequestId('bad') },
        { kind: 'fault_injection', expectReject: true, note: 'inject invalid task operation in api-only mode' },
      );
      if (badTask.isError) ctx.errorsSelfCorrected += 1;
    }
    if (!res.isError && ctx.plan.retryAndConflict && i === 0 && !ctx.uiEnabled) {
      ctx.mutationsInjected += 1;
      await invokeTool(
        ctx,
        'autoskill_task',
        submitArgs,
        { kind: 'idempotent_retry', note: `idempotent API case.submit replay ${submitArgs.request_id}` },
      );
      ctx.mutationsInjected += 1;
      const conflictRes = await invokeTool(
        ctx,
        'autoskill_task',
        {
          ...submitArgs,
          payload: { ...submitArgs.payload, title: `${basePayload.title}_异参冲突` },
        },
        { kind: 'fault_injection', expectReject: true, note: 'trigger idempotency_conflict on API case.submit' },
      );
      if (conflictRes.isError) ctx.errorsSelfCorrected += 1;
    }
    await maybeTriggerPeriodicCompaction(ctx);
  }
}

function buildChildSimulator(parentSim: NormalizedSimulator, spawned: unknown, subId: string): NormalizedSimulator {
  if (typeof asRecord(spawned).callTool === 'function') {
    return normalizeSimulator(spawned, null);
  }
  if (typeof spawned === 'function') {
    return normalizeSimulator(null, spawned);
  }
  return {
    ...parentSim,
    callTool: (name, args, opts = {}) =>
      parentSim.callTool(name, args, {
        ...opts,
        agentId: subId,
        subagentId: subId,
        ...(spawned && typeof spawned === 'object' ? { agent: spawned } : {}),
      }),
    runPreStep: parentSim.runPreStep
      ? (opts = {}) => parentSim.runPreStep!({ ...opts, agentId: subId, subagentId: subId })
      : null,
  };
}

async function runSingleSubagentWorker(parentCtx: AgentContext, subIndex: number): Promise<AgentContext> {
  const tag = String(subIndex + 1).padStart(2, '0');
  const subId = `subagent-${tag}`;
  const spawned = parentCtx.sim.spawnSubagent ? await parentCtx.sim.spawnSubagent(subId) : null;
  const childSim = buildChildSimulator(parentCtx.sim, spawned, subId);
  const account = parentCtx.brief.accounts[subIndex % parentCtx.brief.accounts.length]!;
  let reqSeq = 0;
  const subCtx: AgentContext = {
    profileId: parentCtx.profileId,
    agentId: subId,
    sim: childSim,
    brief: parentCtx.brief,
    plan: {
      ...parentCtx.plan,
      paramStyle: 'redundant',
      periodicCompaction: false,
      retryAndConflict: false,
      skipLifecycleGates: false,
      injectErrorsAndHeal: false,
      longTaskWatermarks: false,
    },
    rng: parentCtx.rng.fork(subIndex + 101),
    uiEnabled: parentCtx.uiEnabled,
    apiEnabled: parentCtx.apiEnabled,
    explicitBrowserSession: `sub-sess-${tag}`,
    memory: {
      ...createInitialMemory(parentCtx.brief),
      projectId: parentCtx.memory.projectId,
      taskId: parentCtx.memory.taskId,
      designVersion: parentCtx.memory.designVersion,
      designHash: parentCtx.memory.designHash,
      phase: 'EXECUTING',
    },
    turn: 0,
    stepsExecuted: 0,
    stepsSinceCompaction: 0,
    mutationsInjected: 0,
    illegalCallsRejected: 0,
    errorsSelfCorrected: 0,
    compactionsRecovered: 0,
    draftPolluted: false,
    submittedCaseIds: [],
    publishedCaseIds: [],
    auditLog: [],
    nextRequestId: (op) => {
      reqSeq += 1;
      const short = String(op || 'req').replace(/[^a-z]/gi, '').slice(0, 4) || 'req';
      return `${subId}-${short}-${reqSeq}`;
    },
  };

  if (subCtx.apiEnabled) {
    const baseSpec = parentCtx.brief.apiSpecs[subIndex % parentCtx.brief.apiSpecs.length]!;
    const subSpec = {
      ...baseSpec,
      title: `并发子智能体_${subId}_接口核验 (${account.username})`,
    };
    await executeApiCases(subCtx, [subSpec], `TC-SUB${tag}-API`);
  }
  if (subCtx.uiEnabled && (!subCtx.apiEnabled || subIndex === 0)) {
    await invokeTool(
      subCtx,
      'autoskill_browser',
      {
        args: ['open', parentCtx.brief.entryUrl],
        session: subCtx.explicitBrowserSession,
        ...(parentCtx.memory.projectId ? { project_id: parentCtx.memory.projectId } : {}),
      },
      { note: `${subId} open isolated browser session` },
    );
    await refreshSnapshotSmart(subCtx);
    await performLoginFlowIfDetected(subCtx, account);
    const subBiz = findBusinessControls(subCtx.memory.controls);
    const subFillVal = `${parentCtx.brief.fillValue}_sub${tag}`;
    if (subBiz.inputCtrl?.target) {
      await invokeTool(
        subCtx,
        'autoskill_browser',
        { args: ['fill', subBiz.inputCtrl.target, subFillVal], session: subCtx.explicitBrowserSession },
        { note: `${subId} fill isolated input` },
      );
    }
    if (subBiz.actionBtnCtrl?.target) {
      await invokeTool(
        subCtx,
        'autoskill_browser',
        { args: ['click', subBiz.actionBtnCtrl.target], session: subCtx.explicitBrowserSession },
        { note: `${subId} click isolated button` },
      );
    }
    await refreshSnapshotSmart(subCtx);
    const positive = pickPositiveAssertionTarget(subCtx.memory.controls, subFillVal);
    const target = positive?.target || 'css=body';
    const expected = positive?.expected || parentCtx.brief.moduleName;
    await invokeTool(
      subCtx,
      'autoskill_browser',
      { args: ['assert', 'contains', target, expected], session: subCtx.explicitBrowserSession },
      { note: `${subId} isolated positive UI assertion` },
    );
    await invokeTool(
      subCtx,
      'autoskill_task',
      {
        operation: 'case.submit',
        request_id: subCtx.nextRequestId('submit'),
        payload: {
          ...(parentCtx.memory.projectId ? { project_id: parentCtx.memory.projectId } : {}),
          ...(parentCtx.memory.taskId ? { task_id: parentCtx.memory.taskId } : {}),
          browser_session: subCtx.explicitBrowserSession,
          ...(!subCtx.memory.loggedIn ? { no_login: true } : {}),
          case_id: `TC-SUB${tag}-UI-001`,
          module: parentCtx.brief.moduleName,
          title: `并发子智能体_${subId}_页面核验 (${account.username})`,
          steps: [`1. ${subId} 使用租约账号 ${account.username} 打开业务页核验`],
          expected: [`1. 页面展示预期元素「${expected}」且无会话串台`],
        },
      },
      { note: `${subId} submit isolated UI case` },
    );
    await invokeTool(
      subCtx,
      'autoskill_browser',
      { args: ['close'], session: subCtx.explicitBrowserSession },
      { note: `${subId} close isolated browser session` },
    );
  }
  return subCtx;
}

async function runConcurrentSubagentsIfEnabled(ctx: AgentContext): Promise<void> {
  if (!ctx.plan.concurrentSubagents) return;
  const indices = Array.from({ length: ctx.brief.subagentCount }, (_, idx) => idx);
  const subResults = await Promise.all(indices.map((idx) => runSingleSubagentWorker(ctx, idx)));
  for (const sub of subResults) {
    ctx.stepsExecuted += sub.stepsExecuted;
    if (sub.memory.unverifiedWrites > 0) ctx.draftPolluted = true;
    addUniqueStrings(ctx.submittedCaseIds, sub.submittedCaseIds);
    addUniqueStrings(ctx.publishedCaseIds, sub.publishedCaseIds);
    for (const entry of sub.auditLog) {
      ctx.auditLog.push({ ...entry, step: ctx.auditLog.length + 1 });
    }
  }
}

async function runExecutionPhase(ctx: AgentContext): Promise<void> {
  await advanceWatermarkIfEnabled(ctx, 0.55, 'B+C');

  if (ctx.uiEnabled) {
    await runUiErrorCorrectionDecorators(ctx);
    const uiCaseTotal = ctx.plan.batchDesignAndCases ? 2 : 1;
    for (let idx = 1; idx <= uiCaseTotal; idx += 1) {
      if (idx === 2) await advanceWatermarkIfEnabled(ctx, 0.75, 'C');
      await executeOneUiBusinessCase(ctx, idx);
    }
  }

  if (ctx.plan.longTaskWatermarks && !ctx.plan.batchDesignAndCases) {
    await advanceWatermarkIfEnabled(ctx, 0.75, 'C');
    await refreshSnapshotSmart(ctx, { preferGrep: true });
  }

  if (ctx.apiEnabled) {
    const apiCount = ctx.plan.batchDesignAndCases ? Math.min(2, ctx.brief.apiSpecs.length) : 1;
    await executeApiCases(ctx, ctx.brief.apiSpecs.slice(0, apiCount), 'TC-API');
  }

  await runConcurrentSubagentsIfEnabled(ctx);
}

async function runAuditAndRegressionPhase(ctx: AgentContext): Promise<void> {
  await advanceWatermarkIfEnabled(ctx, 0.88, 'minimal');

  await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'coverage.status', {}),
    { note: 'audit coverage matrix status' },
  );

  const initialGapsPayload = ctx.plan.cursorPagination
    ? {
        limit: 2,
        ...(ctx.plan.paramStyle === 'redundant' ? { priorities: ['P0', 'P1', 'P2'] } : {}),
      }
    : {};
  let gapsRes = await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'coverage.gaps', initialGapsPayload),
    { note: 'fetch coverage gaps page 1' },
  );

  let pageGuard = 0;
  while (ctx.plan.cursorPagination && pageGuard < 4) {
    const gapsData = asRecord(gapsRes.body.data);
    const pageMeta = asRecord(gapsData.page ?? asRecord(gapsData.gaps).page);
    const nextCursor = typeof pageMeta.next_cursor === 'string' ? pageMeta.next_cursor : '';
    if (!pageMeta.has_more || !nextCursor) break;
    pageGuard += 1;
    gapsRes = await invokeTool(
      ctx,
      'autoskill_task',
      buildTaskArgs(ctx, 'coverage.gaps', {
        ...initialGapsPayload,
        cursor: nextCursor,
      }),
      { kind: 'cursor_page', note: `fetch coverage.gaps cursor page ${pageGuard + 1}` },
    );
  }

  const regRes = await invokeTool(
    ctx,
    'autoskill_task',
    buildTaskArgs(ctx, 'regression.prepare', {}),
    { note: 'prepare regression impact and schedule' },
  );

  if (ctx.brief.buildReport) {
    await invokeTool(
      ctx,
      'autoskill_task',
      buildTaskArgs(ctx, 'report.build', { reason: '按任务范围完成自动化覆盖与回归准备' }),
      { note: 'build final delivery report' },
    );
  }
  if (!regRes.isError) {
    ctx.memory.phase = 'COMPLETED';
  }
}

export interface RunAgentProfileOptions {
  profileId?: string;
  simulator?: unknown;
  toolCaller?: unknown;
  taskBrief?: unknown;
  mode?: string;
  seed?: number;
}

export async function runAgentProfile({
  profileId = 'A01',
  simulator,
  toolCaller,
  taskBrief,
  mode = 'api_and_ui',
  seed = 20261213,
}: RunAgentProfileOptions = {}) {
  const normalizedId = String(profileId || 'A01').trim().toUpperCase();
  const numericSeed = Number.isFinite(Number(seed)) ? Math.trunc(Number(seed)) : 20261213;
  const rng = createSeededRng(numericSeed);
  const plan = deriveProfilePlan(normalizedId, rng);
  const sim = normalizeSimulator(simulator, toolCaller);
  const prefix = normalizedId.toLowerCase();
  const brief = normalizeTaskBrief(taskBrief, numericSeed, prefix);
  const cleanMode = String(mode || 'api_and_ui').trim().toLowerCase();
  const uiEnabled = cleanMode !== 'api';
  const apiEnabled = cleanMode !== 'ui';

  let reqCounter = 0;
  const ctx: AgentContext = {
    profileId: normalizedId,
    agentId: 'main',
    sim,
    brief,
    plan,
    rng,
    uiEnabled,
    apiEnabled,
    explicitBrowserSession: `sess-${prefix}-${Math.abs(numericSeed) % 100000}`,
    memory: createInitialMemory(brief),
    turn: 0,
    stepsExecuted: 0,
    stepsSinceCompaction: 0,
    mutationsInjected: 0,
    illegalCallsRejected: 0,
    errorsSelfCorrected: 0,
    compactionsRecovered: 0,
    draftPolluted: false,
    testedAssertionGateSkip: false,
    testedWrongAssertionHeal: false,
    submittedCaseIds: [],
    publishedCaseIds: [],
    auditLog: [],
    nextRequestId: (operation) => {
      reqCounter += 1;
      const tag = String(operation || 'op').replace(/[^a-z]/gi, '').slice(0, 4) || 'op';
      return `${prefix}-${tag}-${reqCounter}`;
    },
  };

  await runDiscoveryPhase(ctx);
  await runDesignAndFreezePhase(ctx);
  await runExecutionPhase(ctx);
  await runAuditAndRegressionPhase(ctx);

  const finalPolluted = ctx.draftPolluted || ctx.memory.unverifiedWrites > 0;
  const completedPhase = ctx.memory.phase || 'COMPLETED';
  const ok = !finalPolluted && (ctx.submittedCaseIds.length > 0 || ctx.publishedCaseIds.length > 0) && completedPhase === 'COMPLETED';

  return {
    ok,
    profileId: normalizedId,
    seed: numericSeed,
    completedPhase,
    stepsExecuted: ctx.stepsExecuted,
    mutationsInjected: ctx.mutationsInjected,
    illegalCallsRejected: ctx.illegalCallsRejected,
    errorsSelfCorrected: ctx.errorsSelfCorrected,
    compactionsRecovered: ctx.compactionsRecovered,
    submittedCaseIds: ctx.submittedCaseIds,
    publishedCaseIds: ctx.publishedCaseIds,
    draftPolluted: finalPolluted,
    auditLog: ctx.auditLog,
  };
}
