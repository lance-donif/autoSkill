// Target parsing, UI/API normalization, prose synthesis, metadata, and oracle safety for case submission.
import { textOrEmpty } from './core/text.mts';
import * as candidatePublication from './candidate-publication.mts';
import * as caseDocument from './case-document.mts';
import { needsProseSynthesis, synthesizeHumanCaseProse } from './case-prose-synthesizer.mts';
import { getPageInventoryProfile } from './inventory/batch-scanner.mts';
import { isRecord, stableJson } from './files.mts';
import { loadObservedControls, loadObservedTestIds, routeKey, suggestTestIds } from './observed-testids.mts';
import { workspace } from './paths.mts';
import * as projects from './projects.mts';
import * as ir from './replay/ir.mts';
import * as secrets from './secrets.mts';
import { assertEffectiveUiCase, hasBusinessActions, hasValidAssertions } from './testing/index.mts';
import { validateRoutes } from './flow.mts';
import {
  asString,
  getRec,
  type AutomationRecord,
  type CaseAuth,
  type CaseRecord,
  type DesignBinding,
  type EnsureReadyRecord,
  type FailedCaseItem,
  type JsonRecord,
  type LocatorTarget,
  type PreflightWarning,
  type RunSummary,
  type WaitDiagnostic,
} from './case-submission-types.mts';

const ROLE_SHORTHANDS = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);
const PREFIX_LOCATORS = new Set(['testid', 'text', 'label', 'placeholder', 'xpath', 'css']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ALLOWED_PRIORITIES = new Set(['P0', 'P1', 'P2']);
const ALLOWED_RISKS = new Set(['read', 'write', 'delete', 'payment', 'refund', 'message']);
const EP_BVA_METADATA_FIELDS = [
  'ep_bva_keys', 'ep_bva_slots', 'covered_slots', 'control_id', 'slot_kind', 'slot_sample', 'ep_bva_bindings', 'covered_ep_bva',
] as const;
export const DEVIATION_TYPES = [
  'requirement_mismatch',
  'constraint_conflict',
  'unimplemented_requirement',
  'undocumented_behavior',
] as const;
export type DeviationType = (typeof DEVIATION_TYPES)[number];
const DEVIATION_TYPE_SET: ReadonlySet<string> = new Set(DEVIATION_TYPES);

export interface RequirementDeviationRecord {
  flagged: true;
  type: DeviationType;
  req_id: string;
  requirement_expected: string;
  observed_actual: string;
  evidence_ref?: string;
  source: 'runtime_observation' | 'source_reconcile';
  recorded_at: string;
}

function asDeviationType(value: unknown): DeviationType {
  const raw = textOrEmpty(value).trim();
  return DEVIATION_TYPE_SET.has(raw) ? (raw as DeviationType) : 'requirement_mismatch';
}

export function normalizeRequirementDeviation(
  payload: JsonRecord,
  current: CaseRecord | null,
  fallbackExpected = '',
  fallbackReqId = '',
): RequirementDeviationRecord | null {
  const payloadExt = getRec(payload.extensions);
  const rawExisting = isRecord(current?.extensions?.requirement_deviation)
    ? (current.extensions.requirement_deviation as JsonRecord)
    : null;
  const rawCandidate = payload.deviation
    ?? payload.requirement_deviation
    ?? payloadExt.requirement_deviation;

  if (rawCandidate === false) return null;
  if (rawCandidate === undefined || rawCandidate === null || rawCandidate === '') {
    if (!rawExisting || rawExisting.flagged !== true) return null;
    const reqId = String(rawExisting.req_id || fallbackReqId || 'UNSPECIFIED').trim() || 'UNSPECIFIED';
    return {
      flagged: true,
      type: asDeviationType(rawExisting.type),
      req_id: reqId,
      requirement_expected: textOrEmpty(rawExisting.requirement_expected ?? fallbackExpected).trim(),
      observed_actual: textOrEmpty(rawExisting.observed_actual).trim(),
      ...(typeof rawExisting.evidence_ref === 'string' && rawExisting.evidence_ref.trim()
        ? { evidence_ref: rawExisting.evidence_ref.trim() }
        : {}),
      source: rawExisting.source === 'source_reconcile' ? 'source_reconcile' : 'runtime_observation',
      recorded_at: typeof rawExisting.recorded_at === 'string' && rawExisting.recorded_at.trim()
        ? rawExisting.recorded_at.trim()
        : new Date().toISOString(),
    };
  }

  const devObj = isRecord(rawCandidate) ? (rawCandidate as JsonRecord) : null;
  if (devObj && devObj.flagged === false) return null;
  const firstNonEmpty = (...values: unknown[]): string => {
    for (const v of values) {
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (trimmed) return trimmed;
      } else if (v !== undefined && v !== null) {
        const trimmed = String(v).trim();
        if (trimmed) return trimmed;
      }
    }
    return '';
  };
  const summaryText = typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
  const reqId = firstNonEmpty(
    devObj?.req_id,
    payload.req_id,
    fallbackReqId,
    rawExisting?.req_id,
  ) || 'UNSPECIFIED';
  const reqExpected = firstNonEmpty(
    devObj?.requirement_expected,
    devObj?.req_expected,
    payload.req_expected,
    payload.requirement_expected,
    fallbackExpected,
    rawExisting?.requirement_expected,
  );
  const observedActual = firstNonEmpty(
    devObj?.observed_actual,
    payload.observed_actual,
    summaryText || null,
    rawExisting?.observed_actual,
  );
  const evidenceRef = firstNonEmpty(
    devObj?.evidence_ref,
    payload.evidence_ref,
    rawExisting?.evidence_ref,
  );
  const sourceVal = devObj?.source ?? payload.deviation_source ?? rawExisting?.source;
  const recordedAt = typeof devObj?.recorded_at === 'string' && devObj.recorded_at.trim()
    ? devObj.recorded_at.trim()
    : (typeof rawExisting?.recorded_at === 'string' && rawExisting.recorded_at.trim()
      ? rawExisting.recorded_at.trim()
      : new Date().toISOString());

  return {
    flagged: true,
    type: asDeviationType(devObj?.type ?? payload.deviation_type ?? rawExisting?.type),
    req_id: reqId,
    requirement_expected: reqExpected,
    observed_actual: observedActual,
    ...(evidenceRef ? { evidence_ref: evidenceRef } : {}),
    source: sourceVal === 'source_reconcile' ? 'source_reconcile' : 'runtime_observation',
    recorded_at: recordedAt,
  };
}
const STATUS_TEXT_PATTERN = /^(待支付|已支付|待发货|已发货|已完成|已取消|已退款|退款中|审核中|已拒绝|已通过|处理中|Pending|Paid|Shipped|Cancelled|Refunded)$/i;
const PRIORITY_ALIASES: Record<string, string> = {
  p0: 'P0', 高: 'P0', 高优: 'P0', 高风险: 'P0', high: 'P0', critical: 'P0',
  p1: 'P1', 中: 'P1', 中优: 'P1', 中风险: 'P1', medium: 'P1', normal: 'P1',
  p2: 'P2', 低: 'P2', 低优: 'P2', 低风险: 'P2', low: 'P2',
};
const ASSERTION_TYPE_ALIASES: Record<string, string> = {
  text_contains: 'contains',
  contains_text: 'contains',
  text_not_contains: 'not_contains',
  not_contains_text: 'not_contains',
  url_includes: 'url_contains',
  url_match: 'url_contains',
  is_visible: 'visible',
  is_hidden: 'hidden',
  not_visible: 'hidden',
};

function buildFallbackPageProfile(projectId: string, startUrl: string, root: string): Record<string, unknown> | null {
  try {
    const invProfile = getPageInventoryProfile(projectId, startUrl, { root });
    if (invProfile && isRecord(invProfile)) return invProfile;
  } catch { /* ignore */ }
  try {
    const obs = loadObservedControls(projectId, { root }) as {
      controls?: Record<string, Array<{ role?: string; name?: string; in_global_nav?: boolean }>>;
    };
    const key = routeKey(startUrl);
    const list = obs.controls?.[key] ?? obs.controls?.[startUrl] ?? [];
    if (!Array.isArray(list) || list.length === 0) return null;
    const controls = list.map((c) => {
      const role = String(c.role || '').toLowerCase();
      const controlKind = ['textbox', 'searchbox', 'combobox', 'listbox', 'textarea', 'spinbutton'].includes(role)
        ? 'input'
        : (['checkbox', 'radio', 'switch'].includes(role) ? 'toggle' : (role === 'link' ? 'link' : 'action'));
      return {
        role,
        label: String(c.name || ''),
        in_global_nav: Boolean(c.in_global_nav),
        control_kind: controlKind,
      };
    });
    const activeCount = controls.filter((c) => !c.in_global_nav && c.control_kind !== 'link').length;
    if (activeCount === 0) return null;
    return {
      route_pattern: key || startUrl,
      interaction_profile: activeCount >= 2 ? 'interactive' : 'simple_interactive',
      controls,
    };
  } catch {
    return null;
  }
}

export function inspectUiCases(
  projectId: string,
  builtCases: readonly CaseRecord[],
  { rawItemsByCaseId = null, root = workspace() }: { rawItemsByCaseId?: Map<string, JsonRecord> | null; root?: string } = {},
): PreflightWarning[] {
  const observed = loadObservedTestIds(projectId, { root }) as { all: string[] };
  const known = new Set(observed.all);
  const warnings: PreflightWarning[] = [];
  for (const c of builtCases) {
    if (c.kind !== 'ui' || !c.extensions?.automation) continue;
    const startUrl = typeof c.extensions.automation.start_url === 'string' ? c.extensions.automation.start_url : '';
    const fallbackProfile = startUrl ? buildFallbackPageProfile(projectId, startUrl, root) : undefined;
    const verdict = assertEffectiveUiCase(projectId, c, {
      rawItem: rawItemsByCaseId?.get(c.id) ?? null,
      ...(fallbackProfile !== undefined ? { pageProfile: fallbackProfile } : {}),
      root,
    });
    if (Array.isArray(verdict.warnings) && verdict.warnings.length > 0) {
      for (const w of verdict.warnings) {
        warnings.push({
          case_id: c.id,
          code: w.code,
          message: w.message,
        });
      }
    }
    const auto = c.extensions.automation;
    const actions = Array.isArray(auto.actions) ? auto.actions : [];
    const assertions = Array.isArray(auto.assertions) ? auto.assertions : [];
    for (const step of [...actions, ...assertions]) {
      const locs = Array.isArray(step?.locators) ? step.locators : [];
      const firstLoc = isRecord(locs[0]) ? locs[0] : null;
      if (known.size > 0 && locs.length === 1 && firstLoc?.by === 'testid') {
        const val = String(firstLoc.value || '').trim();
        if (val && !known.has(val)) {
          throw new Error(
            `用例 ${c.id} 引用了该项目未观测到的 testid=${val}（禁止臆造 testid）；`
            + `相近真实 testid：${suggestTestIds(val, observed.all, 8).join(', ')}。请改用真实定位器或先 browser snapshot 核实。`,
          );
        }
      }
      if (step?.assertion === 'contains') {
        const expected = textOrEmpty(step.expected).trim();
        const targetsBody = locs.some(
          (loc) => isRecord(loc) && loc.by === 'css' && /^(body|html)$/i.test(String(loc.value || '').trim()),
        );
        if (targetsBody && STATUS_TEXT_PATTERN.test(expected)) {
          warnings.push({
            case_id: c.id,
            code: 'broad_body_status_assertion',
            message: `断言 contains body "${expected}" 可能误命中时间轴/历史记录，建议改用具体状态容器（如 h1 或状态标签）`,
          });
        }
      }
    }
  }
  return warnings;
}

export function buildWaitDiagnostics(runsOut: readonly RunSummary[]): WaitDiagnostic[] {
  if (!Array.isArray(runsOut) || !runsOut.length) return [];
  const diagnostics: WaitDiagnostic[] = [];
  for (const run of runsOut) {
    const failedCases: FailedCaseItem[] = Array.isArray(run?.failed_cases) ? run.failed_cases : [];
    if (!failedCases.length && run?.status === 'Blocked') {
      diagnostics.push({
        run_id: run.id ?? null,
        category: 'run_blocked',
        non_product_issue: true,
        reason: String(run.reason || '冷启回放运行被阻塞，未产出用例结果'),
        hint: '冷启回放进程在执行用例前已阻塞，请查看 reason 排查运行环境或定位器后重试，无需重新手点浏览器。',
      });
    }
    for (const item of failedCases) {
      const category = String(item?.category || '').trim();
      if (category === 'locator_not_found' || category === 'entry_not_found') {
        diagnostics.push({
          case_id: item.case_id,
          category,
          non_product_issue: true,
          reason: asString(item.reason),
          hint: '属于脚本定位器问题（非产品 Bug），请先 browser snapshot / describe 获取真实选择器后使用 --update 修正。',
        });
      } else if (category === 'assertion_failed' && !item?.prerequisite) {
        diagnostics.push({
          case_id: item.case_id,
          category,
          non_product_issue: false,
          reason: asString(item.reason),
          actual: item.actual ?? '',
          hint: '断言未通过，请对照 actual 与 expected 区分真实业务缺陷或期望文案过严。',
        });
      } else {
        diagnostics.push({
          case_id: item.case_id,
          category: category || 'execution_error',
          non_product_issue: true,
          reason: asString(item.reason),
          hint: '属于运行环境、前置依赖或脚本执行异常（非目标产品断言失败），请排查原因后重试。',
        });
      }
    }
  }
  return diagnostics;
}

function normalizePriority(value: unknown): string {
  const cleaned = value === null || value === undefined ? '' : String(value).trim();
  return cleaned ? (PRIORITY_ALIASES[cleaned.toLowerCase()] ?? cleaned) : 'P1';
}

export function parseTarget(token: unknown): LocatorTarget {
  if (typeof token !== 'string' || !token.trim()) throw new Error('target 定位必须是非空字符串');
  const text = token.trim();
  const eq = text.indexOf('=');
  if (eq !== -1) {
    const kind = text.slice(0, eq);
    const value = text.slice(eq + 1);
    if (PREFIX_LOCATORS.has(kind) && value) return { by: kind, value };
    if (ROLE_SHORTHANDS.has(kind) && value) return { by: 'role', role: kind, name: value };
    if (kind === 'role' && value) {
      const trimmed = value.trim();
      const bracket = /^([A-Za-z][A-Za-z0-9_-]*)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*?))(?:\s+[is])?\s*\](?:\[.*\])?$/i.exec(trimmed);
      if (bracket) {
        const role = (bracket[1] ?? '').trim();
        const name = (bracket[2] ?? bracket[3] ?? bracket[4] ?? '').trim();
        if (!role) throw new Error(`role 定位缺少角色名：${token}`);
        return { by: 'role', role, ...(name ? { name } : {}) };
      }
      const colon = value.indexOf(':');
      const role = (colon === -1 ? value : value.slice(0, colon)).trim();
      const name = colon === -1 ? '' : value.slice(colon + 1);
      if (!role) throw new Error(`role 定位缺少角色名：${token}`);
      return name ? { by: 'role', role, name } : { by: 'role', role };
    }
  }
  if (text.startsWith('//') || text.startsWith('.//')) return { by: 'xpath', value: text };
  return { by: 'css', value: text };
}

function normalizeUrlSteps(steps: JsonRecord[], baseUrl: string, rebase: unknown): JsonRecord[] {
  return steps.map((step) => {
    const next = { ...step };
    if ((next.action === 'goto' || next.action === 'tab_new') && typeof next.url === 'string') {
      next.url = ir.normalize_case_url(next.url, baseUrl, rebase);
    }
    if ((next.assertion === 'url' || next.assertion === 'url_contains') && typeof next.expected === 'string') {
      next.expected = ir.normalize_url_assertion(next.expected, baseUrl, rebase);
    }
    return next;
  });
}

function normalizeTargetValue(raw: unknown): JsonRecord[] {
  if (typeof raw === 'string') return [parseTarget(raw)];
  if (isRecord(raw)) return [structuredClone(raw) as JsonRecord];
  if (Array.isArray(raw) && raw.length) {
    return raw.map((entry): JsonRecord => {
      if (typeof entry === 'string') return parseTarget(entry);
      if (isRecord(entry)) return structuredClone(entry) as JsonRecord;
      throw new Error('target 数组元素必须是字符串或定位对象');
    });
  }
  throw new Error('target 定位格式无效');
}

export function normalizeStep(raw: unknown, { isAssertion = false }: { isAssertion?: boolean } = {}): JsonRecord {
  if (!isRecord(raw)) throw new Error('步骤和断言必须是 JSON 对象');
  const step = structuredClone(raw) as JsonRecord;
  Reflect.deleteProperty(step, 'recording_result');
  const treatAsAssertion = isAssertion || Object.hasOwn(step, 'assertion');
  if (treatAsAssertion) {
    if (!Object.hasOwn(step, 'assertion')) {
      for (const aliasKey of ['type', 'kind', 'op', 'assert']) {
        const aliasVal = step[aliasKey];
        if (typeof aliasVal === 'string' && aliasVal.trim()) {
          const rawKind = aliasVal.trim().toLowerCase();
          const mapped = ASSERTION_TYPE_ALIASES[rawKind] ?? rawKind;
          if (Object.hasOwn(ir.ASSERTIONS, mapped)) {
            step.assertion = mapped;
            Reflect.deleteProperty(step, aliasKey);
            break;
          }
        }
      }
    } else if (typeof step.assertion === 'string') {
      const rawKind = step.assertion.trim().toLowerCase();
      if (Object.hasOwn(ASSERTION_TYPE_ALIASES, rawKind)) {
        step.assertion = ASSERTION_TYPE_ALIASES[rawKind];
      }
    }
    if (!Object.hasOwn(step, 'expected') && Object.hasOwn(step, 'value') && typeof step.assertion === 'string') {
      step.expected = step.value;
      Reflect.deleteProperty(step, 'value');
    }
  } else if (!Object.hasOwn(step, 'action')) {
    for (const aliasKey of ['type', 'op', 'kind']) {
      const aliasVal = step[aliasKey];
      if (typeof aliasVal === 'string' && aliasVal.trim()) {
        const rawAct = aliasVal.trim();
        if (Object.hasOwn(ir.ACTIONS, rawAct) || rawAct === 'open' || rawAct === 'navigate') {
          step.action = rawAct;
          Reflect.deleteProperty(step, aliasKey);
          break;
        }
      }
    }
  }
  if (!Object.hasOwn(step, 'target') && !Object.hasOwn(step, 'locators') && typeof step.selector === 'string' && step.selector.trim()) {
    step.target = step.selector.trim();
    Reflect.deleteProperty(step, 'selector');
  }
  if ((step.action === 'fill' || step.action === 'type') && !Object.hasOwn(step, 'value') && typeof step.text === 'string') {
    step.value = step.text;
    Reflect.deleteProperty(step, 'text');
  }
  if (Object.hasOwn(step, 'target')) {
    const normalized = normalizeTargetValue(step.target);
    Reflect.deleteProperty(step, 'target');
    const existing = step.locators;
    if (Array.isArray(existing) && existing.length) {
      const merged = [...normalized];
      for (const item of existing) {
        if (!merged.some((m) => stableJson(m) === stableJson(item))) merged.push(getRec(item));
      }
      step.locators = merged;
    } else {
      step.locators = normalized;
    }
  }
  if (typeof step.value === 'string') {
    const cleanVal = step.value.trim();
    if (cleanVal.startsWith('secret:') && secrets.NAME.test(cleanVal.slice(7))) {
      step.value = `\${ENV:${cleanVal.slice(7)}}`;
    }
  }
  if (step.action === 'open' || step.action === 'navigate') step.action = 'goto';
  if (step.action === 'captcha' && typeof step.image === 'string') step.image = [parseTarget(step.image)];
  if (isRecord(step.transition_from)) {
    const rawTf = step.transition_from as JsonRecord;
    const tf = normalizeStep(rawTf, { isAssertion: true });
    if (!Object.hasOwn(rawTf, 'oracle')) Reflect.deleteProperty(tf, 'oracle');
    step.transition_from = tf;
  }
  if (isAssertion || Object.hasOwn(step, 'assertion')) {
    if (typeof step.expected === 'string') {
      const cleanExp = step.expected.trim();
      if (cleanExp.startsWith('secret:') && secrets.NAME.test(cleanExp.slice(7))) {
        step.expected = `\${ENV:${cleanExp.slice(7)}}`;
      }
    }
    const kind = step.assertion;
    if ((kind === 'count' || kind === 'min_count') && typeof step.expected === 'string' && /^\d+$/.test(step.expected)) {
      step.expected = Number.parseInt(step.expected, 10);
    }
    if (kind === 'checked' && typeof step.expected === 'string') {
      step.expected = !['false', '0', 'no'].includes(step.expected.toLowerCase());
    }
    if (!isRecord(step.oracle) || !(step.oracle as JsonRecord).source) step.oracle = { source: 'explicit' };
  }
  return step;
}

export function normalizeUiAutomation(
  payload: JsonRecord,
  info: JsonRecord,
  config: JsonRecord,
  current: CaseRecord | null,
): AutomationRecord {
  const rawAuto = payload.automation;
  if (rawAuto !== undefined && rawAuto !== null && !isRecord(rawAuto)) throw new Error('automation 必须是 JSON 对象');
  const autoIn = (rawAuto ?? {}) as JsonRecord;
  const existingAuto: AutomationRecord = current ? (current.extensions?.automation ?? {}) : {};
  let startUrl: unknown = payload.start_url || autoIn.start_url || existingAuto.start_url || info.start_url;
  if (typeof startUrl !== 'string' || !startUrl.trim()) throw new Error('UI 用例缺少 start_url');
  const baseUrl = asString(config.base_url);
  const rebase = ir.rebase_origins(config);
  const envOrigins = Array.isArray(config.environments)
    ? config.environments.map((e) => (isRecord(e) && typeof e.base_url === 'string' ? e.base_url : '')).filter(Boolean)
    : [];
  const allRebase = [...new Set([...(rebase ?? []), ...envOrigins])];
  startUrl = ir.normalize_case_url(startUrl.trim(), baseUrl, allRebase);

  const rawActions = Object.hasOwn(payload, 'actions')
    ? payload.actions
    : (Object.hasOwn(autoIn, 'actions') ? autoIn.actions : (current ? (existingAuto.actions ?? []) : []));
  const rawAssertions = Object.hasOwn(payload, 'assertions')
    ? payload.assertions
    : (Object.hasOwn(autoIn, 'assertions') ? autoIn.assertions : (current ? (existingAuto.assertions ?? []) : []));
  if (!Array.isArray(rawActions) || !Array.isArray(rawAssertions)) throw new Error('actions 与 assertions 必须是数组');
  const actions = normalizeUrlSteps(
    rawActions.map((item) => normalizeStep(item, { isAssertion: isRecord(item) && Object.hasOwn(item, 'assertion') })),
    baseUrl,
    allRebase,
  );
  const assertions = normalizeUrlSteps(
    rawAssertions.map((item) => normalizeStep(item, { isAssertion: true })),
    baseUrl,
    allRebase,
  );
  const automation: AutomationRecord = { start_url: startUrl as string, actions, assertions };
  if (automation.actions?.length === 0 || !hasBusinessActions({ kind: 'ui', extensions: { automation } })) {
    throw new Error(
      'UI 用例缺少可执行 actions：只写 steps 文案无法回放。'
      + '请写入已在 snapshot 中核实的 click/fill/press 等动作，或使用 from_browser_draft:true',
    );
  }
  if (uiBusinessAssertions(automation).size === 0 || !hasValidAssertions({ kind: 'ui', extensions: { automation } })) {
    throw new Error('UI 用例缺少业务断言 assertions：点击成功不等于业务通过，请至少写一条对应原预期的断言');
  }
  const setupCases = Object.hasOwn(autoIn, 'setup_cases') ? autoIn.setup_cases : existingAuto.setup_cases;
  if (Array.isArray(setupCases) && setupCases.length) automation.setup_cases = structuredClone(setupCases);
  const rawEnsureReady = Object.hasOwn(payload, 'ensure_ready')
    ? payload.ensure_ready
    : (Object.hasOwn(autoIn, 'ensure_ready') ? autoIn.ensure_ready : existingAuto.ensure_ready);
  if (rawEnsureReady !== undefined && rawEnsureReady !== null) {
    if (!isRecord(rawEnsureReady)) throw new Error('ensure_ready 必须是 JSON 对象');
    const normEr: EnsureReadyRecord = { ...structuredClone(rawEnsureReady) };
    if (Array.isArray(normEr.publish_actions)) {
      normEr.publish_actions = normEr.publish_actions.map((s) => normalizeStep(s, { isAssertion: false }));
    }
    if (Array.isArray(normEr.restock_actions)) {
      normEr.restock_actions = normEr.restock_actions.map((s) => normalizeStep(s, { isAssertion: false }));
    }
    automation.ensure_ready = normEr;
  }
  ir.validate(automation);
  return automation;
}

function pickCloned(
  payload: JsonRecord,
  key: string,
  current: CaseRecord | null,
  fallback: unknown = null,
  altKey: string | null = null,
): unknown {
  if (Object.hasOwn(payload, key)) return structuredClone(payload[key]);
  if (altKey && Object.hasOwn(payload, altKey)) return structuredClone(payload[altKey]);
  if (current && Object.hasOwn(current, key)) return structuredClone(current[key]);
  return fallback;
}

export interface NormalizedApiFields {
  method: string;
  path: string;
  assertions: JsonRecord;
  params: unknown;
  extract: unknown;
  headers: unknown;
  json?: unknown;
  form: unknown;
}

export function normalizeApiFields(payload: JsonRecord, current: CaseRecord | null): NormalizedApiFields {
  const method = String(payload.method || (current ? current.method : 'GET')).trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) throw new Error(`不支持的 HTTP 方法：${method}`);
  const pathRaw = payload.path ?? payload.url ?? (current ? current.path : null);
  if (typeof pathRaw !== 'string' || !pathRaw.trim()) throw new Error('API 用例缺少 path 或 url');
  let pathText = pathRaw.trim();
  let params = pickCloned(payload, 'params', current);
  if (pathText.startsWith('http://') || pathText.startsWith('https://') || pathText.includes('?')) {
    const parsed = pathText.startsWith('http://') || pathText.startsWith('https://')
      ? new URL(pathText)
      : new URL(`http://placeholder.test${pathText.startsWith('/') ? '' : '/'}${pathText}`);
    // Keep template tokens intact until replay; URL.pathname would escape their braces.
    pathText = pathText.replace(/^https?:\/\/[^/?#]*/, '').split(/[?#]/, 1)[0] || '/';
    if (parsed.search && (!Object.hasOwn(payload, 'params') || params === null)) {
      const entries = new Map<string, string | string[]>();
      for (const [key, value] of parsed.searchParams) {
        if (!entries.has(key)) entries.set(key, value);
        else {
          const previous = entries.get(key);
          if (Array.isArray(previous)) previous.push(value);
          else if (previous !== undefined) entries.set(key, [previous, value]);
        }
      }
      params = Object.fromEntries(entries);
    }
  }
  if (!pathText.startsWith('/')) pathText = `/${pathText}`;
  let assertions = pickCloned(payload, 'assertions', current, null, 'expect');
  if (Array.isArray(assertions) && assertions.length > 0 && assertions.every(isRecord)) {
    assertions = Object.assign({}, ...assertions) as JsonRecord;
  }
  const assertionsObj = isRecord(assertions) ? (assertions as JsonRecord) : null;
  if (!assertionsObj || !Number.isInteger(assertionsObj.status)) {
    throw new Error('API 用例缺少有效的 assertions（至少包含整数 status）');
  }
  const extract = Object.hasOwn(payload, 'extract')
    ? structuredClone(payload.extract)
    : (current ? structuredClone(current.extensions?.extract ?? null) : null);
  return {
    method,
    path: pathText,
    assertions: assertionsObj,
    params,
    extract,
    headers: pickCloned(payload, 'headers', current),
    ...(Object.hasOwn(payload, 'json') || Object.hasOwn(payload, 'body') || Object.hasOwn(current ?? {}, 'json')
      ? { json: pickCloned(payload, 'json', current, null, 'body') } : {}),
    form: pickCloned(payload, 'form', current),
  };
}

function copyCalcAssertionSigFields(source: JsonRecord, target: JsonRecord): void {
  for (const field of ['summary_target', 'expression', 'variables_targets', 'variables', 'value_kind', 'tolerance', 'pagination']) {
    if (Object.hasOwn(source, field) && source[field] !== undefined) {
      target[field] = source[field];
    }
  }
}

function uiAssertionSignature(step: JsonRecord): string {
  const kind = step.assertion;
  const sig: JsonRecord = { assertion: kind };
  if (Object.hasOwn(step, 'expected')) sig.expected = step.expected;
  else if (kind === 'checked') sig.expected = true;
  if (kind === 'attribute') sig.attribute = step.attribute;
  copyCalcAssertionSigFields(step, sig);
  if ((step.mode ?? 'eventually') !== 'eventually') sig.mode = step.mode;
  if (isRecord(step.transition_from)) {
    const src = step.transition_from as JsonRecord;
    const srcSig: JsonRecord = { assertion: src.assertion };
    if (Object.hasOwn(src, 'expected')) srcSig.expected = src.expected;
    if (src.assertion === 'attribute') srcSig.attribute = src.attribute;
    copyCalcAssertionSigFields(src, srcSig);
    sig.transition_from = srcSig;
  }
  return stableJson(sig);
}

function uiBusinessAssertions(automation: AutomationRecord): Map<string, number> {
  const counts = new Map<string, number>();
  const actions = Array.isArray(automation.actions)
    ? automation.actions.filter((s) => isRecord(s) && Object.hasOwn(s, 'assertion'))
    : [];
  const assertions = Array.isArray(automation.assertions) ? automation.assertions : [];
  for (const step of [...actions, ...assertions]) {
    const sig = uiAssertionSignature(step);
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  return counts;
}

export function checkOracleSafety(
  current: CaseRecord,
  candidate: CaseRecord,
  { updateExpected }: { updateExpected: boolean },
): void {
  if (updateExpected) return;
  const postconditions = new Set(candidate.extensions?.postconditions ?? []);
  if ((current.extensions?.postconditions ?? []).some((id) => !postconditions.has(id))) {
    throw new Error('后置业务核对被删减，不能静默更新。仅在需求明确变更时传入 --update-expected');
  }
  if (current.kind === 'ui') {
    const oldSigs = uiBusinessAssertions(current.extensions?.automation ?? {});
    const newSigs = uiBusinessAssertions(candidate.extensions?.automation ?? {});
    for (const [sig, count] of oldSigs.entries()) {
      if ((newSigs.get(sig) ?? 0) < count) {
        throw new Error(
          '安全保护：检测到业务断言预期发生变化或被删减，已拒绝静默更新。'
          + '如果系统实际行为异常，请保留 Fail 并记为 Bug，绝不通过修改预期把真 Bug 改绿；'
          + '仅当需求或业务规则明确变更时，才显式传入 --update-expected',
        );
      }
    }
    return;
  }
  const oldApi = Object.fromEntries(Object.entries(getRec(current.assertions)).filter(([k]) => k !== 'max_ms'));
  const newApi = Object.fromEntries(Object.entries(getRec(candidate.assertions)).filter(([k]) => k !== 'max_ms'));
  if (stableJson(oldApi) !== stableJson(newApi)) {
    throw new Error(
      '安全保护：检测到接口断言预期发生变化，已拒绝静默更新。'
      + '如果接口实际返回异常，请保留 Fail 并记为 Bug，绝不通过修改预期把真 Bug 改绿；'
      + '仅当需求或接口契约明确变更时，才显式传入 --update-expected',
    );
  }
}

export function resolveDependsOn(
  projectId: string,
  kind: 'ui' | 'api',
  caseId: string,
  payload: JsonRecord,
  auth: CaseAuth,
  current: CaseRecord | null,
  { extraActiveIds = null, root = workspace() }: { extraActiveIds?: Set<string> | null; root?: string } = {},
): string[] {
  const activeCases = projects.cases(projectId, { root }) as CaseRecord[];
  const activeIds = new Set(activeCases.map((item) => item.id));
  if (extraActiveIds) {
    for (const id of extraActiveIds) {
      activeIds.add(id);
    }
  }
  const explicitDeps = Object.hasOwn(payload, 'depends_on') && payload.depends_on !== null;
  let deps: string[];
  if (explicitDeps) {
    const rawDeps = payload.depends_on;
    if (!Array.isArray(rawDeps) || rawDeps.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('depends_on 必须是非空用例编号数组');
    }
    deps = [...new Set(rawDeps.map((item) => String(item).trim()))];
    if (deps.includes(caseId)) throw new Error(`用例不能依赖自身：${caseId}`);
    const missing = deps.filter((item) => !activeIds.has(item));
    if (missing.length) throw new Error(`前置依赖用例不存在：${missing.join('、')}`);
  } else {
    deps = current ? (projects.dependsOn(current) as string[]).filter((item) => item !== caseId) : [];
  }
  const uiLogin = auth.ui_case;
  const hasActiveUiLogin = Boolean(uiLogin && activeIds.has(uiLogin));
  const stagedLogin = !hasActiveUiLogin
    ? (candidatePublication.findStagedLogin(projectId, 'ui', root) as { case_id?: string } | null)?.case_id
    : null;
  const effectiveLogin = hasActiveUiLogin ? uiLogin : stagedLogin;
  if (kind === 'ui' && effectiveLogin && (activeIds.has(effectiveLogin) || effectiveLogin === stagedLogin)) {
    const isLoginTarget = Boolean(payload.as_login) || caseId === effectiveLogin;
    if (payload.no_login) {
      if (!explicitDeps && deps.includes(effectiveLogin)) deps = deps.filter((item) => item !== effectiveLogin);
    } else if (!isLoginTarget && !deps.includes(effectiveLogin)) {
      deps = [effectiveLogin, ...deps];
    }
  }
  return deps;
}

function normalizeStepsProse(value: unknown): string[] {
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('steps 不能为空');
    return lines;
  }
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return value.map((item) => String(item).trim());
  }
  throw new Error('steps 必须是非空字符串或字符串数组');
}

function normalizeExpectedProse(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return value.map((item) => String(item).trim()).join('\n');
  }
  throw new Error('expected 必须是非空字符串或字符串数组');
}

function isEmptyProseValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return !value.trim();
  if (Array.isArray(value)) return value.every((item) => typeof item === 'string' && !item.trim());
  return false;
}

function hasDefaultStepsPlaceholder(steps: unknown): boolean {
  if (!Array.isArray(steps) || !steps.length) return true;
  return steps.every((s) => typeof s !== 'string' || !s.trim() || s.trim() === caseDocument.MISSING_STEPS);
}

function hasDefaultExpectedPlaceholder(expected: unknown): boolean {
  if (typeof expected !== 'string' || !expected.trim()) return true;
  const cleaned = expected.replace(caseDocument.NUMBERED, '').trim();
  return cleaned === caseDocument.MISSING_EXPECTED;
}

function extractInventoryLabels(controls: unknown): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!Array.isArray(controls)) return labels;
  for (const ctrl of controls) {
    if (!isRecord(ctrl)) continue;
    const label = String(ctrl.label || '').trim();
    if (!label) continue;
    if (ctrl.selector) labels[String(ctrl.selector).trim()] = label;
    if (ctrl.name) labels[String(ctrl.name).trim()] = label;
  }
  return labels;
}

function collectProseContext(
  projectId: string,
  payload: JsonRecord,
  automation: AutomationRecord,
  root: string,
): { pageTitle: string; controlLabels: Record<string, string> } {
  let profile: JsonRecord | null = null;
  if (projectId && automation?.start_url) {
    try {
      const fn = getPageInventoryProfile as unknown as (pid: string, url: string, opts: { root: string }) => unknown;
      profile = fn(projectId, automation.start_url, { root }) as JsonRecord | null;
    } catch { /* Best-effort lookup. */ }
  }
  const controlLabels = extractInventoryLabels(profile?.controls);
  const rawLabels = payload.control_labels ?? payload.controlLabels;
  if (isRecord(rawLabels)) {
    for (const [key, val] of Object.entries(rawLabels as JsonRecord)) {
      if (typeof val === 'string' && val.trim()) controlLabels[key] = val.trim();
    }
  }
  const pageTitle = textOrEmpty(payload.page_title ?? payload.pageTitle ?? profile?.title).trim();
  return { pageTitle, controlLabels };
}

export function maybeSynthesizeUiCaseProse(projectId: string, payload: JsonRecord, c: CaseRecord, root: string): void {
  const automation = c?.extensions?.automation;
  if (c?.kind !== 'ui' || !automation || !isRecord(automation)) return;
  const stepsMissing = hasDefaultStepsPlaceholder(c.steps);
  const expectedMissing = hasDefaultExpectedPlaceholder(c.expected);
  const proseCandidate = {
    steps: stepsMissing ? [] : c.steps,
    expected: expectedMissing ? '' : c.expected,
  };
  if (!needsProseSynthesis(proseCandidate)) return;
  const { pageTitle, controlLabels } = collectProseContext(projectId, payload, automation, root);
  const synthesized = synthesizeHumanCaseProse({
    automation,
    startUrl: asString(automation.start_url),
    title: c.title,
    pageTitle,
    controlLabels,
  }) as { synthesized?: boolean; steps?: unknown; expected?: unknown } | null;
  if (!synthesized?.synthesized) return;
  if (stepsMissing && !isEmptyProseValue(synthesized.steps)) {
    c.steps = normalizeStepsProse(synthesized.steps);
  }
  if (expectedMissing && !isEmptyProseValue(synthesized.expected)) {
    c.expected = normalizeExpectedProse(synthesized.expected);
  }
}

function applyProseFields(c: CaseRecord, payload: JsonRecord, current: CaseRecord | null): void {
  const allowEmpty = c.kind === 'ui';
  const hasSteps = Object.hasOwn(payload, 'steps') && (allowEmpty ? !isEmptyProseValue(payload.steps) : payload.steps !== null);
  if (hasSteps) c.steps = normalizeStepsProse(payload.steps);
  else if (current && (!Object.hasOwn(payload, 'steps') || payload.steps === null)) c.steps = structuredClone(current.steps ?? c.steps);

  const hasExpected = Object.hasOwn(payload, 'expected') && (allowEmpty ? !isEmptyProseValue(payload.expected) : payload.expected !== null);
  if (hasExpected) c.expected = normalizeExpectedProse(payload.expected);
  else if (current && (!Object.hasOwn(payload, 'expected') || payload.expected === null)) c.expected = current.expected ?? c.expected;
}

export function applyMetadata(c: CaseRecord, payload: JsonRecord, current: CaseRecord | null): void {
  const payloadExt = getRec(payload.extensions);
  const flow = payloadExt.flow ?? current?.extensions?.flow;
  if (flow) c.extensions.flow = validateRoutes(flow);
  if (c.kind === 'ui') {
    const outputs = payload.extract ?? current?.extensions?.extract;
    if (outputs != null) {
      if (!isRecord(outputs)) throw new Error('页面提取规则必须为对象');
      for (const [key, value] of Object.entries(outputs)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || ['__proto__', 'constructor', 'prototype', 'RAND', 'password', 'username'].includes(key)
          || typeof value !== 'string' || !value.trim()) {
          throw new Error('页面提取需要变量名和唯一 CSS 选择器');
        }
      }
      c.extensions.extract = structuredClone(outputs) as JsonRecord;
    }
  }
  if (Object.hasOwn(payloadExt, 'postconditions')) {
    const checks = payloadExt.postconditions;
    if (!Array.isArray(checks) || !checks.length || checks.some((id) => typeof id !== 'string' || !id.trim())
      || new Set(checks).size !== checks.length) {
      throw new Error('extensions.postconditions 必须是非空且不重复的后置用例编号数组');
    }
    c.extensions.postconditions = [...(checks as string[])];
  } else if (current?.extensions?.postconditions) {
    c.extensions.postconditions = [...current.extensions.postconditions];
  }
  let preservedReqs: string[] = [];
  if (current) {
    c.extensions.internal_id = current.extensions?.internal_id || c.extensions.internal_id;
    c.revision = Number(current.revision) + 1;
    preservedReqs = [...(current.requirement_ids ?? [])];
  }
  if (Object.hasOwn(payload, 'requirement_ids') && payload.requirement_ids !== null) {
    const rawReqs = payload.requirement_ids;
    if (!Array.isArray(rawReqs) || !rawReqs.length || rawReqs.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('requirement_ids 必须是非空字符串数组');
    }
    c.requirement_ids = [...new Set([...preservedReqs, ...rawReqs.map((i) => String(i).trim())])];
  } else if (preservedReqs.length) {
    c.requirement_ids = preservedReqs;
  }

  if (Object.hasOwn(payload, 'priority') && payload.priority !== null) {
    const normalizedPriority = normalizePriority(String(payload.priority));
    if (!ALLOWED_PRIORITIES.has(normalizedPriority)) throw new Error('priority 必须是 P0、P1 或 P2');
    c.priority = normalizedPriority;
  } else if (current?.priority && ALLOWED_PRIORITIES.has(current.priority)) {
    c.priority = current.priority;
  }

  if (Object.hasOwn(payload, 'preconditions') && payload.preconditions !== null) {
    if (typeof payload.preconditions !== 'string') throw new Error('preconditions 必须是字符串');
    c.preconditions = payload.preconditions.trim();
  } else if (current) {
    c.preconditions = current.preconditions ?? c.preconditions;
  }

  applyProseFields(c, payload, current);

  if (Object.hasOwn(payload, 'test_data') && payload.test_data !== null) {
    if (typeof payload.test_data !== 'string' && !isRecord(payload.test_data)) throw new Error('test_data 必须是字符串或对象');
    c.test_data = structuredClone(payload.test_data);
  } else if (current) {
    c.test_data = structuredClone(current.test_data ?? c.test_data);
  }

  if (Object.hasOwn(payload, 'tags') && payload.tags !== null) {
    if (!Array.isArray(payload.tags) || payload.tags.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('tags 必须是非空字符串数组');
    }
    c.tags = payload.tags.map((item) => String(item).trim());
  } else if (current) {
    c.tags = structuredClone(current.tags ?? c.tags);
  }

  if (Object.hasOwn(payload, 'risk') && payload.risk !== null) {
    const riskVal = payload.risk;
    if (typeof riskVal !== 'string' || !ALLOWED_RISKS.has(riskVal)) {
      throw new Error('risk 必须是 read / write / delete / payment / refund / message 之一');
    }
    c.risk = riskVal;
  } else if (current?.risk && ALLOWED_RISKS.has(current.risk)) {
    c.risk = current.risk;
  }
  const cleanStrIds = (raw: unknown): string[] => (
    Array.isArray(raw) ? [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))] : []
  );
  const rawCovers = payload.covers ?? payloadExt.covers;
  if (Array.isArray(rawCovers)) {
    const cleanedCovers = cleanStrIds(rawCovers);
    if (cleanedCovers.length) c.extensions.covers = cleanedCovers;
  } else if (Array.isArray(current?.extensions?.covers) && current.extensions.covers.length) {
    c.extensions.covers = [...current.extensions.covers];
  }
  for (const linkField of ['boundary_ids', 'equivalence_ids'] as const) {
    const rawList = payload[linkField] ?? payloadExt[linkField];
    if (Array.isArray(rawList)) {
      const cleaned = cleanStrIds(rawList);
      if (cleaned.length) c.extensions[linkField] = cleaned;
    } else if (Array.isArray(current?.extensions?.[linkField]) && (current.extensions[linkField]?.length ?? 0) > 0) {
      c.extensions[linkField] = [...(current.extensions[linkField] ?? [])];
    }
  }
  const rawReqIds = payload.requirement_ids ?? payloadExt.requirement_ids;
  if (Array.isArray(rawReqIds)) {
    const cleanedReqs = cleanStrIds(rawReqIds);
    if (cleanedReqs.length) {
      const mergedReqs = [...new Set([...preservedReqs, ...cleanedReqs])];
      c.requirement_ids = mergedReqs;
      c.extensions.requirement_ids = mergedReqs;
    }
  } else if (Array.isArray(current?.extensions?.requirement_ids) && current.extensions.requirement_ids.length) {
    c.extensions.requirement_ids = [...current.extensions.requirement_ids];
  }
  for (const field of EP_BVA_METADATA_FIELDS) {
    const value = payload[field] ?? payloadExt[field] ?? current?.extensions?.[field];
    if (value !== undefined && value !== null) c.extensions[field] = structuredClone(value);
  }
  const explicitAnchor = textOrEmpty(payload.anchor_node_id ?? payloadExt.anchor_node_id ?? current?.extensions?.anchor_node_id).trim();
  if (explicitAnchor) c.extensions.anchor_node_id = explicitAnchor;
  const explicitCaseKey = textOrEmpty(payload.case_key ?? payloadExt.case_key ?? current?.extensions?.case_key).trim();
  if (explicitCaseKey) c.extensions.case_key = explicitCaseKey;
  if (payload.update_reason) c.extensions.update_reason = String(payload.update_reason).trim();
  const prevBinding: JsonRecord = current && isRecord(current.extensions?.design_binding)
    ? (current.extensions.design_binding as JsonRecord)
    : {};
  const rawBinding: JsonRecord = isRecord(payload.design_binding) ? (payload.design_binding as JsonRecord) : {};
  const traceBinding: DesignBinding = {
    ...(prevBinding.design_id ? { design_id: asString(prevBinding.design_id) } : {}),
    ...(prevBinding.design_version !== undefined ? { design_version: prevBinding.design_version } : {}),
    ...(prevBinding.design_hash ? { design_hash: asString(prevBinding.design_hash) } : {}),
    ...(prevBinding.feature_id ? { feature_id: asString(prevBinding.feature_id) } : {}),
    ...(prevBinding.scenario_id ? { scenario_id: asString(prevBinding.scenario_id) } : {}),
  };
  const designId = textOrEmpty(payload.design_id ?? rawBinding.design_id).trim();
  const featureId = textOrEmpty(payload.feature_id ?? rawBinding.feature_id).trim();
  const scenarioId = textOrEmpty(payload.scenario_id ?? rawBinding.scenario_id).trim();
  const designHash = textOrEmpty(payload.design_hash ?? rawBinding.design_hash).trim();
  const designVersion = payload.design_version ?? rawBinding.design_version;
  if (designId) traceBinding.design_id = designId;
  if (featureId) traceBinding.feature_id = featureId;
  if (scenarioId) traceBinding.scenario_id = scenarioId;
  if (designHash) traceBinding.design_hash = designHash;
  if (designVersion !== undefined && designVersion !== null && designVersion !== '') traceBinding.design_version = designVersion;
  if (Object.keys(traceBinding).length) c.extensions.design_binding = traceBinding;

  const fallbackExpected = Array.isArray(c.expected)
    ? c.expected.map(String).join('；')
    : String(c.expected ?? '');
  const fallbackReqId = Array.isArray(c.requirement_ids) && c.requirement_ids[0]
    ? String(c.requirement_ids[0])
    : '';
  const deviation = normalizeRequirementDeviation(payload, current, fallbackExpected, fallbackReqId);
  if (deviation) {
    c.extensions.requirement_deviation = deviation;
    if (deviation.req_id && deviation.req_id !== 'UNSPECIFIED') {
      c.requirement_ids = [...new Set([...(c.requirement_ids ?? []), deviation.req_id])];
    }
  }
}
