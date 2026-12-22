import { textOrEmpty } from './core/text.mts';
import { isRecord } from './files.mts';
// Three-level test design normalization (feature -> scenario -> case) and non-blocking coverage evaluation.
import { evaluatePlaybookCoverage } from './control-playbooks.mts';
import {
  buildCoverageMatrix,
  buildStructuredEvidence,
  classifyGaps,
  collectEvidence,
  deriveObligations,
  EIGHT_METRIC_DEFS,
  EIGHT_METRIC_KEYS,
  evaluateCompletionCoverageGate,
  evaluateCoverageEngine,
  evaluateDesignCoverageGate,
} from './coverage/index.mts';
import {
  applyControlAttributionToCompletionGate,
  detectCrudLifecycleBundle,
  type CompletionCoverageGateResult,
} from './coverage/gate.mts';
import {
  FEATURE_KIND_MAP as FEATURE_KIND_ALIASES,
  SCENARIO_TYPE_MAP as SCENARIO_TYPE_ALIASES,
} from './coverage/obligations.mts';

const NOISE_CONTROL_NAME = /^(×|✕|x|关闭|close)$/i;
const CANONICAL_SCENARIO_TYPES = Object.freeze([...new Set(Object.values(SCENARIO_TYPE_ALIASES))]);

const LEGACY_FORMAT_EXAMPLE = JSON.stringify({
  features: [
    {
      id: 'F01',
      module: '模块名',
      name: '功能点名称',
      kind: 'input',
      controls: ['控件名'],
      rules: '约束规则（可选）',
      scenarios: [
        { id: 'F01-S1', type: '正常', name: '合法输入验证' },
        { id: 'F01-S2', type: '无效', name: '非法输入拦截' },
        { id: 'F01-S3', type: '边界', name: '边界值校验' },
      ],
    },
  ],
  cases: [
    {
      id: 'TC-001',
      scenario: 'F01-S1',
      title: '功能点-正常场景用例标题',
      steps: ['1. 输入合法值并提交'],
      expected: ['1. 提交成功且结果正确'],
      priority: 'P1',
    },
  ],
  out_of_scope: [],
}, null, 2);

export interface OutOfScopeEntry {
  target: string;
  reason: string;
}

export interface CoverageScenario {
  id: string;
  type: string;
  raw_type?: string;
  name: string;
  option: string;
  feature_id?: string;
  feature_name?: string;
  module?: string;
  kind?: unknown;
  method?: unknown;
  expect_outcome?: unknown;
}

export interface CoverageFeature {
  id: string;
  module: string;
  name: string;
  kind: string;
  route: string;
  controls: string[];
  rules: string;
  options: string[];
  scenarios: CoverageScenario[];
}

export interface CoverageCase extends Record<string, unknown> {
  id: string;
  title?: unknown;
  module?: string;
  type?: string;
  covers?: string[];
  scenario_id?: string;
  feature_id?: string;
  feature_name?: string;
  scenario_type?: string;
  scenario_name?: string;
  steps?: unknown;
  expected?: unknown;
}

export interface NormalizedDesign {
  legacy: boolean;
  features: CoverageFeature[];
  scenarios: CoverageScenario[];
  cases: CoverageCase[];
  out_of_scope: OutOfScopeEntry[];
  discovered_playbooks?: unknown[];
  requirements?: unknown[];
  boundaries?: unknown[];
  equivalence_classes?: unknown[];
  unknown_constraints?: unknown[];
  featureMap: Map<string, CoverageFeature>;
  scenarioMap: Map<string, CoverageScenario>;
  caseScenarios: Map<string, string[]>;
  explicitCoversIds: Set<string>;
}

interface MissingScenario {
  key: string;
  label: string;
}

interface ObservedControl {
  name?: unknown;
  route?: unknown;
  role?: unknown;
}

interface ControlAttributionResult {
  observed_count: number;
  attributed_count: number;
  attribution_rate: number | null;
  unattributed: Array<{ route: string; role: string; name: string }>;
}

interface GranularityWarning {
  case: string;
  reason: string;
}

interface CaseRefSummary {
  id: string;
  title: unknown;
  status: string;
}

interface LegacyMatrixRow {
  feature_id: string;
  feature_name: string;
  scenario_id: string;
  scenario_type: string;
  scenario_name: string;
  excluded: boolean;
  fail_impacted: boolean;
  cases: CaseRefSummary[];
}

export interface EvaluateOptions {
  observed?: { all_controls?: unknown; all_testids?: unknown } | null;
  threshold?: number;
  caseStatuses?: Record<string, string>;
  discoveredPlaybooks?: unknown[] | null;
  inventory?: unknown;
  scope?: unknown;
  requirements?: unknown;
  outOfScope?: Array<string | OutOfScopeEntry> | null;
  executions?: unknown;
  replays?: unknown;
}

export function normalizeFeatureKind(raw: unknown): string {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'action';
  const key = String(raw).trim().toLowerCase();
  const mapped = FEATURE_KIND_ALIASES[key] || FEATURE_KIND_ALIASES[String(raw).trim()];
  if (!mapped) {
    throw new Error(`不支持的功能点类型 kind="${String(raw)}"；可选：input/enum/toggle/link/action/flow/display/api/permission（或对应中文）`);
  }
  return mapped;
}

export function normalizeScenarioType(raw: unknown, fallbackMethod: unknown = '', expectOutcome: unknown = ''): string {
  const clean = textOrEmpty(raw).trim();
  if (!clean) {
    const method = textOrEmpty(fallbackMethod).trim().toLowerCase();
    if (method === 'boundary' || method === 'bva') return '边界';
    const outcome = textOrEmpty(expectOutcome).trim().toLowerCase();
    if (outcome === 'reject') return '无效';
    return '正常';
  }
  const mapped = SCENARIO_TYPE_ALIASES[clean.toLowerCase()] || SCENARIO_TYPE_ALIASES[clean];
  if (!mapped) {
    throw new Error(`不支持的场景类型 type="${clean}"；可选：${CANONICAL_SCENARIO_TYPES.join('/')}`);
  }
  return mapped;
}

function normalizeOutOfScope(rawList: unknown): OutOfScopeEntry[] {
  if (!Array.isArray(rawList)) return [];
  const out: OutOfScopeEntry[] = [];
  for (const item of rawList) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ target: item.trim(), reason: '未说明原因' });
    } else if (isRecord(item)) {
      const target = textOrEmpty(item.target ?? item.name ?? item.id).trim();
      if (target) {
        out.push({
          target,
          reason: String(item.reason || '未说明原因').trim() || '未说明原因',
        });
      }
    }
  }
  return out;
}

function scenarioListForCase(item: Record<string, unknown>, index: number): string[] {
  const raw = item.covers ?? item.scenario ?? item.scenario_id ?? item.scenarios;
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  if (Array.isArray(raw)) {
    const cleaned = raw.map((v) => String(v || '').trim()).filter(Boolean);
    if (cleaned.length) return cleaned;
  }
  throw new Error(`第 ${index + 1} 条用例（${String(item.id || item.title)}）缺少 scenario 字段，必须关联到 features[].scenarios[].id`);
}

function validateFeatureScenarios(
  feat: Record<string, unknown>,
  fid: string,
  fname: string,
  scenarioMap: Map<string, CoverageScenario>,
): CoverageScenario[] {
  if (!Array.isArray(feat.scenarios) || feat.scenarios.length === 0) {
    throw new Error(`功能点 ${fid}（${fname}）缺少非空 scenarios 场景数组`);
  }
  const scenarios: CoverageScenario[] = [];
  for (let j = 0; j < feat.scenarios.length; j += 1) {
    const sc = feat.scenarios[j];
    if (!isRecord(sc) || !String(sc.id || '').trim() || !String(sc.name || '').trim()) {
      throw new Error(`功能点 ${fid} 的第 ${j + 1} 个场景缺少 id 或 name`);
    }
    const sid = String(sc.id).trim();
    if (scenarioMap.has(sid)) throw new Error(`场景 id 重复：${sid}`);
    const rawType = sc.type ?? sc.kind;
    const normalizedSc: CoverageScenario = {
      id: sid,
      type: normalizeScenarioType(rawType, sc.method, sc.expect_outcome),
      raw_type: textOrEmpty(rawType).trim(),
      name: String(sc.name).trim(),
      option: sc.option !== undefined && sc.option !== null ? String(sc.option).trim() : '',
      feature_id: fid,
      feature_name: fname,
      module: String(feat.module || '未分组').trim() || '未分组',
    };
    scenarioMap.set(sid, normalizedSc);
    scenarios.push(normalizedSc);
  }
  return scenarios;
}

function validateFeatures(rawFeatures: unknown): {
  features: CoverageFeature[];
  featureMap: Map<string, CoverageFeature>;
  scenarioMap: Map<string, CoverageScenario>;
} {
  if (!Array.isArray(rawFeatures) || rawFeatures.length === 0) {
    throw new Error('三级结构要求提供非空 features 功能点数组');
  }
  const features: CoverageFeature[] = [];
  const featureMap = new Map<string, CoverageFeature>();
  const scenarioMap = new Map<string, CoverageScenario>();

  for (let i = 0; i < rawFeatures.length; i += 1) {
    const feat = rawFeatures[i];
    if (!isRecord(feat)) throw new Error(`第 ${i + 1} 个功能点必须是 JSON 对象`);
    const fid = String(feat.id || '').trim();
    const fname = String(feat.name || '').trim();
    if (!fid || !fname) throw new Error(`第 ${i + 1} 个功能点缺少 id 或 name`);
    if (featureMap.has(fid)) throw new Error(`功能点 id 重复：${fid}`);
    const kind = normalizeFeatureKind(feat.kind);
    const scenarios = validateFeatureScenarios(feat, fid, fname, scenarioMap);
    const normalizedFeat: CoverageFeature = {
      id: fid,
      module: String(feat.module || '未分组').trim() || '未分组',
      name: fname,
      kind,
      route: String(feat.route || '').trim(),
      controls: Array.isArray(feat.controls) ? feat.controls.map((c) => String(c || '').trim()).filter(Boolean) : [],
      rules: feat.rules !== undefined && feat.rules !== null ? String(feat.rules).trim() : '',
      options: Array.isArray(feat.options) ? feat.options.map((o) => String(o || '').trim()).filter(Boolean) : [],
      scenarios,
    };
    featureMap.set(fid, normalizedFeat);
    features.push(normalizedFeat);
  }
  return { features, featureMap, scenarioMap };
}

export function normalizeDesign(payload: unknown, { strictStructure = true } = {}): NormalizedDesign {
  if (Array.isArray(payload)) {
    if (strictStructure) {
      throw new Error(
        'plan write 不再接受旧版纯用例数组；请先按「功能点 → 场景 → 用例」三级结构拆解并提交对象格式。\n示例：\n'
        + LEGACY_FORMAT_EXAMPLE,
      );
    }
    return {
      legacy: true,
      features: [],
      scenarios: [],
      cases: payload as CoverageCase[],
      out_of_scope: [],
      featureMap: new Map(),
      scenarioMap: new Map(),
      caseScenarios: new Map(),
      explicitCoversIds: new Set(),
    };
  }
  if (!isRecord(payload)) {
    throw new Error('用例输入需要是包含 features 与 cases 的 JSON 对象');
  }
  const { features, featureMap, scenarioMap } = validateFeatures(payload.features);
  if (!Array.isArray(payload.cases) || payload.cases.length === 0) {
    throw new Error('三级结构要求提供非空 cases 用例数组');
  }
  const cases: CoverageCase[] = [];
  const caseScenarios = new Map<string, string[]>();
  const explicitCoversIds = new Set<string>();
  for (let idx = 0; idx < payload.cases.length; idx += 1) {
    const item = payload.cases[idx];
    if (!isRecord(item) || !String(item.title || '').trim()) {
      throw new Error(`第 ${idx + 1} 条用例缺少 title`);
    }
    const scIds = scenarioListForCase(item, idx);
    for (const sid of scIds) {
      if (!scenarioMap.has(sid)) {
        throw new Error(`用例 ${String(item.id || `#${idx + 1}`)} 引用了不存在的场景 ${sid}`);
      }
    }
    const primary = scenarioMap.get(scIds[0]!)!;
    const id = String(item.id || `TC-${String(idx + 1).padStart(3, '0')}`).trim();
    if (Array.isArray(item.covers)) explicitCoversIds.add(id);
    cases.push({
      ...item,
      id,
      module: String(item.module || primary.module || '未分组').trim() || '未分组',
      type: String(item.type || '功能').trim() || '功能',
      covers: [...scIds],
      feature_id: primary.feature_id,
      feature_name: primary.feature_name,
      scenario_id: primary.id,
      scenario_type: primary.type,
      scenario_name: primary.name,
    });
    caseScenarios.set(id, scIds);
  }
  return {
    legacy: false,
    features,
    scenarios: [...scenarioMap.values()],
    cases,
    out_of_scope: normalizeOutOfScope(payload.out_of_scope),
    ...(Array.isArray(payload.discovered_playbooks)
      ? { discovered_playbooks: payload.discovered_playbooks }
      : {}),
    ...(Array.isArray(payload.requirements) ? { requirements: payload.requirements } : {}),
    ...(Array.isArray(payload.boundaries) ? { boundaries: payload.boundaries } : {}),
    ...(Array.isArray(payload.equivalence_classes) ? { equivalence_classes: payload.equivalence_classes } : {}),
    ...(Array.isArray(payload.unknown_constraints) ? { unknown_constraints: payload.unknown_constraints } : {}),
    featureMap,
    scenarioMap,
    caseScenarios,
    explicitCoversIds,
  };
}

function hasScenarioType(scenarios: CoverageScenario[], wanted: string): boolean {
  if (wanted === '失败' || wanted === '异常' || wanted === '无效') {
    return scenarios.some((sc) => sc.type === '失败' || sc.type === '异常' || sc.type === '无效');
  }
  if (wanted === '正常' || wanted === '成功') {
    return scenarios.some((sc) => sc.type === '正常' || sc.type === '成功');
  }
  return scenarios.some((sc) => sc.type === wanted);
}

const TOGGLE_ON_NAME = /(开启|启用|打开|选中|默认|切换[为到至]?|进入|turn\s*on|enable)/i;
const TOGGLE_OFF_NAME = /(关闭|禁用|取消|切回|退出|恢复|收起|移除|turn\s*off|disable)/i;

function missingToggleScenarios(feature: CoverageFeature, scenarios: CoverageScenario[]): MissingScenario[] {
  const opts = Array.isArray(feature.options) ? feature.options.filter(Boolean) : [];
  if (opts.length >= 2) {
    const missingOpts = opts.filter((opt) => {
      const target = opt.toLowerCase();
      return !scenarios.some((sc) => (
        (sc.option && sc.option.toLowerCase() === target)
        || sc.name.toLowerCase().includes(target)
      ));
    });
    if (missingOpts.length === 0) return [];
  }
  const hasOn = hasScenarioType(scenarios, '开启')
    || (scenarios.length >= 2 && scenarios.some((sc) => TOGGLE_ON_NAME.test(sc.name)));
  const hasOff = hasScenarioType(scenarios, '关闭')
    || (scenarios.length >= 2 && scenarios.some((sc) => TOGGLE_OFF_NAME.test(sc.name)));
  const missing: MissingScenario[] = [];
  if (!hasOn) missing.push({ key: `${feature.id}:开启`, label: `${feature.id}:开启(缺失)` });
  if (!hasOff) missing.push({ key: `${feature.id}:关闭`, label: `${feature.id}:关闭(缺失)` });
  return missing;
}

function requiredEnumScenarios(feature: CoverageFeature, scenarios: CoverageScenario[]): MissingScenario[] {
  const missing: MissingScenario[] = [];
  const opts = Array.isArray(feature.options) ? feature.options : [];
  if (!opts.length) {
    if (!hasScenarioType(scenarios, '选项') && !hasScenarioType(scenarios, '正常') && !hasScenarioType(scenarios, '成功')) {
      missing.push({ key: `${feature.id}:选项`, label: `${feature.id}:选项(缺失)` });
    }
    return missing;
  }
  for (const opt of opts) {
    const target = opt.toLowerCase();
    const matched = scenarios.some((sc) => (
      (sc.option && sc.option.toLowerCase() === target)
      || sc.name.toLowerCase().includes(target)
    ));
    if (!matched) {
      missing.push({ key: `${feature.id}:选项:${opt}`, label: `${feature.id}:选项:${opt}(缺失)` });
    }
  }
  return missing;
}

export function requiredScenarios(feature: CoverageFeature): MissingScenario[] {
  const kind = normalizeFeatureKind(feature.kind);
  const scenarios: CoverageScenario[] = (Array.isArray(feature.scenarios) ? feature.scenarios : []).map((sc) => ({
    ...sc,
    type: normalizeScenarioType(sc.type ?? sc.kind, sc.method, sc.expect_outcome),
    name: String(sc.name || ''),
    option: sc.option !== undefined && sc.option !== null ? String(sc.option).trim() : '',
  }));
  const missing: MissingScenario[] = [];

  if (kind === 'input') {
    if (!hasScenarioType(scenarios, '正常')) missing.push({ key: `${feature.id}:正常`, label: `${feature.id}:正常(缺失)` });
    if (!hasScenarioType(scenarios, '无效')) missing.push({ key: `${feature.id}:无效`, label: `${feature.id}:无效(缺失)` });
    if (feature.rules && !hasScenarioType(scenarios, '边界')) {
      missing.push({ key: `${feature.id}:边界`, label: `${feature.id}:边界(缺失)` });
    }
    return missing;
  }
  if (kind === 'enum') return requiredEnumScenarios(feature, scenarios);
  if (kind === 'toggle') return missingToggleScenarios(feature, scenarios);
  const byKind: Record<string, string[]> = {
    link: ['成功'],
    action: ['成功', '失败'],
    flow: ['正常', '异常'],
    display: ['正常'],
    api: ['正常', '异常'],
    permission: ['正常', '无权限'],
  };
  for (const needed of byKind[kind] || ['正常']) {
    if (!hasScenarioType(scenarios, needed)) {
      missing.push({ key: `${feature.id}:${needed}`, label: `${feature.id}:${needed}(缺失)` });
    }
  }
  return missing;
}

function matchesOutOfScope(outOfScope: OutOfScopeEntry[], candidates: unknown[]): boolean {
  if (!outOfScope.length) return false;
  const cleanCandidates = candidates.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean);
  for (const item of outOfScope) {
    const target = item.target.trim().toLowerCase();
    const isPrefix = target.startsWith('prefix:');
    const prefix = isPrefix ? target.slice('prefix:'.length).trim() : '';
    for (const cand of cleanCandidates) {
      if (isPrefix) {
        if (prefix.length > 0 && cand.startsWith(prefix)) return true;
      } else if (cand === target) {
        return true;
      }
    }
  }
  return false;
}

function flattenText(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v || '')).join(' ');
  return String(value || '');
}

function buildAttributionCorpus(design: NormalizedDesign): { featureCorpus: Array<{ id: string; text: string }>; caseCorpus: string } {
  const featureCorpus = design.features.map((feat) => ({
    id: feat.id,
    text: `${feat.id} ${feat.name} ${feat.controls.join(' ')} ${feat.options.join(' ')}`.toLowerCase(),
  }));
  const caseCorpus = design.cases
    .map((c) => `${String(c.title || '')} ${flattenText(c.steps)} ${flattenText(c.expected)}`)
    .join(' ')
    .toLowerCase();
  return { featureCorpus, caseCorpus };
}

function isControlAttributed(
  control: ObservedControl,
  corpus: { featureCorpus: Array<{ id: string; text: string }>; caseCorpus: string },
  outOfScope: OutOfScopeEntry[],
): boolean {
  const label = String(control.name || '').trim();
  const route = String(control.route || '').trim();
  if (matchesOutOfScope(outOfScope, [label, route])) return true;
  const needle = label.toLowerCase();
  if (!needle) return true;
  if (corpus.caseCorpus.includes(needle)) return true;
  return corpus.featureCorpus.some((f) => f.text.includes(needle));
}

function evaluateControlAttribution(
  design: NormalizedDesign,
  observed: { all_controls?: unknown; all_testids?: unknown } | null | undefined,
  outOfScope: OutOfScopeEntry[],
): ControlAttributionResult {
  const rawControls = Array.isArray(observed?.all_controls) ? observed.all_controls : [];
  const seenControls = new Set<string>();
  const filteredControls: ObservedControl[] = [];
  for (const raw of rawControls) {
    const ctrl = raw as ObservedControl | null | undefined;
    const name = String(ctrl?.name || '').trim();
    if (!name || NOISE_CONTROL_NAME.test(name)) continue;
    const role = String(ctrl?.role || 'control').trim().toLowerCase();
    const dedupKey = `${role}::${name.toLowerCase()}`;
    if (seenControls.has(dedupKey)) continue;
    seenControls.add(dedupKey);
    filteredControls.push({ ...ctrl, role: ctrl?.role || 'control', name });
  }
  const corpus = buildAttributionCorpus(design);

  if (filteredControls.length > 0) {
    const unattributed: Array<{ route: string; role: string; name: string }> = [];
    const seenUnattributed = new Set<string>();
    let attributed = 0;
    for (const ctrl of filteredControls) {
      if (isControlAttributed(ctrl, corpus, outOfScope)) {
        attributed += 1;
      } else {
        const entry = { route: String(ctrl.route || '/'), role: String(ctrl.role || 'control'), name: textOrEmpty(ctrl.name) };
        const key = `${entry.role.toLowerCase()}::${entry.name.trim().toLowerCase()}`;
        if (!seenUnattributed.has(key)) {
          seenUnattributed.add(key);
          unattributed.push(entry);
        }
      }
    }
    return {
      observed_count: filteredControls.length,
      attributed_count: attributed,
      attribution_rate: Number((attributed / filteredControls.length).toFixed(4)),
      unattributed,
    };
  }

  const seenTestIds = new Set<string>();
  const testids: string[] = [];
  for (const rawTid of Array.isArray(observed?.all_testids) ? observed.all_testids : []) {
    const tid = String(rawTid || '').trim();
    if (!tid) continue;
    const key = tid.toLowerCase();
    if (seenTestIds.has(key)) continue;
    seenTestIds.add(key);
    testids.push(tid);
  }
  if (!testids.length) {
    return { observed_count: 0, attributed_count: 0, attribution_rate: null, unattributed: [] };
  }
  const unattributed: Array<{ route: string; role: string; name: string }> = [];
  let attributed = 0;
  for (const tid of testids) {
    if (isControlAttributed({ name: tid, route: '' }, corpus, outOfScope)) attributed += 1;
    else {
      unattributed.push({ route: '/', role: 'data-testid', name: tid });
    }
  }
  return {
    observed_count: testids.length,
    attributed_count: attributed,
    attribution_rate: Number((attributed / testids.length).toFixed(4)),
    unattributed,
  };
}

const POSITIVE_SCENARIO_TYPE_RE = /^(?:正常|成功|normal|success|valid|happy|accept)$/i;
const NEGATIVE_SCENARIO_TYPE_RE = /^(?:无效|失败|异常|无权限|invalid|fail|failed|error|exception|reject|forbidden|unauthorized)$/i;

function hasMixedPolarityScenarios(
  linkedScenarios: string[],
  scenarioMap: Map<string, CoverageScenario>,
): boolean {
  let hasPositive = false;
  let hasNegative = false;
  for (const sid of linkedScenarios) {
    const sc = scenarioMap.get(sid);
    if (!sc) continue;
    const scType = String(sc.type || '').trim();
    const outcome = String(sc.expect_outcome || '').trim().toLowerCase();
    if (outcome === 'reject' || NEGATIVE_SCENARIO_TYPE_RE.test(scType)) {
      hasNegative = true;
    } else if (outcome === 'accept' || POSITIVE_SCENARIO_TYPE_RE.test(scType)) {
      hasPositive = true;
    }
    if (hasPositive && hasNegative) return true;
  }
  return false;
}

function collectGranularityWarnings(design: NormalizedDesign): GranularityWarning[] {
  const warnings: GranularityWarning[] = [];
  for (const item of design.cases) {
    const linkedScenarios = design.caseScenarios.get(item.id) || [];
    const usesCovers = design.explicitCoversIds ? design.explicitCoversIds.has(item.id) : Array.isArray(item.covers);
    const isFlowType = ['flow', '闭环', 'e2e'].includes(String(item.type || '').trim().toLowerCase());
    if (!isFlowType && linkedScenarios.length > 1 && hasMixedPolarityScenarios(linkedScenarios, design.scenarioMap)) {
      warnings.push({
        case: item.id,
        reason: `一条用例混绑正向与负向互斥场景（${linkedScenarios.join(', ')}），请拆分为独立正向与负向用例`,
      });
    } else if (linkedScenarios.length > 1 && !(usesCovers && linkedScenarios.length <= 8) && !isFlowType) {
      warnings.push({ case: item.id, reason: `一条用例同时关联 ${linkedScenarios.length} 个场景（${linkedScenarios.join(', ')}），建议按 1 用例 = 1 场景拆分` });
    }
    const singleScenarioName = linkedScenarios.length === 1
      ? (design.scenarioMap.get(linkedScenarios[0]!)?.name ?? '')
      : '';
    const crudBundleReason = detectCrudLifecycleBundle(
      item,
      linkedScenarios.length === 1 ? [singleScenarioName] : undefined,
    );
    if (crudBundleReason) {
      warnings.push({ case: item.id, reason: crudBundleReason });
    }
    const title = String(item.title || '');
    const feature = item.feature_id ? design.featureMap.get(item.feature_id) : undefined;
    if (feature && feature.kind !== 'enum') {
      if (title.split('/').length >= 3 || title.split('、').length >= 3) {
        warnings.push({ case: item.id, reason: `用例标题「${title}」疑似捆绑多个子条件，建议拆成独立用例` });
      }
      if (
        linkedScenarios.length === 1
        && (singleScenarioName.split('/').length >= 3 || singleScenarioName.split('、').length >= 3)
      ) {
        warnings.push({ case: item.id, reason: `关联场景「${singleScenarioName}」疑似捆绑多个子条件，建议拆成独立用例` });
      }
    }
  }
  for (const feat of design.features) {
    if (Array.isArray(feat.controls) && feat.controls.length > 8) {
      warnings.push({
        case: feat.id,
        reason: `功能点 ${feat.id}（${feat.name}）归并了 ${feat.controls.length} 个控件（> 8），建议按业务子功能拆分`,
      });
    }
  }
  return warnings;
}

function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined) return '未知';
  return `${Math.round(value * 100)}%`;
}

function buildWarningsList({
  uncoveredFeatures,
  scenarioCoverage,
  uncoveredScenarios,
  controlEval,
  granularityWarnings,
  threshold,
}: {
  uncoveredFeatures: string[];
  scenarioCoverage: number | null;
  uncoveredScenarios: string[];
  controlEval: ControlAttributionResult;
  granularityWarnings: GranularityWarning[];
  threshold: number;
}): string[] {
  const warnings: string[] = [];
  if (uncoveredFeatures.length) {
    warnings.push(`有 ${uncoveredFeatures.length} 个功能点尚无对应用例：${uncoveredFeatures.join('、')}`);
  }
  if (scenarioCoverage !== null && scenarioCoverage < threshold) {
    const sample = uncoveredScenarios.slice(0, 6).join('、');
    const suffix = uncoveredScenarios.length > 6 ? ` 等共 ${uncoveredScenarios.length} 项` : '';
    warnings.push(
      `场景覆盖率 ${formatPct(scenarioCoverage)} 低于建议阈值 ${formatPct(threshold)}（缺口：${sample}${suffix}`
      + '；提示：action/flow 需覆盖正向 normal/success 与反向 invalid/error/exception；toggle 需覆盖 on/off 或在 options 列出模式并分别建场景；无关功能写入 out_of_scope）',
    );
  }
  if (controlEval.attribution_rate !== null && controlEval.attribution_rate < threshold) {
    const sample = controlEval.unattributed.slice(0, 6).map((c) => c.name).join('、');
    const suffix = controlEval.unattributed.length > 6 ? ` 等共 ${controlEval.unattributed.length} 个` : '';
    warnings.push(`已采集页面控件归属率 ${formatPct(controlEval.attribution_rate)} 低于 ${formatPct(threshold)}（未归属：${sample}${suffix}；不在测试范围可写进 out_of_scope）`);
  }
  for (const gw of granularityWarnings.slice(0, 5)) {
    warnings.push(`粒度提醒（${gw.case}）：${gw.reason}`);
  }
  return warnings;
}

function buildLegacyFallback(threshold: number) {
  const warning = '旧版纯数组结构无法度量覆盖率，请改用功能点 → 场景 → 用例三级结构';
  return {
    measured: false,
    passed: false,
    threshold,
    feature_coverage: null,
    scenario_coverage: null,
    control_attribution: null,
    metrics: null,
    metric_details: null,
    pass_rate: { rate: null, passed: 0, failed: 0, judged: 0 },
    blocked: { count: 0, case_ids: [], items: [] },
    unverified: { count: 0, case_ids: [], items: [] },
    unknown_scope: { count: 0, items: [] },
    excluded: { count: 0, items: [] },
    uncovered_features: [],
    uncovered_scenarios: [],
    unattributed_controls: [],
    granularity_warnings: [],
    out_of_scope: [],
    fail_impacted_scenarios: [],
    matrix: [],
    traceability_matrix: [],
    gaps: null,
    gates: null,
    warnings: [warning],
    next_required_action: warning,
  };
}

function indexCasesByScenario(design: NormalizedDesign, caseStatuses: Record<string, string>) {
  const coveredScenarioIds = new Set<string>();
  const casesByScenario = new Map<string, CaseRefSummary[]>();
  for (const item of design.cases) {
    const scIds = design.caseScenarios.get(item.id) || (item.scenario_id ? [item.scenario_id] : []);
    for (const sid of scIds) {
      coveredScenarioIds.add(sid);
      if (!casesByScenario.has(sid)) casesByScenario.set(sid, []);
      casesByScenario.get(sid)!.push({
        id: item.id,
        title: item.title,
        status: caseStatuses[item.id] || '未执行',
      });
    }
  }
  return { coveredScenarioIds, casesByScenario };
}

function evaluateLegacyMatrix(
  design: NormalizedDesign,
  outOfScope: OutOfScopeEntry[],
  coveredScenarioIds: Set<string>,
  casesByScenario: Map<string, CaseRefSummary[]>,
) {
  let inScopeFeatures = 0;
  let coveredFeaturesCount = 0;
  const uncoveredFeatures: string[] = [];
  let inScopeScenarios = 0;
  let coveredScenariosCount = 0;
  let missingRequiredCount = 0;
  const uncoveredScenarios: string[] = [];
  const matrix: LegacyMatrixRow[] = [];

  for (const feat of design.features) {
    const featExcluded = matchesOutOfScope(outOfScope, [feat.id, feat.name, feat.route]);
    if (!featExcluded) {
      inScopeFeatures += 1;
      const hasAnyCase = feat.scenarios.some((sc) => coveredScenarioIds.has(sc.id));
      if (hasAnyCase) coveredFeaturesCount += 1;
      else {
        uncoveredFeatures.push(`${feat.id}(${feat.name})`);
      }
    }
    for (const sc of feat.scenarios) {
      const scExcluded = featExcluded || matchesOutOfScope(outOfScope, [sc.id, sc.name, `${feat.id}:${sc.type}`]);
      const linked = casesByScenario.get(sc.id) || [];
      const failImpacted = linked.some((c) => /fail|失败/i.test(String(c.status || '')));
      matrix.push({
        feature_id: feat.id,
        feature_name: feat.name,
        scenario_id: sc.id,
        scenario_type: sc.type,
        scenario_name: sc.name,
        excluded: scExcluded,
        fail_impacted: failImpacted,
        cases: linked,
      });
      if (!scExcluded) {
        inScopeScenarios += 1;
        if (linked.length > 0) coveredScenariosCount += 1;
        else {
          uncoveredScenarios.push(`${sc.id}(${sc.name})`);
        }
      }
    }
    if (!featExcluded) {
      for (const req of requiredScenarios(feat)) {
        if (!matchesOutOfScope(outOfScope, [req.key, req.label])) {
          missingRequiredCount += 1;
          inScopeScenarios += 1;
          uncoveredScenarios.push(req.label);
        }
      }
    }
  }

  return {
    inScopeFeatures,
    coveredFeaturesCount,
    uncoveredFeatures,
    inScopeScenarios,
    coveredScenariosCount,
    missingRequiredCount,
    uncoveredScenarios,
    matrix,
  };
}

export function evaluate(
  rawDesign: unknown,
  {
    observed = null,
    threshold = 0.8,
    caseStatuses = {},
    discoveredPlaybooks = null,
    inventory = null,
    scope = null,
    requirements = null,
    outOfScope = null,
    executions = null,
    replays = null,
  }: EvaluateOptions = {},
) {
  if (!rawDesign || (isRecord(rawDesign) && rawDesign.legacy) || Array.isArray(rawDesign)) {
    return buildLegacyFallback(threshold);
  }

  const design: NormalizedDesign = isRecord(rawDesign) && rawDesign.caseScenarios instanceof Map
    ? (rawDesign as unknown as NormalizedDesign)
    : normalizeDesign(rawDesign, { strictStructure: true });

  const resolvedOutOfScope: OutOfScopeEntry[] = [
    ...(Array.isArray(design.out_of_scope) ? design.out_of_scope : []),
    ...(Array.isArray(outOfScope) ? outOfScope.map((o) => (typeof o === 'string' ? { target: o, reason: '范围排除' } : o)) : []),
  ];
  const { coveredScenarioIds, casesByScenario } = indexCasesByScenario(design, caseStatuses);
  const stats = evaluateLegacyMatrix(design, resolvedOutOfScope, coveredScenarioIds, casesByScenario);

  // Zero denominator NEVER fabricates 1 (100%): unknown/empty denominator strictly yields null.
  const featureCoverage = stats.inScopeFeatures > 0
    ? Number((stats.coveredFeaturesCount / stats.inScopeFeatures).toFixed(4))
    : null;
  const scenarioCoverage = stats.inScopeScenarios > 0
    ? Number((stats.coveredScenariosCount / stats.inScopeScenarios).toFixed(4))
    : null;
  const controlEval = evaluateControlAttribution(design, observed, resolvedOutOfScope);
  const granularityWarnings = collectGranularityWarnings(design);
  const warnings = buildWarningsList({
    uncoveredFeatures: stats.uncoveredFeatures,
    scenarioCoverage,
    uncoveredScenarios: stats.uncoveredScenarios,
    controlEval,
    granularityWarnings,
    threshold,
  });

  const resolvedPlaybooks = Array.isArray(discoveredPlaybooks)
    ? discoveredPlaybooks
    : (isRecord(rawDesign) && Array.isArray(rawDesign.discovered_playbooks) ? rawDesign.discovered_playbooks : null);
  const playbookEval = Array.isArray(resolvedPlaybooks) && resolvedPlaybooks.length > 0
    ? (evaluatePlaybookCoverage(design, resolvedPlaybooks) as { warnings?: string[] } | null)
    : null;
  if (playbookEval?.warnings && playbookEval.warnings.length > 0) {
    warnings.push(...playbookEval.warnings);
  }

  const engine = evaluateCoverageEngine({
    inventory: inventory as Record<string, unknown> | unknown[] | null | undefined,
    scope: scope as Record<string, unknown> | unknown[] | null | undefined,
    design: design as unknown as Record<string, unknown>,
    requirements: requirements as unknown[] | null | undefined,
    outOfScope: resolvedOutOfScope,
    executions: executions ?? caseStatuses,
    replays,
  }) as {
    metrics: unknown;
    metric_details: unknown;
    pass_rate: unknown;
    blocked: unknown;
    unverified: unknown;
    unknown_scope: unknown;
    excluded: unknown;
    evidence: { structured: unknown };
    matrix: unknown;
    gaps: unknown;
    gates?: {
      design?: { passed?: boolean; blockers?: Array<string | { message?: string; code?: string }> };
      completion?: CompletionCoverageGateResult;
    };
  };

  const controlAttributionInput = {
    observed_count: controlEval.observed_count,
    attributed_count: controlEval.attributed_count,
    unattributed_count: controlEval.unattributed.length,
    unattributed: controlEval.unattributed,
    verified_non_interactive: Boolean(isRecord(inventory) && inventory.verified_non_interactive === true),
  };
  const gatedCompletion = engine.gates?.completion
    ? applyControlAttributionToCompletionGate(engine.gates.completion, controlAttributionInput)
    : undefined;
  const resolvedGates = engine.gates
    ? {
      ...engine.gates,
      ...(gatedCompletion ? { completion: gatedCompletion } : {}),
    }
    : engine.gates;

  const failImpactedScenarios = stats.matrix
    .filter((m) => m.fail_impacted === true && !m.excluded)
    .map((m) => m.scenario_id);
  const hasCaseStatuses = isRecord(caseStatuses) && Object.keys(caseStatuses).length > 0;
  const designGateFailed = Boolean(resolvedGates?.design && resolvedGates.design.passed === false);
  const completionControlBlocked = Boolean(
    gatedCompletion
    && gatedCompletion.blockers.some((b) => b.startsWith('ZERO_CONTROLS_OBSERVED:') || b.startsWith('UNATTRIBUTED_CONTROLS:')),
  );
  const overallPassed = warnings.length === 0
    && featureCoverage !== null
    && scenarioCoverage !== null
    && !designGateFailed
    && !completionControlBlocked;
  const designBlockers = designGateFailed && Array.isArray(resolvedGates?.design?.blockers)
    ? resolvedGates.design.blockers.slice(0, 3).map((b) => (typeof b === 'string' ? b : b?.message || b?.code || '')).filter(Boolean)
    : [];
  const baseAction = warnings.length
    ? '存在覆盖缺口或未归属控件：属于本次范围请补充场景/用例后增量 plan write，不在范围可写入 out_of_scope，拿不准可保留交由报告人工核对'
    : designGateFailed
      ? `设计覆盖门禁未通过${designBlockers.length ? `（${designBlockers.join('；')}）` : ''}：请补齐缺失场景/用例后增量 plan write`
      : completionControlBlocked
        ? `控件盘点或归属校验未通过（${controlEval.attributed_count}/${controlEval.observed_count}），禁止宣称完整覆盖`
        : '三级结构与覆盖检查全部通过';
  const failHint = failImpactedScenarios.length > 0 && hasCaseStatuses
    ? `；受连带失败影响的场景（${failImpactedScenarios.length}）：${failImpactedScenarios.join(', ')}`
    : '';

  return {
    measured: true,
    passed: overallPassed,
    threshold,
    feature_coverage: featureCoverage,
    scenario_coverage: scenarioCoverage,
    control_attribution: controlEval.attribution_rate,
    metrics: engine.metrics,
    metric_details: engine.metric_details,
    pass_rate: engine.pass_rate,
    blocked: engine.blocked,
    unverified: engine.unverified,
    unknown_scope: engine.unknown_scope,
    excluded: engine.excluded,
    structured_evidence: engine.evidence.structured,
    ...(playbookEval ? { playbook_coverage: playbookEval } : {}),
    counts: {
      features_total: design.features.length,
      features_in_scope: stats.inScopeFeatures,
      features_covered: stats.coveredFeaturesCount,
      scenarios_declared: design.scenarios.length,
      scenarios_missing_required: stats.missingRequiredCount,
      scenarios_in_scope: stats.inScopeScenarios,
      scenarios_covered: stats.coveredScenariosCount,
      controls_observed: controlEval.observed_count,
      controls_attributed: controlEval.attributed_count,
      out_of_scope: resolvedOutOfScope.length,
    },
    uncovered_features: stats.uncoveredFeatures,
    uncovered_scenarios: stats.uncoveredScenarios,
    unattributed_controls: controlEval.unattributed,
    granularity_warnings: granularityWarnings,
    out_of_scope: resolvedOutOfScope,
    fail_impacted_scenarios: failImpactedScenarios,
    matrix: stats.matrix,
    traceability_matrix: engine.matrix,
    gaps: engine.gaps,
    gates: resolvedGates,
    warnings,
    next_required_action: `${baseAction}${failHint}`,
  };
}

export {
  buildCoverageMatrix,
  buildStructuredEvidence,
  classifyGaps,
  collectEvidence,
  deriveObligations,
  EIGHT_METRIC_DEFS,
  EIGHT_METRIC_KEYS,
  evaluateCompletionCoverageGate,
  evaluateCoverageEngine,
  evaluateDesignCoverageGate,
};
