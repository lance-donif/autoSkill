// Derive mandatory test obligations from inventory, scope, design, and requirements.
// Accepts plain JS data objects so it has zero circular dependency on inventory/ or design/.

export type FeatureKind = 'input' | 'enum' | 'toggle' | 'action' | 'flow' | 'display' | 'link' | 'api' | 'permission';

export interface OutOfScopeEntry {
  target: string;
  reason: string;
  has_valid_reason: boolean;
  evidence?: Record<string, unknown>;
}

export interface FeatureKindConflict {
  code: 'FEATURE_KIND_DOWNGRADE_CONFLICT';
  feature_id: string;
  inventory_kind: FeatureKind;
  declared_kind: FeatureKind;
  missing_scenarios: string[];
  message: string;
}

export interface FeatureRecord {
  feature_id: string;
  name: string;
  module: string;
  kind: FeatureKind;
  page: string;
  source: string;
  sources: string[];
  discovered: boolean;
  designed: boolean;
  rules: string;
  controls: string[];
  options: string[];
  constraints: Record<string, unknown>[];
  boundaries: unknown[];
  equivalence_classes: unknown[];
  constraints_unknown: boolean;
  out_of_scope: boolean;
  out_of_scope_reason: string;
  out_of_scope_evidence?: Record<string, unknown>;
  kind_conflicts?: FeatureKindConflict[];
}

export interface FeatureObligation extends FeatureRecord {
  has_valid_out_of_scope_reason: boolean;
}

export interface ScenarioObligation {
  scenario_id: string;
  slot_key: string;
  feature_id: string;
  feature_name: string;
  scenario_type: string;
  name: string;
  method: string;
  input: string;
  input_keys?: string[];
  expected: string;
  source: string;
  page?: string;
  route?: string;
  page_url?: string;
  module?: string;
  mandatory: boolean;
  designed: boolean;
  out_of_scope: boolean;
  out_of_scope_reason: string;
  out_of_scope_evidence?: Record<string, unknown>;
  has_valid_out_of_scope_reason: boolean;
}

export interface BoundaryObligation {
  id: string;
  feature_id: string;
  scenario_id: string | null;
  field: string;
  label: string;
  value: string;
  rule: string;
  source: string;
  page?: string;
  route?: string;
  page_url?: string;
  module?: string;
  out_of_scope: boolean;
  out_of_scope_reason: string;
  out_of_scope_evidence?: Record<string, unknown>;
  has_valid_out_of_scope_reason: boolean;
}

export interface EquivalenceObligation {
  id: string;
  feature_id: string;
  scenario_id: string | null;
  partition_type: string;
  label: string;
  source: string;
  page?: string;
  route?: string;
  page_url?: string;
  module?: string;
  out_of_scope: boolean;
  out_of_scope_reason: string;
  out_of_scope_evidence?: Record<string, unknown>;
  has_valid_out_of_scope_reason: boolean;
}

export interface RequirementObligation {
  id: string;
  title: string;
  module: string;
  feature_ids: string[];
  scenario_ids: string[];
  case_ids: string[];
  source: string;
  out_of_scope: boolean;
  out_of_scope_reason: string;
  out_of_scope_evidence?: Record<string, unknown>;
  has_valid_out_of_scope_reason: boolean;
}

export interface UnknownConstraintEntry {
  feature_id: string;
  label: string;
  reason: string;
  source: string;
}

export interface DeriveFeatureObligationsInput {
  inventory?: Record<string, unknown> | unknown[] | null;
  scope?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  outOfScope?: OutOfScopeEntry[];
}

export interface DeriveScenarioObligationsInput {
  features?: FeatureObligation[];
  design?: Record<string, unknown> | null;
  outOfScope?: OutOfScopeEntry[];
}

export interface DeriveBoundaryObligationsInput {
  features?: FeatureObligation[];
  scenarios?: ScenarioObligation[];
  design?: Record<string, unknown> | null;
  inventory?: Record<string, unknown> | unknown[] | null;
  outOfScope?: OutOfScopeEntry[];
}

export interface DeriveEquivalenceObligationsInput {
  features?: FeatureObligation[];
  scenarios?: ScenarioObligation[];
  design?: Record<string, unknown> | null;
  inventory?: Record<string, unknown> | unknown[] | null;
  outOfScope?: OutOfScopeEntry[];
}

export interface DeriveRequirementObligationsInput {
  requirements?: unknown[] | null;
  scope?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  outOfScope?: OutOfScopeEntry[];
}

export interface DeriveUnknownConstraintsInput {
  inventory?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  features?: FeatureObligation[];
}

export interface DeriveObligationsInput {
  inventory?: Record<string, unknown> | unknown[] | null;
  scope?: Record<string, unknown> | unknown[] | null;
  design?: Record<string, unknown> | null;
  requirements?: unknown[] | null;
  outOfScope?: unknown[] | null;
}

export interface DeriveObligationsResult {
  features: FeatureObligation[];
  scenarios: ScenarioObligation[];
  boundaries: BoundaryObligation[];
  equivalence_classes: EquivalenceObligation[];
  requirements: RequirementObligation[];
  unknown_constraints: UnknownConstraintEntry[];
  unknownConstraints: UnknownConstraintEntry[];
  out_of_scope: OutOfScopeEntry[];
}

interface RequiredSlot {
  key: string;
  type: string;
  option?: string;
  method: string;
  label: string;
}

interface DeclaredScenario {
  scenario_id: string;
  feature_id: string;
  feature_name: string;
  scenario_type: string;
  name: string;
  option: string;
  method: string;
  input: string;
  input_keys?: string[];
  expected: string;
  source: string;
  boundary_ids: string[];
  equivalence_ids: string[];
  requirement_ids: string[];
}

interface BoundaryCandidate {
  id: string;
  feature_id?: unknown;
  scenario_id?: unknown;
  field?: unknown;
  label?: unknown;
  value?: unknown;
  rule?: unknown;
  source?: unknown;
  out_of_scope?: unknown;
  out_of_scope_reason?: unknown;
  out_of_scope_evidence?: unknown;
}

interface EquivalenceCandidate {
  id: string;
  feature_id?: unknown;
  scenario_id?: unknown;
  partition_type?: unknown;
  label?: unknown;
  source?: unknown;
  out_of_scope?: unknown;
  out_of_scope_reason?: unknown;
  out_of_scope_evidence?: unknown;
}

export const FEATURE_KIND_MAP: Readonly<Record<string, FeatureKind>> = Object.freeze({
  input: 'input',
  number: 'input',
  spinbutton: 'input',
  textbox: 'input',
  searchbox: 'input',
  form: 'input',
  表单: 'input',
  heading: 'display',
  img: 'display',
  paragraph: 'display',
  link: 'link',
  输入: 'input',
  enum: 'enum',
  select: 'enum',
  combobox: 'enum',
  枚举: 'enum',
  下拉: 'enum',
  单选: 'enum',
  toggle: 'toggle',
  checkbox: 'toggle',
  switch: 'toggle',
  开关: 'toggle',
  勾选: 'toggle',
  action: 'action',
  button: 'action',
  interaction: 'action',
  交互: 'action',
  ui: 'action',
  操作: 'action',
  提交: 'action',
  按钮: 'action',
  flow: 'flow',
  navigation: 'flow',
  导航: 'flow',
  流程: 'flow',
  display: 'display',
  展示: 'display',
  api: 'api',
  接口: 'api',
  permission: 'permission',
  权限: 'permission',
});

export const SCENARIO_TYPE_MAP: Readonly<Record<string, string>> = Object.freeze({
  正常: '正常',
  正向: '正常',
  normal: '正常',
  positive: '正常',
  happy: '正常',
  happy_path: '正常',
  'happy-path': '正常',
  main: '正常',
  main_flow: '正常',
  正例: '正常',
  主流程: '正常',
  valid: '正常',
  accept: '正常',
  负例: '无效',
  负向: '无效',
  无效: '无效',
  invalid: '无效',
  negative: '无效',
  reject: '无效',
  valid_equivalence: '正常',
  有效等价类: '正常',
  invalid_equivalence: '无效',
  无效等价类: '无效',
  边界: '边界',
  边界值: '边界',
  boundary: '边界',
  bva: '边界',
  edge: '边界',
  edge_case: '边界',
  选项: '选项',
  枚举: '选项',
  option: '选项',
  enum: '选项',
  开启: '开启',
  选中: '开启',
  启用: '开启',
  on: '开启',
  enable: '开启',
  关闭: '关闭',
  取消: '关闭',
  禁用: '关闭',
  off: '关闭',
  disable: '关闭',
  成功: '成功',
  success: '成功',
  失败: '失败',
  错误: '失败',
  fail: '失败',
  error: '失败',
  异常: '异常',
  中断: '异常',
  exception: '异常',
  无权限: '无权限',
  越权: '无权限',
  未登录: '无权限',
  unauthorized: '无权限',
  forbidden: '无权限',
});

const INVALID_REASON_PATTERN = /^(?:未说明原因|无|暂无|待定|待确认|未知|跳过|不测|不测试|暂不测试|先不测试|以后再测|无需测试|不用测试|不想测|测试|测试一下|忽略|略过|none|n\/a|na|tbd|todo|unknown|skip|skipped|ignore|ignored|later|defer|deferred|placeholder|reason|test(?:ing|\d+)?|not[\s_-]*applicable|out[\s_-]*of[\s_-]*scope|-+|—+|\.+)$/i;
const STRUCTURED_EVIDENCE_KEYS = ['http_status', 'external_origin', 'probe_receipt', 'screenshot', 'log_hash', 'evidence_ref', 'status'] as const;
const REPEATED_FILLER_RE = /^(.)\1{5,}$|^(.{2,3})\2{1,}$/;
const UNKNOWN_RULE_PATTERN = /^(?:未知|待确认|不明确|unknown|tbd|\?+)$/i;
const BOUND_KEYS = [
  'min', 'max', 'min_length', 'max_length', 'minLength', 'maxLength',
  'minlength', 'maxlength', 'minDate', 'maxDate', 'min_date', 'max_date',
  'minSize', 'maxSize', 'max_size', 'maxFileSize', 'max_size_bytes', 'maxFiles',
  'pattern', 'accept',
];
const TOGGLE_ON_NAME = /(开启|启用|打开|选中|默认|切换[为到至]?|进入|turn\s*on|enable|toggle[_\s-]*on|\bchecked\b)/i;
const TOGGLE_OFF_NAME = /(关闭|禁用|取消|切回|退出|恢复|收起|移除|turn\s*off|disable|toggle[_\s-]*off|\bunchecked\b)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string {
  return String(value ?? '').trim();
}

export function canonFeatureKey(value: unknown): string {
  return cleanText(value)
    .toUpperCase()
    .replace(/[^\p{L}\p{N}.]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

function resolveCanonicalFeatureId(
  rawId: unknown,
  featureById: Map<string, FeatureObligation>,
  canonMap: Map<string, string>,
): string {
  const clean = cleanText(rawId);
  if (!clean) return '';
  if (featureById.has(clean)) return clean;
  const cKey = canonFeatureKey(clean);
  return (cKey && canonMap.get(cKey)) || clean;
}

function toStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const text = cleanText(isRecord(item) ? (item.label ?? item.name ?? item.value ?? item.id) : item);
    if (text) out.push(text);
  }
  return out;
}

function toConstraintList(raw: unknown, fallbackField = ''): Record<string, unknown>[] {
  if (Array.isArray(raw)) return raw.filter(isRecord);
  if (isRecord(raw) && Object.keys(raw).length > 0) {
    return [fallbackField && !raw.field ? { field: fallbackField, ...raw } : raw];
  }
  return [];
}

function hasUnknownConstraintValue(constraint: unknown): boolean {
  if (!isRecord(constraint)) return false;
  if (constraint.unknown === true || cleanText(constraint.status).toLowerCase() === 'unknown') return true;
  return ['value', 'limit', 'rule', ...BOUND_KEYS].some((key) => UNKNOWN_RULE_PATTERN.test(cleanText(constraint[key])));
}

function hasExplicitBoundConstraint(constraint: unknown): boolean {
  if (!isRecord(constraint)) return false;
  if (hasUnknownConstraintValue(constraint)) return true;
  return ['rule', 'limit', 'value', ...BOUND_KEYS].some((key) => {
    const val = constraint[key];
    return val !== undefined && val !== null && cleanText(val) !== '';
  });
}

const VALID_EXCLUSION_STATUSES = new Set([
  'unreachable',
  'external',
  'error',
  'blocked',
  'not_found',
  'forbidden',
  'unauthorized',
  'timeout',
  'offline',
  'deprecated',
  'retired',
  'unsupported',
  'out_of_scope',
  'closed_shadow',
  'non_html',
]);

function hasStructuredExclusionEvidence(evidence: unknown): boolean {
  if (!isRecord(evidence)) return false;
  const httpStatus = evidence.http_status;
  if (typeof httpStatus === 'number' && Number.isFinite(httpStatus) && (httpStatus === 0 || httpStatus >= 400)) {
    return true;
  }
  if (typeof httpStatus === 'string' && /^\d{3}$/.test(httpStatus.trim()) && Number(httpStatus.trim()) >= 400) {
    return true;
  }
  for (const key of STRUCTURED_EVIDENCE_KEYS) {
    if (key === 'http_status' || key === 'status') continue;
    const val = evidence[key];
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }
  const status = evidence.status;
  if (typeof status === 'number' && Number.isFinite(status) && (status === 0 || status >= 400)) {
    return true;
  }
  if (typeof status === 'string') {
    const norm = status.trim().toLowerCase();
    if (VALID_EXCLUSION_STATUSES.has(norm)) return true;
    if (/^\d{3}$/.test(norm) && Number(norm) >= 400) return true;
  }
  return false;
}

export function isValidOutOfScopeReason(reason: unknown, evidence?: unknown): boolean {
  const text = cleanText(reason);
  const compact = text.replace(/\s+/g, '');
  if (compact.length === 0) return false;
  if (INVALID_REASON_PATTERN.test(text)) return false;
  if (hasStructuredExclusionEvidence(evidence)) return true;
  if (compact.length < 6) return false;
  if (REPEATED_FILLER_RE.test(compact)) return false;
  if (/^[\d\p{P}\p{S}]+$/u.test(compact)) return false;
  if (new Set(compact.toLowerCase()).size < 4) return false;
  return true;
}

function parseOutOfScopeItem(item: unknown): OutOfScopeEntry | null {
  if (typeof item === 'string') {
    const target = cleanText(item);
    if (!target) return null;
    return { target, reason: '未说明原因', has_valid_reason: false };
  }
  if (!isRecord(item)) return null;
  const target = cleanText(item.target ?? item.id ?? item.name ?? item.feature_id ?? item.scenario_id);
  if (!target) return null;
  const reason = cleanText(item.reason ?? item.out_of_scope_reason) || '未说明原因';
  const evidence = isRecord(item.evidence) ? item.evidence : undefined;
  return {
    target,
    reason,
    has_valid_reason: isValidOutOfScopeReason(reason, evidence),
    ...(evidence ? { evidence } : {}),
  };
}

const CORE_WRITE_VERB_RE = /(?:发布|新增|添加|创建|编辑|修改|更新|删除|保存|提交|回复|移至回收站|彻底删除)/;

export function collectUnmatchedWriteOutOfScopeWarnings(
  outOfScope: readonly OutOfScopeEntry[],
  features: readonly FeatureObligation[],
  scenarios: readonly ScenarioObligation[],
): string[] {
  if (!outOfScope.length) return [];
  const knownTargets = new Set<string>();
  for (const feat of features) {
    if (feat.feature_id) knownTargets.add(feat.feature_id.trim().toLowerCase());
    if (feat.name) knownTargets.add(feat.name.trim().toLowerCase());
    for (const ctrl of feat.controls || []) {
      const clean = ctrl.trim().toLowerCase();
      if (clean) knownTargets.add(clean);
    }
  }
  for (const sc of scenarios) {
    if (sc.scenario_id) knownTargets.add(sc.scenario_id.trim().toLowerCase());
    if (sc.name) knownTargets.add(sc.name.trim().toLowerCase());
  }
  const warnings: string[] = [];
  for (const entry of outOfScope) {
    const target = cleanText(entry.target);
    if (!target || knownTargets.has(target.toLowerCase())) continue;
    if (hasStructuredExclusionEvidence(entry.evidence)) continue;
    if (!CORE_WRITE_VERB_RE.test(target)) continue;
    warnings.push(
      `UNMATCHED_WRITE_OUT_OF_SCOPE: 自由文本 out_of_scope「${target}」未匹配任何 feature_id/scenario_id/控件且缺少结构化 evidence，禁止凭口头说明免检核心写操作路径`,
    );
  }
  return warnings;
}

export function normalizeOutOfScopeList(...lists: unknown[]): OutOfScopeEntry[] {
  const merged: OutOfScopeEntry[] = [];
  const seen = new Set<string>();
  for (const rawList of lists) {
    if (!Array.isArray(rawList)) continue;
    for (const item of rawList) {
      const entry = parseOutOfScopeItem(item);
      if (!entry) continue;
      const key = entry.target.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged;
}

export function findOutOfScopeMatch(outOfScope: OutOfScopeEntry[], candidates: unknown[]): OutOfScopeEntry | null {
  if (!Array.isArray(outOfScope) || !outOfScope.length) return null;
  const cleanCandidates: string[] = [];
  for (const cand of candidates) {
    const text = cleanText(cand).toLowerCase();
    if (text) cleanCandidates.push(text);
  }
  for (const item of outOfScope) {
    const target = item.target.trim().toLowerCase();
    const isPrefix = target.startsWith('prefix:');
    const prefix = isPrefix ? target.slice('prefix:'.length).trim() : '';
    for (const cand of cleanCandidates) {
      if (isPrefix) {
        if (prefix.length > 0 && cand.startsWith(prefix)) return item;
      } else if (cand === target) {
        return item;
      }
    }
  }
  return null;
}

function normalizeKind(raw: unknown): FeatureKind {
  const text = cleanText(raw);
  if (!text) return 'action';
  return FEATURE_KIND_MAP[text.toLowerCase()] ?? FEATURE_KIND_MAP[text] ?? 'action';
}

function normalizeType(raw: unknown, fallbackMethod: unknown = '', expectOutcome: unknown = ''): string {
  const text = cleanText(raw);
  if (text) {
    return SCENARIO_TYPE_MAP[text.toLowerCase()] ?? SCENARIO_TYPE_MAP[text] ?? text;
  }
  const method = cleanText(fallbackMethod).toLowerCase();
  if (method === 'boundary' || method === 'bva') return '边界';
  const outcome = cleanText(expectOutcome).toLowerCase();
  if (outcome === 'reject') return '无效';
  return '正常';
}

const RICH_FEATURE_KINDS = new Set<FeatureKind>(['input', 'enum', 'toggle']);
const WEAK_FEATURE_KINDS = new Set<FeatureKind>(['action', 'link', 'display']);

function inferFeatureKind(
  raw: Record<string, unknown>,
  constraints: Record<string, unknown>[],
  options: string[],
): FeatureKind {
  if (raw.kind) return normalizeKind(raw.kind);
  if (raw.input_type || raw.role) return normalizeKind(raw.input_type || raw.role);
  if (options.length > 0 || (Array.isArray(raw.enum) && raw.enum.length > 0)) return 'enum';
  if (constraints.some(hasExplicitBoundConstraint)) return 'input';
  return 'action';
}

function createFeatureRecord(
  key: string,
  id: string,
  name: string,
  raw: Record<string, unknown>,
  source: string,
  designedFlag: boolean,
): FeatureRecord {
  const constraints = toConstraintList(raw.constraints, name);
  const options = toStringList(raw.options ?? raw.enum);
  const rules = cleanText(raw.rules);
  const hasUnknown = Boolean(raw.constraints_unknown)
    || UNKNOWN_RULE_PATTERN.test(rules)
    || constraints.some(hasUnknownConstraintValue);
  return {
    feature_id: id || key,
    name,
    module: cleanText(raw.module) || '未分组',
    kind: inferFeatureKind(raw, constraints, options),
    page: cleanText(raw.page ?? raw.route ?? raw.url ?? raw.page_id),
    source: cleanText(raw.source) || source,
    sources: [cleanText(raw.source) || source],
    discovered: true,
    designed: designedFlag,
    rules,
    controls: toStringList(raw.controls),
    options,
    constraints,
    boundaries: Array.isArray(raw.boundaries) ? raw.boundaries : [],
    equivalence_classes: Array.isArray(raw.equivalence_classes) ? raw.equivalence_classes : [],
    constraints_unknown: hasUnknown,
    out_of_scope: Boolean(raw.out_of_scope) || cleanText(raw.status) === 'out_of_scope',
    out_of_scope_reason: cleanText(raw.out_of_scope_reason ?? raw.reason),
    ...(isRecord(raw.out_of_scope_evidence)
      ? { out_of_scope_evidence: raw.out_of_scope_evidence }
      : (isRecord(raw.evidence) && (Boolean(raw.out_of_scope) || cleanText(raw.status) === 'out_of_scope')
        ? { out_of_scope_evidence: raw.evidence }
        : {})),
  };
}

const INTERACTIVE_CONTROL_KINDS = new Set([
  'input', 'textbox', 'spinbutton', 'searchbox', 'number', 'date', 'datetime-local',
  'email', 'url', 'tel', 'password', 'file', 'range', 'select', 'textarea',
  'button', 'a', 'checkbox', 'switch', 'combobox', 'slider', 'radio', 'enum', 'toggle',
]);

function missingScenariosForKindDowngrade(feature: FeatureRecord, declaredKind: FeatureKind): string[] {
  const existingSlots = requiredSlotsForFeature({ ...feature, has_valid_out_of_scope_reason: true });
  const declaredTypes = new Set(
    requiredSlotsForFeature({ ...feature, kind: declaredKind, has_valid_out_of_scope_reason: true }).map((s) => s.type),
  );
  return existingSlots.filter((s) => !declaredTypes.has(s.type)).map((s) => s.key);
}

function recordKindConflict(existing: FeatureRecord, conflict: FeatureKindConflict): void {
  const list = existing.kind_conflicts ?? [];
  const dup = list.some(
    (c) => c.code === conflict.code
      && c.feature_id === conflict.feature_id
      && c.inventory_kind === conflict.inventory_kind
      && c.declared_kind === conflict.declared_kind,
  );
  if (!dup) {
    list.push(conflict);
    existing.kind_conflicts = list;
  }
}

function mergeFeatureIntoExisting(
  existing: FeatureRecord,
  raw: Record<string, unknown>,
  source: string,
  designedFlag: boolean,
): void {
  const nextSource = cleanText(raw.source) || source;
  if (!existing.sources.includes(nextSource)) existing.sources.push(nextSource);
  if (designedFlag) existing.designed = true;
  const page = cleanText(raw.page ?? raw.route ?? raw.url ?? raw.page_id);
  const mod = cleanText(raw.module);
  const rules = cleanText(raw.rules);
  const controls = toStringList(raw.controls);
  const options = toStringList(raw.options);
  const constraints = toConstraintList(raw.constraints, existing.name);
  if (!existing.page && page) existing.page = page;
  if (existing.module === '未分组' && mod && mod !== '未分组') existing.module = mod;
  if (!existing.rules && rules) existing.rules = rules;
  if (raw.kind || raw.input_type || raw.role) {
    const nextKind = normalizeKind(raw.kind || raw.input_type || raw.role);
    const fromInventory = existing.sources.includes('inventory') || existing.source === 'inventory';
    const isDisplayDowngrade = fromInventory && existing.kind !== 'display' && nextKind === 'display';
    const isRichToWeakDowngrade = fromInventory && RICH_FEATURE_KINDS.has(existing.kind) && WEAK_FEATURE_KINDS.has(nextKind);
    if (isDisplayDowngrade || isRichToWeakDowngrade) {
      const missingScenarios = missingScenariosForKindDowngrade(existing, nextKind);
      recordKindConflict(existing, {
        code: 'FEATURE_KIND_DOWNGRADE_CONFLICT',
        feature_id: existing.feature_id,
        inventory_kind: existing.kind,
        declared_kind: nextKind,
        missing_scenarios: missingScenarios,
        message: `功能点 ${existing.feature_id} 来自 inventory（kind=${existing.kind}），禁止降级为 ${nextKind}（缺失场景：${missingScenarios.join(', ') || '无'}）`,
      });
    } else {
      existing.kind = nextKind;
    }
  }
  if (controls.length) existing.controls = [...new Set([...existing.controls, ...controls])];
  if (options.length) existing.options = [...new Set([...existing.options, ...options])];
  if (constraints.length) existing.constraints = [...existing.constraints, ...constraints];
  if (Array.isArray(raw.boundaries) && raw.boundaries.length) {
    existing.boundaries = [...existing.boundaries, ...raw.boundaries];
  }
  if (Array.isArray(raw.equivalence_classes) && raw.equivalence_classes.length) {
    existing.equivalence_classes = [...existing.equivalence_classes, ...raw.equivalence_classes];
  }
  if (raw.constraints_unknown || UNKNOWN_RULE_PATTERN.test(rules) || constraints.some(hasUnknownConstraintValue)) {
    existing.constraints_unknown = true;
  }
  if (raw.out_of_scope || cleanText(raw.status) === 'out_of_scope') {
    existing.out_of_scope = true;
    if (!existing.out_of_scope_reason) {
      existing.out_of_scope_reason = cleanText(raw.out_of_scope_reason ?? raw.reason);
    }
    if (!existing.out_of_scope_evidence) {
      const ev = isRecord(raw.out_of_scope_evidence)
        ? raw.out_of_scope_evidence
        : (isRecord(raw.evidence) ? raw.evidence : undefined);
      if (ev) existing.out_of_scope_evidence = ev;
    }
  }
}

function findExistingFeatureKey(map: Map<string, FeatureRecord>, id: string, name: string): string | null {
  const directKey = id || `name:${name.toLowerCase()}`;
  if (map.has(directKey)) return directKey;
  if (!id) return null;
  const cKey = canonFeatureKey(id);
  if (!cKey) return null;
  for (const [k, feat] of map.entries()) {
    if (canonFeatureKey(feat.feature_id) === cKey) return k;
  }
  return null;
}

function upsertFeature(map: Map<string, FeatureRecord>, raw: unknown, source: string, designedFlag: boolean): void {
  if (!isRecord(raw)) return;
  const id = cleanText(raw.feature_id ?? raw.id);
  const name = cleanText(raw.feature_name ?? raw.name ?? raw.label ?? raw.title) || id;
  if (!id && !name) return;
  const existingKey = findExistingFeatureKey(map, id, name);
  if (!existingKey) {
    const key = id || `name:${name.toLowerCase()}`;
    map.set(key, createFeatureRecord(key, id, name, raw, source, designedFlag));
    return;
  }
  const existing = map.get(existingKey);
  if (existing) mergeFeatureIntoExisting(existing, raw, source, designedFlag);
}

function buildInventoryPageMetaMap(inventory: unknown): Map<string, { page: string; module: string }> {
  const pageMap = new Map<string, { page: string; module: string }>();
  const pages = isRecord(inventory) && Array.isArray(inventory.pages) ? inventory.pages : [];
  for (const raw of pages) {
    if (!isRecord(raw)) continue;
    const pid = cleanText(raw.page_id ?? raw.id);
    const page = cleanText(raw.sample_url ?? raw.url ?? raw.route_pattern ?? raw.route ?? raw.page);
    const mod = cleanText(raw.module);
    if (pid && (page || mod)) {
      pageMap.set(pid, { page: page || pid, module: mod });
    }
  }
  return pageMap;
}

function ingestInventoryControls(
  map: Map<string, FeatureRecord>,
  inventory: unknown,
  pageMetaMap: Map<string, { page: string; module: string }>,
): void {
  const controls = isRecord(inventory) && Array.isArray(inventory.controls) ? inventory.controls : [];
  for (const ctrl of controls) {
    if (!isRecord(ctrl) || ctrl.in_global_nav === true) continue;
    const fid = cleanText(ctrl.feature_id);
    if (!fid) continue;
    const ctrlLabel = cleanText(ctrl.label ?? ctrl.name ?? ctrl.control_id);
    const pid = cleanText(ctrl.page_id);
    const pageMeta = pid ? pageMetaMap.get(pid) : undefined;
    const resolvedPage = cleanText(ctrl.page_url ?? ctrl.url ?? ctrl.route ?? ctrl.page) || pageMeta?.page || pid;
    const resolvedModule = cleanText(ctrl.module) || pageMeta?.module || '';
    upsertFeature(map, {
      feature_id: fid,
      name: ctrlLabel || fid,
      kind: ctrl.role === 'text' && !ctrl.input_type ? 'display' : (ctrl.role === 'textbox' ? 'input' : ctrl.input_type || ctrl.role || ctrl.tag),
      page: resolvedPage,
      module: resolvedModule,
      controls: ctrlLabel ? [ctrlLabel] : [],
      options: ctrl.options,
      constraints: ctrl.constraints,
      source: ctrl.source || 'inventory',
    }, 'inventory', false);
  }
}

function ingestTopLevelDesignScenarios(map: Map<string, FeatureRecord>, design: unknown): void {
  const topScenarios = isRecord(design) && Array.isArray(design.scenarios) ? design.scenarios : [];
  for (const sc of topScenarios) {
    if (!isRecord(sc)) continue;
    const fid = cleanText(sc.feature_id);
    if (!fid) continue;
    upsertFeature(map, {
      feature_id: fid,
      name: cleanText(sc.feature_name ?? sc.field) || fid,
      source: sc.source || 'design',
    }, 'design', true);
  }
}

function resolveInteractiveControlToken(ctrl: Record<string, unknown>): string {
  const candidates = [ctrl.input_type, ctrl.role, ctrl.tag, ctrl.type, ctrl.kind];
  for (const raw of candidates) {
    const token = cleanText(raw).toLowerCase();
    if (token && INTERACTIVE_CONTROL_KINDS.has(token)) return token;
  }
  return '';
}

function controlMatchesFeature(
  ctrl: Record<string, unknown>,
  feat: FeatureObligation,
): boolean {
  const ctrlFid = cleanText(ctrl.feature_id);
  if (ctrlFid) {
    if (ctrlFid === feat.feature_id) return true;
    const cKey = canonFeatureKey(ctrlFid);
    if (cKey && cKey === canonFeatureKey(feat.feature_id)) return true;
  }
  const ctrlLabel = cleanText(ctrl.label ?? ctrl.name ?? ctrl.control_id).toLowerCase();
  if (!ctrlLabel) return false;
  return feat.controls.some((c) => cleanText(c).toLowerCase() === ctrlLabel);
}

export function checkKindConsistency(
  features: FeatureObligation[],
  inventoryControls: unknown,
): FeatureKindConflict[] {
  const controls = Array.isArray(inventoryControls) ? inventoryControls : [];
  const conflicts: FeatureKindConflict[] = [];
  const seen = new Set<string>();
  for (const ctrl of controls) {
    if (!isRecord(ctrl) || ctrl.in_global_nav === true) continue;
    const interactiveToken = resolveInteractiveControlToken(ctrl);
    if (!interactiveToken) continue;
    const inventoryKind = normalizeKind(interactiveToken);
    for (const feat of features) {
      if (feat.out_of_scope) continue;
      const isDisplayDowngrade = feat.kind === 'display';
      const isRichToWeakDowngrade = RICH_FEATURE_KINDS.has(inventoryKind) && (feat.kind === 'link' || feat.kind === 'action');
      if (!isDisplayDowngrade && !isRichToWeakDowngrade) continue;
      if (!controlMatchesFeature(ctrl, feat)) continue;
      const key = `${feat.feature_id}:${inventoryKind}:${feat.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const missingScenarios = missingScenariosForKindDowngrade(
        { ...feat, kind: inventoryKind },
        feat.kind,
      );
      const ctrlLabel = cleanText(ctrl.label ?? ctrl.name ?? ctrl.control_id) || interactiveToken;
      conflicts.push({
        code: 'FEATURE_KIND_DOWNGRADE_CONFLICT',
        feature_id: feat.feature_id,
        inventory_kind: inventoryKind,
        declared_kind: feat.kind,
        missing_scenarios: missingScenarios,
        message: `交互控件「${ctrlLabel}」（${interactiveToken} -> ${inventoryKind}）被声明为 ${feat.kind}（功能点 ${feat.feature_id}，缺失场景：${missingScenarios.join(', ') || '无'}）`,
      });
    }
  }
  return conflicts;
}

export function deriveFeatureObligations({
  inventory = null,
  scope = null,
  design = null,
  outOfScope = [],
}: DeriveFeatureObligationsInput = {}): FeatureObligation[] {
  const map = new Map<string, FeatureRecord>();
  const pageMetaMap = buildInventoryPageMetaMap(inventory);
  const invFeatures = Array.isArray(inventory)
    ? inventory
    : (isRecord(inventory) && Array.isArray(inventory.features) ? inventory.features : []);
  for (const feat of invFeatures) {
    if (isRecord(feat)) {
      const pid = cleanText(feat.page_id);
      const pageMeta = pid ? pageMetaMap.get(pid) : undefined;
      const enriched = pageMeta && !feat.page && !feat.route && !feat.url && !feat.page_url
        ? { ...feat, page: pageMeta.page, ...(feat.module || !pageMeta.module ? {} : { module: pageMeta.module }) }
        : feat;
      upsertFeature(map, enriched, 'inventory', false);
    }
  }
  ingestInventoryControls(map, inventory, pageMetaMap);

  const scopeItems = Array.isArray(scope)
    ? scope
    : (isRecord(scope) && Array.isArray(scope.items) ? scope.items : []);
  for (const item of scopeItems) {
    if (!isRecord(item) || (!item.feature_id && !item.feature_name)) continue;
    upsertFeature(map, {
      feature_id: item.feature_id,
      name: item.feature_name || item.title,
      module: item.module,
      page: item.page,
      source: item.source || 'scope',
      out_of_scope: item.out_of_scope,
      out_of_scope_reason: item.out_of_scope_reason,
      ...(isRecord(item.out_of_scope_evidence) ? { out_of_scope_evidence: item.out_of_scope_evidence } : {}),
    }, 'scope', false);
  }

  const designFeatures = isRecord(design) && Array.isArray(design.features) ? design.features : [];
  for (const feat of designFeatures) {
    const hasScenarios = isRecord(feat) && Array.isArray(feat.scenarios) && feat.scenarios.length > 0;
    upsertFeature(map, feat, 'design', hasScenarios);
  }
  ingestTopLevelDesignScenarios(map, design);

  const results: FeatureObligation[] = [];
  for (const feat of map.values()) {
    const oosMatch = findOutOfScopeMatch(outOfScope, [feat.feature_id, feat.name, feat.page]);
    const excluded = feat.out_of_scope || Boolean(oosMatch);
    const reason = feat.out_of_scope_reason || oosMatch?.reason || '';
    const evidence = feat.out_of_scope_evidence ?? oosMatch?.evidence;
    results.push({
      ...feat,
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
    });
  }

  const inventoryControls = isRecord(inventory) && Array.isArray(inventory.controls) ? inventory.controls : [];
  const consistencyConflicts = checkKindConsistency(results, inventoryControls);
  if (consistencyConflicts.length > 0) {
    const byFeature = new Map(results.map((f) => [f.feature_id, f]));
    const byCanon = new Map(
      results.map((f): [string, FeatureObligation] => [canonFeatureKey(f.feature_id), f]).filter(([k]) => Boolean(k)),
    );
    for (const conflict of consistencyConflicts) {
      const feat = byFeature.get(conflict.feature_id) ?? byCanon.get(canonFeatureKey(conflict.feature_id));
      if (feat) recordKindConflict(feat, conflict);
    }
  }

  return results;
}

function matchesScenarioType(scenarios: DeclaredScenario[], wanted: string): DeclaredScenario | null {
  if (wanted === '失败' || wanted === '异常' || wanted === '无效') {
    return scenarios.find((sc) => sc.scenario_type === '失败' || sc.scenario_type === '异常' || sc.scenario_type === '无效') || null;
  }
  if (wanted === '正常' || wanted === '成功') {
    return scenarios.find((sc) => sc.scenario_type === '正常' || sc.scenario_type === '成功') || null;
  }
  if (wanted === '选项') {
    return scenarios.find((sc) => (
      sc.scenario_type === '选项'
      || ((sc.scenario_type === '正常' || sc.scenario_type === '成功')
        && /^(?:ep|equivalence|pairwise|functional|state_transition|)$/i.test(sc.method || ''))
    )) || null;
  }
  return scenarios.find((sc) => sc.scenario_type === wanted) || null;
}

function requiredSlotsForFeature(feature: FeatureObligation): RequiredSlot[] {
  const kind = feature.kind;
  if (kind === 'input') {
    const slots: RequiredSlot[] = [
      { key: `${feature.feature_id}:正常`, type: '正常', method: 'EP', label: '正常输入' },
      { key: `${feature.feature_id}:无效`, type: '无效', method: 'EP', label: '无效输入' },
    ];
    if (feature.rules || feature.boundaries.length > 0 || feature.constraints.some(hasExplicitBoundConstraint)) {
      slots.push({ key: `${feature.feature_id}:边界`, type: '边界', method: 'BVA', label: '边界值校验' });
    }
    return slots;
  }
  if (kind === 'enum') {
    if (!feature.options.length) {
      return [{ key: `${feature.feature_id}:选项`, type: '选项', method: 'EP', label: '枚举选项' }];
    }
    return feature.options.map((opt) => ({
      key: `${feature.feature_id}:选项:${opt}`,
      type: '选项',
      option: opt,
      method: 'EP',
      label: `选项:${opt}`,
    }));
  }
  if (kind === 'toggle') {
    if (feature.options.length >= 2) {
      return feature.options.map((opt) => ({
        key: `${feature.feature_id}:选项:${opt}`,
        type: '选项',
        option: opt,
        method: 'state',
        label: `模式:${opt}`,
      }));
    }
    return [
      { key: `${feature.feature_id}:开启`, type: '开启', method: 'state', label: '开启状态' },
      { key: `${feature.feature_id}:关闭`, type: '关闭', method: 'state', label: '关闭状态' },
    ];
  }
  const byKind: Record<string, string[]> = {
    link: ['成功'],
    action: ['成功', '失败'],
    flow: ['正常', '异常'],
    display: ['正常'],
    api: ['正常', '异常'],
    permission: ['正常', '无权限'],
  };
  const wantedTypes = byKind[kind] || ['正常'];
  return wantedTypes.map((type) => ({
    key: `${feature.feature_id}:${type}`,
    type,
    method: kind === 'permission' ? 'permission' : (kind === 'flow' ? 'flow' : 'functional'),
    label: type,
  }));
}

function inputValueMatchesTarget(sc: DeclaredScenario, target: string): boolean {
  const raw = String(sc.input || '');
  if (!raw) return false;
  const trimmed = raw.trim();
  const looksLikeObject = (sc.input_keys && sc.input_keys.length > 0)
    || (trimmed.startsWith('{') && trimmed.endsWith('}'));
  if (looksLikeObject) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        return Object.values(parsed).some((v) => String(v ?? '').toLowerCase().includes(target));
      }
    } catch {
      // fall through to raw substring match for non-JSON strings
    }
  }
  return raw.toLowerCase().includes(target);
}

function findMatchingDeclaredScenario(slot: RequiredSlot, declaredScenarios: DeclaredScenario[]): DeclaredScenario | null {
  if (slot.option) {
    const target = slot.option.toLowerCase();
    const directOpt = declaredScenarios.find((sc) => (
      (sc.option && sc.option.toLowerCase() === target)
      || sc.name.toLowerCase().includes(target)
      || inputValueMatchesTarget(sc, target)
      || String(sc.expected || '').toLowerCase().includes(target)
    ));
    if (directOpt) return directOpt;
    const hasAnyExplicitOption = declaredScenarios.some((sc) => Boolean(sc.option));
    if (!hasAnyExplicitOption) {
      return declaredScenarios.find((sc) => (
        sc.scenario_type === '选项'
        || ((sc.scenario_type === '正常' || sc.scenario_type === '成功')
          && /^(?:ep|equivalence|pairwise|functional)$/i.test(sc.method || 'ep'))
      )) || null;
    }
    return null;
  }
  const direct = matchesScenarioType(declaredScenarios, slot.type);
  if (direct) return direct;
  if (slot.type === '开启' && declaredScenarios.length >= 1) {
    return declaredScenarios.find((sc) => TOGGLE_ON_NAME.test(sc.name)) || null;
  }
  if (slot.type === '关闭' && declaredScenarios.length >= 1) {
    return declaredScenarios.find((sc) => TOGGLE_OFF_NAME.test(sc.name)) || null;
  }
  return null;
}

function inferPartitionTypeAndOption(sc: unknown): { type: string; option: string } {
  const rawPk = isRecord(sc) ? cleanText(sc.partition_key) : '';
  const pk = rawPk.toLowerCase();
  if (!pk) return { type: '', option: '' };
  if (pk.startsWith('valid_option:') || pk.startsWith('option:')) {
    return { type: '选项', option: rawPk.slice(rawPk.indexOf(':') + 1).trim() };
  }
  if (pk.startsWith('filter_single:') && rawPk.includes('=')) {
    return { type: '选项', option: rawPk.slice(rawPk.indexOf('=') + 1).trim() };
  }
  if (pk === 'toggle_on' || pk === 'checked') return { type: '开启', option: '' };
  if (pk === 'toggle_off' || pk === 'unchecked') return { type: '关闭', option: '' };
  if (pk.includes('forbidden') || pk.includes('unauthorized') || pk.includes('no_permission')) {
    return { type: '无权限', option: '' };
  }
  return { type: '', option: '' };
}

function toDeclaredScenario(sc: unknown, fid: string, featureName: string): DeclaredScenario | null {
  if (!isRecord(sc)) return null;
  const sid = cleanText(sc.id ?? sc.scenario_id);
  if (!sid) return null;
  const inputKeys = isRecord(sc.input) ? Object.keys(sc.input) : undefined;
  const rawInput = isRecord(sc.input) ? JSON.stringify(sc.input) : cleanText(sc.input);
  const partitionHint = inferPartitionTypeAndOption(sc);
  const explicitType = cleanText(sc.type ?? sc.kind ?? sc.category) || partitionHint.type;
  return {
    scenario_id: sid,
    feature_id: fid,
    feature_name: featureName,
    scenario_type: normalizeType(explicitType, sc.method, sc.expect_outcome),
    name: cleanText(sc.name ?? sc.title) || sid,
    option: cleanText(sc.option) || partitionHint.option,
    method: cleanText(sc.method),
    input: rawInput,
    ...(inputKeys && inputKeys.length > 0 ? { input_keys: inputKeys } : {}),
    expected: cleanText(sc.expected ?? sc.expect_outcome),
    source: cleanText(sc.source) || 'design',
    boundary_ids: toStringList(sc.boundary_ids),
    equivalence_ids: toStringList(sc.equivalence_ids),
    requirement_ids: toStringList(sc.requirement_ids),
  };
}

function collectDeclaredScenariosByFeature(
  design: Record<string, unknown> | null,
  features: FeatureObligation[] = [],
): Map<string, DeclaredScenario[]> {
  const featureById = new Map<string, FeatureObligation>(features.map((f) => [f.feature_id, f]));
  const canonMap = new Map<string, string>(
    features.map((f): [string, string] => [canonFeatureKey(f.feature_id), f.feature_id]).filter(([k]) => Boolean(k)),
  );
  const byFeature = new Map<string, DeclaredScenario[]>();
  const pushScenario = (rawFid: unknown, item: DeclaredScenario | null): void => {
    const fid = resolveCanonicalFeatureId(rawFid, featureById, canonMap);
    if (!fid || !item) return;
    const normalizedItem = item.feature_id === fid ? item : { ...item, feature_id: fid };
    let list = byFeature.get(fid);
    if (!list) {
      list = [];
      byFeature.set(fid, list);
    }
    if (!list.some((existing) => existing.scenario_id === normalizedItem.scenario_id)) {
      list.push(normalizedItem);
    }
  };

  const designFeatures = isRecord(design) && Array.isArray(design.features) ? design.features : [];
  for (const feat of designFeatures) {
    if (!isRecord(feat)) continue;
    const fid = resolveCanonicalFeatureId(feat.id ?? feat.feature_id, featureById, canonMap);
    if (!fid) continue;
    const fname = cleanText(feat.name) || featureById.get(fid)?.name || '';
    for (const sc of Array.isArray(feat.scenarios) ? feat.scenarios : []) {
      pushScenario(fid, toDeclaredScenario(sc, fid, fname));
    }
  }
  const designScenarios = isRecord(design) && Array.isArray(design.scenarios) ? design.scenarios : [];
  for (const sc of designScenarios) {
    if (!isRecord(sc)) continue;
    const fid = resolveCanonicalFeatureId(sc.feature_id, featureById, canonMap);
    if (!fid) continue;
    const fname = cleanText(sc.feature_name) || featureById.get(fid)?.name || '';
    pushScenario(fid, toDeclaredScenario(sc, fid, fname));
  }
  return byFeature;
}

function featureLocationMeta(feat: FeatureObligation | undefined): {
  page?: string;
  route?: string;
  page_url?: string;
  module?: string;
} {
  if (!feat) return {};
  const page = cleanText(feat.page);
  const mod = cleanText(feat.module);
  return {
    ...(page ? { page, route: page, page_url: page } : {}),
    ...(mod && mod !== '未分组' ? { module: mod } : {}),
  };
}

function buildScenarioObligationEntry(
  feat: FeatureObligation,
  slot: RequiredSlot,
  matched: DeclaredScenario | null,
  excluded: boolean,
  reason: string,
  evidence?: Record<string, unknown>,
): ScenarioObligation {
  const loc = featureLocationMeta(feat);
  if (matched) {
    return {
      scenario_id: matched.scenario_id,
      slot_key: slot.key,
      feature_id: feat.feature_id,
      feature_name: feat.name,
      scenario_type: matched.scenario_type,
      name: matched.name,
      method: matched.method || slot.method,
      input: matched.input,
      ...(matched.input_keys ? { input_keys: matched.input_keys } : {}),
      expected: matched.expected,
      source: matched.source || feat.source,
      ...loc,
      mandatory: true,
      designed: true,
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
    };
  }
  return {
    scenario_id: slot.key,
    slot_key: slot.key,
    feature_id: feat.feature_id,
    feature_name: feat.name,
    scenario_type: slot.type,
    name: `${feat.name}-${slot.label}`,
    method: slot.method,
    input: '',
    expected: '',
    source: feat.source,
    ...loc,
    mandatory: true,
    designed: false,
    out_of_scope: excluded,
    out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
    ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
    has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
  };
}

export function deriveScenarioObligations({
  features = [],
  design = null,
  outOfScope = [],
}: DeriveScenarioObligationsInput = {}): ScenarioObligation[] {
  const declaredByFeature = collectDeclaredScenariosByFeature(design, features);
  const obligations: ScenarioObligation[] = [];
  const emittedScenarioIds = new Set<string>();

  for (const feat of features) {
    const declared = declaredByFeature.get(feat.feature_id) || [];
    const slots = requiredSlotsForFeature(feat);
    const matchedIds = new Set<string>();

    for (const slot of slots) {
      const matched = findMatchingDeclaredScenario(slot, declared);
      const oosMatch = findOutOfScopeMatch(outOfScope, [
        slot.key,
        `${slot.key}(缺失)`,
        matched?.scenario_id,
        matched?.name,
        feat.feature_id,
      ]);
      const excluded = feat.out_of_scope || Boolean(oosMatch);
      const reason = feat.out_of_scope_reason || oosMatch?.reason || '';
      const evidence = feat.out_of_scope_evidence ?? oosMatch?.evidence;
      if (matched) {
        matchedIds.add(matched.scenario_id);
        emittedScenarioIds.add(matched.scenario_id);
      }
      obligations.push(buildScenarioObligationEntry(feat, slot, matched, excluded, reason, evidence));
    }

    for (const sc of declared) {
      if (matchedIds.has(sc.scenario_id) || emittedScenarioIds.has(sc.scenario_id)) continue;
      emittedScenarioIds.add(sc.scenario_id);
      const oosMatch = findOutOfScopeMatch(outOfScope, [sc.scenario_id, sc.name, `${feat.feature_id}:${sc.scenario_type}`]);
      const excluded = feat.out_of_scope || Boolean(oosMatch);
      const reason = feat.out_of_scope_reason || oosMatch?.reason || '';
      const evidence = feat.out_of_scope_evidence ?? oosMatch?.evidence;
      obligations.push({
        scenario_id: sc.scenario_id,
        slot_key: sc.scenario_id,
        feature_id: feat.feature_id,
        feature_name: feat.name,
        scenario_type: sc.scenario_type,
        name: sc.name,
        method: sc.method || 'functional',
        input: sc.input,
        ...(sc.input_keys ? { input_keys: sc.input_keys } : {}),
        expected: sc.expected,
        source: sc.source || feat.source,
        ...featureLocationMeta(feat),
        mandatory: false,
        designed: true,
        out_of_scope: excluded,
        out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
        ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
        has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
      });
    }
  }

  return obligations;
}

function isKnownNumericBound(val: unknown): boolean {
  if (val === undefined || val === null || val === '') return false;
  if (typeof val === 'number') return Number.isFinite(val);
  if (UNKNOWN_RULE_PATTERN.test(cleanText(val))) return false;
  const num = Number(val);
  return Number.isFinite(num);
}

function roundBoundNumber(value: number): number {
  return Number.isFinite(value) ? Number(value.toPrecision(12)) : value;
}

function isDateLikeBound(val: unknown): string {
  const text = cleanText(val);
  if (!text || UNKNOWN_RULE_PATTERN.test(text)) return '';
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2})?/.test(text)) return text;
  if (/^\d{4}-\d{2}$/.test(text)) return text;
  if (/^\d{4}-W\d{2}$/i.test(text)) return text;
  if (/^\d{2}:\d{2}$/.test(text)) return text;
  return '';
}

function shiftObligationDate(raw: string, delta: -1 | 1): string {
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (full) {
    return new Date(Date.UTC(Number(full[1]), Number(full[2]) - 1, Number(full[3]) + delta)).toISOString().slice(0, 10);
  }
  const month = /^(\d{4})-(\d{2})$/.exec(raw);
  if (month) {
    return new Date(Date.UTC(Number(month[1]), Number(month[2]) - 1 + delta, 1)).toISOString().slice(0, 7);
  }
  const time = /^(\d{2}):(\d{2})$/.exec(raw);
  if (time) {
    const total = Number(time[1]) * 60 + Number(time[2]) + delta;
    if (total >= 0 && total < 1440) {
      return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
    }
  }
  const week = /^(\d{4})-W(\d{2})$/i.exec(raw);
  if (week) {
    const next = Number(week[2]) + delta;
    if (next >= 1 && next <= 52) return `${week[1]}-W${String(next).padStart(2, '0')}`;
  }
  return delta < 0 ? `<${raw}` : `>${raw}`;
}

function boundariesFromConstraint(feature: FeatureObligation, constraint: unknown, index: number): BoundaryCandidate[] {
  if (!isRecord(constraint)) return [];
  const field = cleanText(constraint.field ?? constraint.name) || feature.name;
  const out: BoundaryCandidate[] = [];
  const addPoint = (suffix: string, label: string, value: string | number): void => {
    out.push({
      id: `${feature.feature_id}:B:${index + 1}:${suffix}`,
      feature_id: feature.feature_id,
      scenario_id: null,
      field,
      label: `${field} ${label}`,
      value: value !== undefined ? String(value) : '',
      rule: cleanText(constraint.rule) || feature.rules,
      source: cleanText(constraint.source) || feature.source,
    });
  };
  const rawStep = isKnownNumericBound(constraint.step) ? Number(constraint.step) : NaN;
  const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
  if (isKnownNumericBound(constraint.min)) {
    const minVal = Number(constraint.min);
    const belowMin = roundBoundNumber(minVal - step);
    addPoint('min', `最小值(${minVal})`, minVal);
    addPoint('below_min', `小于最小值(${belowMin})`, belowMin);
  } else {
    const minDate = isDateLikeBound(constraint.minDate ?? constraint.min_date ?? constraint.min);
    if (minDate) {
      addPoint('date_min', `最小日期(${minDate})`, minDate);
      addPoint('date_before_min', `早于最小日期(${shiftObligationDate(minDate, -1)})`, shiftObligationDate(minDate, -1));
    }
  }
  if (isKnownNumericBound(constraint.max)) {
    const maxVal = Number(constraint.max);
    const aboveMax = roundBoundNumber(maxVal + step);
    addPoint('max', `最大值(${maxVal})`, maxVal);
    addPoint('above_max', `大于最大值(${aboveMax})`, aboveMax);
  } else {
    const maxDate = isDateLikeBound(constraint.maxDate ?? constraint.max_date ?? constraint.max);
    if (maxDate) {
      addPoint('date_max', `最大日期(${maxDate})`, maxDate);
      addPoint('date_after_max', `晚于最大日期(${shiftObligationDate(maxDate, 1)})`, shiftObligationDate(maxDate, 1));
    }
  }
  const minLen = constraint.min_length ?? constraint.minLength ?? constraint.minlength;
  const maxLen = constraint.max_length ?? constraint.maxLength ?? constraint.maxlength;
  if (isKnownNumericBound(minLen)) {
    const minLenVal = Number(minLen);
    if (minLenVal > 0) addPoint('below_min_len', `长度小于最小长度(${minLenVal - 1})`, minLenVal - 1);
    addPoint('min_len', `最小长度(${minLenVal})`, minLenVal);
  }
  if (isKnownNumericBound(maxLen)) {
    const maxLenVal = Number(maxLen);
    addPoint('max_len', `最大长度(${maxLenVal})`, maxLenVal);
    if (maxLenVal >= 0) addPoint('above_max_len', `长度大于最大长度(${maxLenVal + 1})`, maxLenVal + 1);
  }
  const pattern = cleanText(constraint.pattern);
  if (pattern && !UNKNOWN_RULE_PATTERN.test(pattern)) {
    addPoint('pattern_invalid', `不符合正则(${pattern})`, pattern);
  }
  const accept = cleanText(constraint.accept);
  if (accept && !UNKNOWN_RULE_PATTERN.test(accept)) {
    const tokens = accept.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (!tokens.some((t) => t === '*' || t === '*/*')) {
      addPoint('invalid_accept', `不在允许类型(${accept})`, accept);
    }
  }
  const maxSize = constraint.max_size_bytes ?? constraint.maxSize ?? constraint.max_size ?? constraint.maxFileSize;
  const maxSizeText = cleanText(maxSize);
  if (maxSizeText && !UNKNOWN_RULE_PATTERN.test(maxSizeText)) {
    addPoint('file_oversize', `超过大小上限(${maxSizeText})`, maxSizeText);
  }
  const ruleText = cleanText(constraint.rule)
    || (cleanText(constraint.kind).toLowerCase() === 'rule' ? cleanText(constraint.value) : '');
  if (out.length === 0 && ruleText && !UNKNOWN_RULE_PATTERN.test(ruleText)) {
    addPoint('rule', ruleText, cleanText(constraint.value));
  }
  return out;
}

export function deriveBoundaryObligations({
  features = [],
  scenarios = [],
  design = null,
  inventory = null,
  outOfScope = [],
}: DeriveBoundaryObligationsInput = {}): BoundaryObligation[] {
  const map = new Map<string, BoundaryObligation>();
  const featureById = new Map<string, FeatureObligation>(features.map((f) => [f.feature_id, f]));
  const canonMap = new Map<string, string>(
    features.map((f): [string, string] => [canonFeatureKey(f.feature_id), f.feature_id]).filter(([k]) => Boolean(k)),
  );
  const addBoundary = (item: BoundaryCandidate, feat: FeatureObligation | undefined): void => {
    if (!item.id || map.has(item.id)) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [item.id, item.label, item.feature_id, item.scenario_id]);
    const excluded = Boolean(feat?.out_of_scope) || Boolean(item.out_of_scope) || Boolean(oosMatch);
    const reason = feat?.out_of_scope_reason || cleanText(item.out_of_scope_reason) || oosMatch?.reason || '';
    const evidence = feat?.out_of_scope_evidence ?? (isRecord(item.out_of_scope_evidence) ? item.out_of_scope_evidence : undefined) ?? oosMatch?.evidence;
    map.set(item.id, {
      id: item.id,
      feature_id: cleanText(item.feature_id) || '',
      scenario_id: item.scenario_id ? cleanText(item.scenario_id) : null,
      field: cleanText(item.field) || feat?.name || '',
      label: cleanText(item.label) || item.id,
      value: cleanText(item.value) || '',
      rule: cleanText(item.rule) || feat?.rules || '',
      source: cleanText(item.source) || feat?.source || 'design',
      ...featureLocationMeta(feat),
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
    });
  };

  const explicitLists = [
    ...(isRecord(inventory) && Array.isArray(inventory.boundaries) ? inventory.boundaries : []),
    ...(isRecord(design) && Array.isArray(design.boundaries) ? design.boundaries : []),
  ];
  for (let i = 0; i < explicitLists.length; i += 1) {
    const raw = explicitLists[i];
    if (!isRecord(raw)) continue;
    const fid = resolveCanonicalFeatureId(raw.feature_id, featureById, canonMap);
    addBoundary({ ...raw, id: cleanText(raw.id) || `B-${i + 1}`, feature_id: fid }, featureById.get(fid));
  }

  for (const feat of features) {
    let addedForFeature = false;
    for (let i = 0; i < feat.boundaries.length; i += 1) {
      const b = feat.boundaries[i];
      const item: BoundaryCandidate = typeof b === 'string'
        ? { id: `${feat.feature_id}:B:${i + 1}`, feature_id: feat.feature_id, label: b, source: feat.source }
        : {
          ...(isRecord(b) ? b : {}),
          id: (isRecord(b) ? cleanText(b.id) : '') || `${feat.feature_id}:B:${i + 1}`,
          feature_id: feat.feature_id,
        };
      addBoundary(item, feat);
      addedForFeature = true;
    }
    for (let i = 0; i < feat.constraints.length; i += 1) {
      for (const b of boundariesFromConstraint(feat, feat.constraints[i], i)) {
        addBoundary(b, feat);
        addedForFeature = true;
      }
    }
    if (!addedForFeature && feat.kind === 'input' && !feat.constraints_unknown) {
      if (feat.rules) {
        const featCanon = canonFeatureKey(feat.feature_id);
        const boundarySc = scenarios.find((sc) => (
          (sc.feature_id === feat.feature_id || (featCanon && canonFeatureKey(sc.feature_id) === featCanon))
          && sc.scenario_type === '边界'
        ));
        addBoundary({
          id: boundarySc ? `B:${boundarySc.scenario_id}` : `${feat.feature_id}:边界`,
          feature_id: feat.feature_id,
          scenario_id: boundarySc?.scenario_id || null,
          field: feat.name,
          label: `${feat.name} 边界规则(${feat.rules})`,
          rule: feat.rules,
          source: feat.source,
        }, feat);
      } else if (!feat.out_of_scope) {
        addBoundary({
          id: `${feat.feature_id}:B:0:empty`,
          feature_id: feat.feature_id,
          scenario_id: null,
          field: feat.name,
          label: `${feat.name} 基线边界(空值/空白)`,
          value: '',
          rule: 'baseline_empty',
          source: feat.source,
        }, feat);
        addBoundary({
          id: `${feat.feature_id}:B:0:max_len`,
          feature_id: feat.feature_id,
          scenario_id: null,
          field: feat.name,
          label: `${feat.name} 基线边界(超长输入)`,
          value: '',
          rule: 'baseline_max_len',
          source: feat.source,
        }, feat);
      }
    }
  }

  const allScenarios = [
    ...scenarios,
    ...(isRecord(design) && Array.isArray(design.scenarios) ? design.scenarios : []),
  ];
  for (const sc of allScenarios) {
    if (!isRecord(sc)) continue;
    const sid = cleanText(sc.scenario_id ?? sc.id);
    const isBoundary = sc.scenario_type === '边界' || ['BVA', 'BOUNDARY'].includes(cleanText(sc.method).toUpperCase());
    if (!sid || !isBoundary) continue;
    const hasExisting = [...map.values()].some((b) => b.scenario_id === sid);
    if (!hasExisting) {
      const fid = resolveCanonicalFeatureId(sc.feature_id, featureById, canonMap);
      addBoundary({
        id: `B:${sid}`,
        feature_id: fid,
        scenario_id: sid,
        field: cleanText(sc.feature_name ?? sc.field),
        label: cleanText(sc.name ?? sc.title) || sid,
        source: cleanText(sc.source) || 'design',
      }, featureById.get(fid));
    }
  }

  return [...map.values()];
}

export function deriveEquivalenceObligations({
  features = [],
  scenarios = [],
  design = null,
  inventory = null,
  outOfScope = [],
}: DeriveEquivalenceObligationsInput = {}): EquivalenceObligation[] {
  const map = new Map<string, EquivalenceObligation>();
  const featureById = new Map<string, FeatureObligation>(features.map((f) => [f.feature_id, f]));
  const canonMap = new Map<string, string>(
    features.map((f): [string, string] => [canonFeatureKey(f.feature_id), f.feature_id]).filter(([k]) => Boolean(k)),
  );

  const addEq = (item: EquivalenceCandidate, feat: FeatureObligation | undefined): void => {
    if (!item.id || map.has(item.id)) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [item.id, item.label, item.feature_id, item.scenario_id]);
    const excluded = Boolean(feat?.out_of_scope) || Boolean(item.out_of_scope) || Boolean(oosMatch);
    const reason = feat?.out_of_scope_reason || cleanText(item.out_of_scope_reason) || oosMatch?.reason || '';
    const evidence = feat?.out_of_scope_evidence ?? (isRecord(item.out_of_scope_evidence) ? item.out_of_scope_evidence : undefined) ?? oosMatch?.evidence;
    map.set(item.id, {
      id: item.id,
      feature_id: cleanText(item.feature_id) || '',
      scenario_id: item.scenario_id ? cleanText(item.scenario_id) : null,
      partition_type: cleanText(item.partition_type) || 'valid',
      label: cleanText(item.label) || item.id,
      source: cleanText(item.source) || feat?.source || 'design',
      ...featureLocationMeta(feat),
      out_of_scope: excluded,
      out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
      ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
      has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
    });
  };

  const explicitLists = [
    ...(isRecord(inventory) && Array.isArray(inventory.equivalence_classes) ? inventory.equivalence_classes : []),
    ...(isRecord(design) && Array.isArray(design.equivalence_classes) ? design.equivalence_classes : []),
  ];
  for (let i = 0; i < explicitLists.length; i += 1) {
    const raw = explicitLists[i];
    if (!isRecord(raw)) continue;
    const fid = resolveCanonicalFeatureId(raw.feature_id, featureById, canonMap);
    addEq({ ...raw, id: cleanText(raw.id) || `EQ-${i + 1}`, feature_id: fid }, featureById.get(fid));
  }

  for (const feat of features) {
    if (feat.equivalence_classes.length > 0) {
      for (let i = 0; i < feat.equivalence_classes.length; i += 1) {
        const eq = feat.equivalence_classes[i];
        const item: EquivalenceCandidate = typeof eq === 'string'
          ? { id: `${feat.feature_id}:EQ:${i + 1}`, feature_id: feat.feature_id, label: eq }
          : {
            ...(isRecord(eq) ? eq : {}),
            id: (isRecord(eq) ? cleanText(eq.id) : '') || `${feat.feature_id}:EQ:${i + 1}`,
            feature_id: feat.feature_id,
          };
        addEq(item, feat);
      }
      continue;
    }
    const featScenarios = scenarios.filter((sc) => sc.feature_id === feat.feature_id);
    if (feat.kind === 'input') {
      const validSc = featScenarios.find((sc) => sc.scenario_type === '正常' || sc.scenario_type === '成功') || null;
      const invalidSc = featScenarios.find((sc) => sc.scenario_type === '失败' || sc.scenario_type === '异常' || sc.scenario_type === '无效') || null;
      addEq({
        id: `${feat.feature_id}:EQ:valid`,
        feature_id: feat.feature_id,
        scenario_id: validSc?.scenario_id || null,
        partition_type: 'valid',
        label: `${feat.name} 有效等价类`,
      }, feat);
      addEq({
        id: `${feat.feature_id}:EQ:invalid`,
        feature_id: feat.feature_id,
        scenario_id: invalidSc?.scenario_id || null,
        partition_type: 'invalid',
        label: `${feat.name} 无效等价类`,
      }, feat);
    } else if (feat.kind === 'enum' && feat.options.length > 0) {
      for (const opt of feat.options) {
        const optLower = opt.toLowerCase();
        const matched = featScenarios.find(
          (sc) => {
            const optVal = (sc as { option?: unknown }).option;
            return (typeof optVal === 'string' && optVal.toLowerCase() === optLower)
              || sc.name.toLowerCase().includes(optLower)
              || String(sc.input || '').toLowerCase().includes(optLower);
          },
        );
        addEq({
          id: `${feat.feature_id}:EQ:opt:${opt}`,
          feature_id: feat.feature_id,
          scenario_id: matched?.scenario_id || null,
          partition_type: 'option',
          label: `${feat.name} 选项(${opt})`,
        }, feat);
      }
    }
  }

  const designScenarios = isRecord(design) && Array.isArray(design.scenarios) ? design.scenarios : [];
  for (const sc of designScenarios) {
    if (!isRecord(sc)) continue;
    const sid = cleanText(sc.scenario_id ?? sc.id);
    const method = cleanText(sc.method).toUpperCase();
    if (!sid || !['EP', 'EQUIVALENCE'].includes(method)) continue;
    const hasExisting = [...map.values()].some((eq) => eq.scenario_id === sid);
    if (!hasExisting) {
      const fid = resolveCanonicalFeatureId(sc.feature_id, featureById, canonMap);
      const partitionType = cleanText(sc.expect_outcome).toLowerCase() === 'reject' ? 'invalid' : 'valid';
      addEq({
        id: `EQ:${sid}`,
        feature_id: fid,
        scenario_id: sid,
        partition_type: partitionType,
        label: cleanText(sc.name ?? sc.title) || sid,
        source: cleanText(sc.source) || 'design',
      }, featureById.get(fid));
    }
  }

  return [...map.values()];
}

function isSyntheticPlaceholderRequirement(
  id: string,
  rec: Record<string, unknown>,
  defaultSource: string,
): boolean {
  const upper = id.toUpperCase();
  const source = cleanText(rec.source || defaultSource).toLowerCase();
  if (upper === 'REQ-RECORDED' && source !== 'spec' && source !== 'prd') {
    return true;
  }
  if (
    upper === 'SELENIUM'
    && source !== 'spec'
    && source !== 'prd'
    && !cleanText(rec.description)
    && (!Array.isArray(rec.acceptance_criteria) || rec.acceptance_criteria.length === 0)
  ) {
    return true;
  }
  return false;
}

export function deriveRequirementObligations({
  requirements = null,
  scope = null,
  design = null,
  outOfScope = [],
}: DeriveRequirementObligationsInput = {}): RequirementObligation[] {
  const map = new Map<string, RequirementObligation>();
  const addReq = (raw: unknown, defaultSource: string): void => {
    const rec = typeof raw === 'string' ? { id: raw, title: raw } : raw;
    if (!isRecord(rec)) return;
    const id = cleanText(rec.id ?? rec.requirement_id ?? rec.req_id);
    const title = cleanText(rec.title ?? rec.name) || id;
    if (!id || isSyntheticPlaceholderRequirement(id, rec, defaultSource)) return;
    const oosMatch = findOutOfScopeMatch(outOfScope, [id, title]);
    const excluded = Boolean(rec.out_of_scope) || Boolean(oosMatch);
    const reason = cleanText(rec.out_of_scope_reason ?? rec.reason) || oosMatch?.reason || '';
    const evidence = (isRecord(rec.out_of_scope_evidence) ? rec.out_of_scope_evidence : undefined)
      ?? (excluded && isRecord(rec.evidence) ? rec.evidence : undefined)
      ?? oosMatch?.evidence;
    const existing = map.get(id);
    if (!existing) {
      map.set(id, {
        id,
        title,
        module: cleanText(rec.module) || '未分组',
        feature_ids: toStringList(rec.feature_ids ?? (rec.feature_id ? [rec.feature_id] : [])),
        scenario_ids: toStringList(rec.scenario_ids ?? (rec.scenario_id ? [rec.scenario_id] : [])),
        case_ids: toStringList(rec.case_ids ?? (rec.case_id ? [rec.case_id] : [])),
        source: cleanText(rec.source) || defaultSource,
        out_of_scope: excluded,
        out_of_scope_reason: excluded ? (reason || '未说明原因') : '',
        ...(excluded && evidence ? { out_of_scope_evidence: evidence } : {}),
        has_valid_out_of_scope_reason: excluded ? isValidOutOfScopeReason(reason, evidence) : true,
      });
      return;
    }
    const nextFids = toStringList(rec.feature_ids ?? (rec.feature_id ? [rec.feature_id] : []));
    const nextSids = toStringList(rec.scenario_ids ?? (rec.scenario_id ? [rec.scenario_id] : []));
    if (nextFids.length) existing.feature_ids = [...new Set([...existing.feature_ids, ...nextFids])];
    if (nextSids.length) existing.scenario_ids = [...new Set([...existing.scenario_ids, ...nextSids])];
  };

  for (const r of Array.isArray(requirements) ? requirements : []) {
    addReq(r, 'requirement');
  }
  const designReqs = isRecord(design) && Array.isArray(design.requirements) ? design.requirements : [];
  for (const r of designReqs) {
    addReq(r, 'design');
  }

  const scopeItems = Array.isArray(scope)
    ? scope
    : (isRecord(scope) && Array.isArray(scope.items) ? scope.items : []);
  for (const item of scopeItems) {
    const reqId = isRecord(item) ? cleanText(item.requirement_id ?? item.req_id) : '';
    if (!isRecord(item) || !reqId) continue;
    addReq({
      id: reqId,
      title: item.title,
      module: item.module,
      feature_id: item.feature_id,
      scenario_id: item.scenario_id,
      source: item.source || 'scope',
      out_of_scope: item.out_of_scope,
      out_of_scope_reason: item.out_of_scope_reason,
      ...(isRecord(item.out_of_scope_evidence) ? { out_of_scope_evidence: item.out_of_scope_evidence } : {}),
    }, 'scope');
  }

  return [...map.values()];
}

export function deriveUnknownConstraints({
  inventory = null,
  design = null,
  features = [],
}: DeriveUnknownConstraintsInput = {}): UnknownConstraintEntry[] {
  const items: UnknownConstraintEntry[] = [];
  const seen = new Set<string>();
  const pushItem = (entry: UnknownConstraintEntry): void => {
    const key = `${entry.feature_id || ''}:${entry.label}`.toLowerCase();
    if (!entry.label || seen.has(key)) return;
    seen.add(key);
    items.push(entry);
  };

  const rawLists = [
    ...(isRecord(inventory) && Array.isArray(inventory.unknown_constraints) ? inventory.unknown_constraints : []),
    ...(isRecord(inventory) && Array.isArray(inventory.unknown_scope) ? inventory.unknown_scope : []),
    ...(isRecord(design) && Array.isArray(design.unknown_constraints) ? design.unknown_constraints : []),
  ];
  for (const raw of rawLists) {
    if (typeof raw === 'string') {
      pushItem({ feature_id: '', label: cleanText(raw), reason: '约束规则未明确', source: 'inventory' });
    } else if (isRecord(raw)) {
      pushItem({
        feature_id: cleanText(raw.feature_id),
        label: cleanText(raw.label ?? raw.name ?? raw.field ?? raw.target),
        reason: cleanText(raw.reason) || '约束规则未明确',
        source: cleanText(raw.source) || 'inventory',
      });
    }
  }
  for (const feat of features) {
    if (feat.out_of_scope) continue;
    for (const c of feat.constraints || []) {
      if (hasUnknownConstraintValue(c)) {
        const field = cleanText(c.name ?? c.field ?? c.key);
        pushItem({
          feature_id: feat.feature_id,
          label: field ? `${feat.feature_id}:${field}` : `${feat.feature_id}(${feat.name})`,
          reason: '输入/业务约束边界未知',
          source: feat.source,
        });
      }
    }
    if (feat.constraints_unknown) {
      pushItem({
        feature_id: feat.feature_id,
        label: `${feat.feature_id}(${feat.name})`,
        reason: feat.rules ? `规则待确认：${feat.rules}` : '输入/业务约束边界未知',
        source: feat.source,
      });
    }
  }
  return items;
}

export function deriveObligations({
  inventory = null,
  scope = null,
  design = null,
  requirements = null,
  outOfScope = null,
}: DeriveObligationsInput = {}): DeriveObligationsResult {
  const normalizedOutOfScope = normalizeOutOfScopeList(
    outOfScope,
    isRecord(design) ? design.out_of_scope : null,
    isRecord(inventory) ? inventory.out_of_scope : null,
  );
  const features = deriveFeatureObligations({ inventory, scope, design, outOfScope: normalizedOutOfScope });
  const scenarios = deriveScenarioObligations({ features, design, outOfScope: normalizedOutOfScope });
  const boundaries = deriveBoundaryObligations({ features, scenarios, design, inventory, outOfScope: normalizedOutOfScope });
  const equivalence_classes = deriveEquivalenceObligations({ features, scenarios, design, inventory, outOfScope: normalizedOutOfScope });
  const reqObligations = deriveRequirementObligations({ requirements, scope, design, outOfScope: normalizedOutOfScope });
  const unknown_constraints = deriveUnknownConstraints({ inventory, design, features });

  return {
    features,
    scenarios,
    boundaries,
    equivalence_classes,
    requirements: reqObligations,
    unknown_constraints,
    unknownConstraints: unknown_constraints,
    out_of_scope: normalizedOutOfScope,
  };
}
