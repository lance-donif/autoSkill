import { validateRoutes } from './flow.mjs';
// Declarative case submission and safe self-update engine backed by cold replay.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as builder from './builder.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import * as caseDocument from './case-document.mjs';
import { needsProseSynthesis, synthesizeHumanCaseProse } from './case-prose-synthesizer.mjs';
import { getPageInventoryProfile } from './inventory/batch-scanner.mjs';
import { crudProfile } from './control-playbooks.mjs';
import { resolve as resolveDataRef } from './data-refs.mjs';
import * as database from './database.mjs';
import { isFile, isRecord, stableJson } from './files.mjs';
import { withProjectLock } from './locking.mjs';
import { loadObservedTestIds, suggestTestIds } from './observed-testids.mjs';
import { localPath, withWorkspace, workspace } from './paths.mjs';
import { readRequirementRecords } from './project-files.mjs';
import * as projects from './projects.mjs';
import * as secrets from './secrets.mjs';
import { buildPlanCaseDocument } from './recorder/session.mjs';
import * as ir from './replay/ir.mjs';
import { elapsedMs, info as logInfo } from './runtime-log.mjs';
import * as taskContext from './task-context.mjs';
import * as testScope from './test-scope.mjs';
import {
  assertEffectiveUiCase,
  assertNoExploratoryPackaging,
  buildFormalDesignBinding,
  getDesignPlan,
  getLifecycle,
  hasBusinessActions,
  hasValidAssertions,
  validateDesignBinding,
} from './testing/index.mjs';

const ROLE_SHORTHANDS = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);
const PREFIX_LOCATORS = new Set(['testid', 'text', 'label', 'placeholder', 'xpath', 'css']);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ALLOWED_PRIORITIES = new Set(['P0', 'P1', 'P2']);
const ALLOWED_RISKS = new Set(['read', 'write', 'delete', 'payment', 'refund', 'message']);
const STATUS_TEXT_PATTERN = /^(待支付|已支付|待发货|已发货|已完成|已取消|已退款|退款中|审核中|已拒绝|已通过|处理中|Pending|Paid|Shipped|Cancelled|Refunded)$/i;
const PRIORITY_ALIASES = {
  p0: 'P0', 高: 'P0', 高优: 'P0', 高风险: 'P0', high: 'P0', critical: 'P0',
  p1: 'P1', 中: 'P1', 中优: 'P1', 中风险: 'P1', medium: 'P1', normal: 'P1',
  p2: 'P2', 低: 'P2', 低优: 'P2', 低风险: 'P2', low: 'P2',
};
const ASSERTION_TYPE_ALIASES = {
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

function inspectUiCases(projectId, builtCases, { rawItemsByCaseId = null, root = workspace() } = {}) {
  const observed = loadObservedTestIds(projectId, { root });
  const known = new Set(observed.all);
  const warnings = [];
  for (const c of builtCases) {
    if (c.kind !== 'ui' || !c.extensions?.automation) continue;
    assertEffectiveUiCase(projectId, c, {
      rawItem: rawItemsByCaseId?.get(c.id) ?? null,
      root,
    });
    const auto = c.extensions.automation;
    for (const step of [...(auto.actions || []), ...(auto.assertions || [])]) {
      const locs = Array.isArray(step?.locators) ? step.locators : [];
      if (known.size > 0 && locs.length === 1 && locs[0]?.by === 'testid') {
        const val = String(locs[0].value || '').trim();
        if (val && !known.has(val)) {
          throw new Error(
            `用例 ${c.id} 引用了该项目未观测到的 testid=${val}（禁止臆造 testid）；`
            + `相近真实 testid：${suggestTestIds(val, observed.all, 8).join(', ')}。请改用真实定位器或先 browser snapshot 核实。`,
          );
        }
      }
      if (step?.assertion === 'contains') {
        const expected = String(step.expected ?? '').trim();
        const targetsBody = locs.some((loc) => loc?.by === 'css' && /^(body|html)$/i.test(String(loc.value || '').trim()));
        if (targetsBody && STATUS_TEXT_PATTERN.test(expected)) {
          warnings.push({
            case_id: c.id, code: 'broad_body_status_assertion',
            message: `断言 contains body "${expected}" 可能误命中时间轴/历史记录，建议改用具体状态容器（如 h1 或状态标签）`,
          });
        }
      }
    }
  }
  return warnings;
}

function buildWaitDiagnostics(runsOut) {
  if (!Array.isArray(runsOut) || !runsOut.length) return [];
  const diagnostics = [];
  for (const run of runsOut) {
    const failedCases = Array.isArray(run?.failed_cases) ? run.failed_cases : [];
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
          case_id: item.case_id, category, non_product_issue: true, reason: item.reason || '',
          hint: '属于脚本定位器问题（非产品 Bug），请先 browser snapshot / describe 获取真实选择器后使用 --update 修正。',
        });
      } else if (category === 'assertion_failed' && !item?.prerequisite) {
        diagnostics.push({
          case_id: item.case_id, category, non_product_issue: false, reason: item.reason || '', actual: item.actual ?? '',
          hint: '断言未通过，请对照 actual 与 expected 区分真实业务缺陷或期望文案过严。',
        });
      } else {
        diagnostics.push({
          case_id: item.case_id, category: category || 'execution_error', non_product_issue: true, reason: item.reason || '',
          hint: '属于运行环境、前置依赖或脚本执行异常（非目标产品断言失败），请排查原因后重试。',
        });
      }
    }
  }
  return diagnostics;
}

function normalizePriority(value) {
  const cleaned = value === null || value === undefined ? '' : String(value).trim();
  return cleaned ? (PRIORITY_ALIASES[cleaned.toLowerCase()] ?? cleaned) : 'P1';
}

export function parseTarget(token) {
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
        const role = bracket[1].trim();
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

function relativeUrl(url, baseUrl) {
  if (baseUrl && (url.startsWith('http://') || url.startsWith('https://')) && ir.origin_of(url) === baseUrl.replace(/\/+$/, '')) {
    const u = new URL(url);
    return (u.pathname || '/') + u.search + u.hash;
  }
  return url;
}

function normalizeTargetValue(raw) {
  if (typeof raw === 'string') return [parseTarget(raw)];
  if (isRecord(raw)) return [structuredClone(raw)];
  if (Array.isArray(raw) && raw.length) {
    return raw.map((entry) => {
      if (typeof entry === 'string') return parseTarget(entry);
      if (isRecord(entry)) return structuredClone(entry);
      throw new Error('target 数组元素必须是字符串或定位对象');
    });
  }
  throw new Error('target 定位格式无效');
}

function normalizeStep(raw, { isAssertion = false } = {}) {
  if (!isRecord(raw)) throw new Error('步骤和断言必须是 JSON 对象');
  const step = structuredClone(raw);
  Reflect.deleteProperty(step, 'recording_result');
  const treatAsAssertion = isAssertion || Object.hasOwn(step, 'assertion');
  if (treatAsAssertion) {
    if (!Object.hasOwn(step, 'assertion')) {
      for (const aliasKey of ['type', 'kind', 'op', 'assert']) {
        if (typeof step[aliasKey] === 'string' && step[aliasKey].trim()) {
          const rawKind = step[aliasKey].trim().toLowerCase();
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
      if (typeof step[aliasKey] === 'string' && step[aliasKey].trim()) {
        const rawAct = step[aliasKey].trim();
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
      for (const item of existing) if (!merged.some((m) => stableJson(m) === stableJson(item))) merged.push(item);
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
    const tf = normalizeStep(step.transition_from, { isAssertion: true });
    if (!Object.hasOwn(step.transition_from, 'oracle')) Reflect.deleteProperty(tf, 'oracle');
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
    if (!isRecord(step.oracle) || !step.oracle.source) step.oracle = { source: 'explicit' };
  }
  return step;
}

function normalizeUiAutomation(payload, info, config, current) {
  const rawAuto = payload.automation;
  if (rawAuto !== undefined && rawAuto !== null && !isRecord(rawAuto)) throw new Error('automation 必须是 JSON 对象');
  const autoIn = rawAuto ?? {};
  const existingAuto = current ? (current.extensions?.automation ?? {}) : {};
  let startUrl = payload.start_url || autoIn.start_url || existingAuto.start_url || info.start_url;
  if (typeof startUrl !== 'string' || !startUrl.trim()) throw new Error('UI 用例缺少 start_url');
  startUrl = relativeUrl(startUrl.trim(), config.base_url ?? '');

  const rawActions = Object.hasOwn(payload, 'actions')
    ? payload.actions
    : (Object.hasOwn(autoIn, 'actions') ? autoIn.actions : (current ? (existingAuto.actions ?? []) : []));
  const rawAssertions = Object.hasOwn(payload, 'assertions')
    ? payload.assertions
    : (Object.hasOwn(autoIn, 'assertions') ? autoIn.assertions : (current ? (existingAuto.assertions ?? []) : []));
  if (!Array.isArray(rawActions) || !Array.isArray(rawAssertions)) throw new Error('actions 与 assertions 必须是数组');
  const actions = rawActions.map((item) => normalizeStep(item, { isAssertion: isRecord(item) && Object.hasOwn(item, 'assertion') }));
  const assertions = rawAssertions.map((item) => normalizeStep(item, { isAssertion: true }));
  const automation = { start_url: startUrl, actions, assertions };
  if (automation.actions.length === 0 || !hasBusinessActions({ kind: 'ui', extensions: { automation } })) {
    throw new Error(
      'UI 用例缺少可执行 actions：只写 steps 文案无法回放。'
      + '请写入已在 snapshot 中核实的 click/fill/press 等动作，或使用 from_browser_draft:true',
    );
  }
  if (uiBusinessAssertions(automation).size === 0 || !hasValidAssertions({ kind: 'ui', extensions: { automation } })) {
    throw new Error('UI 用例缺少业务断言 assertions：点击成功不等于业务通过，请至少写一条对应原预期的断言');
  }
  const setupCases = Object.hasOwn(autoIn, 'setup_cases') ? autoIn.setup_cases : existingAuto.setup_cases;
  if (setupCases?.length) automation.setup_cases = structuredClone(setupCases);
  const rawEnsureReady = Object.hasOwn(payload, 'ensure_ready')
    ? payload.ensure_ready
    : (Object.hasOwn(autoIn, 'ensure_ready') ? autoIn.ensure_ready : existingAuto.ensure_ready);
  if (rawEnsureReady !== undefined && rawEnsureReady !== null) {
    if (!isRecord(rawEnsureReady)) throw new Error('ensure_ready 必须是 JSON 对象');
    const normEr = { ...structuredClone(rawEnsureReady) };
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

function pickCloned(payload, key, current, fallback = null, altKey = null) {
  if (Object.hasOwn(payload, key)) return structuredClone(payload[key]);
  if (altKey && Object.hasOwn(payload, altKey)) return structuredClone(payload[altKey]);
  if (current && Object.hasOwn(current, key)) return structuredClone(current[key]);
  return fallback;
}

function normalizeApiFields(payload, current) {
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
      const entries = new Map();
      for (const [key, value] of parsed.searchParams) {
        if (!entries.has(key)) entries.set(key, value);
        else {
          const previous = entries.get(key);
          if (Array.isArray(previous)) previous.push(value);
          else entries.set(key, [previous, value]);
        }
      }
      params = Object.fromEntries(entries);
    }
  }
  if (!pathText.startsWith('/')) pathText = `/${pathText}`;
  let assertions = pickCloned(payload, 'assertions', current, null, 'expect');
  if (Array.isArray(assertions) && assertions.length > 0 && assertions.every(isRecord)) {
    assertions = Object.assign({}, ...assertions);
  }
  if (!isRecord(assertions) || !Number.isInteger(assertions.status)) {
    throw new Error('API 用例缺少有效的 assertions（至少包含整数 status）');
  }
  const extract = Object.hasOwn(payload, 'extract')
    ? structuredClone(payload.extract)
    : (current ? structuredClone(current.extensions?.extract ?? null) : null);
  return {
    method, path: pathText, assertions, params, extract,
    headers: pickCloned(payload, 'headers', current),
    ...(Object.hasOwn(payload, 'json') || Object.hasOwn(payload, 'body') || Object.hasOwn(current ?? {}, 'json')
      ? { json: pickCloned(payload, 'json', current, null, 'body') } : {}),
    form: pickCloned(payload, 'form', current),
  };
}

function copyCalcAssertionSigFields(source, target) {
  for (const field of ['summary_target', 'expression', 'variables_targets', 'variables', 'value_kind', 'tolerance', 'pagination']) {
    if (Object.hasOwn(source, field) && source[field] !== undefined) {
      target[field] = source[field];
    }
  }
}

function uiAssertionSignature(step) {
  const kind = step.assertion;
  const sig = { assertion: kind };
  if (Object.hasOwn(step, 'expected')) sig.expected = step.expected;
  else if (kind === 'checked') sig.expected = true;
  if (kind === 'attribute') sig.attribute = step.attribute;
  copyCalcAssertionSigFields(step, sig);
  if ((step.mode ?? 'eventually') !== 'eventually') sig.mode = step.mode;
  if (isRecord(step.transition_from)) {
    const src = step.transition_from;
    const srcSig = { assertion: src.assertion };
    if (Object.hasOwn(src, 'expected')) srcSig.expected = src.expected;
    if (src.assertion === 'attribute') srcSig.attribute = src.attribute;
    copyCalcAssertionSigFields(src, srcSig);
    sig.transition_from = srcSig;
  }
  return stableJson(sig);
}

function uiBusinessAssertions(automation) {
  const counts = new Map();
  for (const step of [...(automation.actions ?? []).filter((s) => isRecord(s) && Object.hasOwn(s, 'assertion')), ...(automation.assertions ?? [])]) {
    const sig = uiAssertionSignature(step);
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  return counts;
}

function checkOracleSafety(current, candidate, { updateExpected }) {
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
  const oldApi = Object.fromEntries(Object.entries(current.assertions ?? {}).filter(([k]) => k !== 'max_ms'));
  const newApi = Object.fromEntries(Object.entries(candidate.assertions ?? {}).filter(([k]) => k !== 'max_ms'));
  if (stableJson(oldApi) !== stableJson(newApi)) {
    throw new Error(
      '安全保护：检测到接口断言预期发生变化，已拒绝静默更新。'
      + '如果接口实际返回异常，请保留 Fail 并记为 Bug，绝不通过修改预期把真 Bug 改绿；'
      + '仅当需求或接口契约明确变更时，才显式传入 --update-expected',
    );
  }
}

function resolveDependsOn(projectId, kind, caseId, payload, auth, current, { extraActiveIds = null, root = workspace() } = {}) {
  const activeIds = new Set(projects.cases(projectId, { root }).map((item) => item.id));
  if (extraActiveIds) for (const id of extraActiveIds) activeIds.add(id);
  const explicitDeps = Object.hasOwn(payload, 'depends_on') && payload.depends_on !== null;
  let deps;
  if (explicitDeps) {
    const rawDeps = payload.depends_on;
    if (!Array.isArray(rawDeps) || rawDeps.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('depends_on 必须是非空用例编号数组');
    }
    deps = [...new Set(rawDeps.map((item) => item.trim()))];
    if (deps.includes(caseId)) throw new Error(`用例不能依赖自身：${caseId}`);
    const missing = deps.filter((item) => !activeIds.has(item));
    if (missing.length) throw new Error(`前置依赖用例不存在：${missing.join('、')}`);
  } else {
    deps = current ? projects.dependsOn(current).filter((item) => item !== caseId) : [];
  }
  const uiLogin = auth.ui_case;
  const stagedLogin = !uiLogin ? candidatePublication.findStagedLogin(projectId, 'ui', root)?.case_id : null;
  const effectiveLogin = uiLogin && activeIds.has(uiLogin) ? uiLogin : stagedLogin;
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

function normalizeStepsProse(value) {
  if (typeof value === 'string') {
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) throw new Error('steps 不能为空');
    return lines;
  }
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return value.map((item) => item.trim());
  }
  throw new Error('steps 必须是非空字符串或字符串数组');
}

function normalizeExpectedProse(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length && value.every((item) => typeof item === 'string' && item.trim())) {
    return value.map((item) => item.trim()).join('\n');
  }
  throw new Error('expected 必须是非空字符串或字符串数组');
}

function isEmptyProseValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return !value.trim();
  if (Array.isArray(value)) return value.length === 0 || value.every((item) => typeof item === 'string' && !item.trim());
  return false;
}

function hasDefaultStepsPlaceholder(steps) {
  if (!Array.isArray(steps) || !steps.length) return true;
  return steps.every((s) => typeof s !== 'string' || !s.trim() || s.trim() === caseDocument.MISSING_STEPS);
}

function hasDefaultExpectedPlaceholder(expected) {
  if (typeof expected !== 'string' || !expected.trim()) return true;
  const cleaned = expected.replace(caseDocument.NUMBERED, '').trim();
  return cleaned === caseDocument.MISSING_EXPECTED;
}

function extractInventoryLabels(controls) {
  const labels = {};
  if (!Array.isArray(controls)) return labels;
  for (const ctrl of controls) {
    const label = String(ctrl?.label || '').trim();
    if (!label) continue;
    if (ctrl.selector) labels[String(ctrl.selector).trim()] = label;
    if (ctrl.name) labels[String(ctrl.name).trim()] = label;
  }
  return labels;
}

function collectProseContext(projectId, payload, automation, root) {
  let profile = null;
  if (projectId && automation?.start_url) {
    try { profile = getPageInventoryProfile(projectId, automation.start_url, { root }); } catch { /* Best-effort lookup. */ }
  }
  const controlLabels = extractInventoryLabels(profile?.controls);
  const rawLabels = payload.control_labels ?? payload.controlLabels;
  if (isRecord(rawLabels)) {
    for (const [key, val] of Object.entries(rawLabels)) {
      if (typeof val === 'string' && val.trim()) controlLabels[key] = val.trim();
    }
  }
  const pageTitle = String(payload.page_title ?? payload.pageTitle ?? profile?.title ?? '').trim();
  return { pageTitle, controlLabels };
}

function maybeSynthesizeUiCaseProse(projectId, payload, c, root) {
  const automation = c?.extensions?.automation;
  if (c?.kind !== 'ui' || !isRecord(automation)) return;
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
    startUrl: automation.start_url,
    title: c.title,
    pageTitle,
    controlLabels,
  });
  if (!synthesized?.synthesized) return;
  if (stepsMissing && !isEmptyProseValue(synthesized.steps)) {
    c.steps = normalizeStepsProse(synthesized.steps);
  }
  if (expectedMissing && !isEmptyProseValue(synthesized.expected)) {
    c.expected = normalizeExpectedProse(synthesized.expected);
  }
}

function applyProseFields(c, payload, current) {
  const allowEmpty = c.kind === 'ui';
  const hasSteps = Object.hasOwn(payload, 'steps') && (allowEmpty ? !isEmptyProseValue(payload.steps) : payload.steps !== null);
  if (hasSteps) c.steps = normalizeStepsProse(payload.steps);
  else if (current && (!Object.hasOwn(payload, 'steps') || payload.steps === null)) c.steps = structuredClone(current.steps ?? c.steps);

  const hasExpected = Object.hasOwn(payload, 'expected') && (allowEmpty ? !isEmptyProseValue(payload.expected) : payload.expected !== null);
  if (hasExpected) c.expected = normalizeExpectedProse(payload.expected);
  else if (current && (!Object.hasOwn(payload, 'expected') || payload.expected === null)) c.expected = current.expected ?? c.expected;
}

function applyMetadata(c, payload, current) {
  const flow = payload.extensions?.flow ?? current?.extensions?.flow;
  if (flow) c.extensions.flow = validateRoutes(flow);
  if (c.kind === 'ui') {
    const outputs = payload.extract ?? current?.extensions?.extract;
    if (outputs != null) {
      if (!isRecord(outputs)) throw new Error('页面提取规则必须为对象');
      for (const [key, value] of Object.entries(outputs)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || ['__proto__','constructor','prototype','RAND','password','username'].includes(key)
          || typeof value !== 'string' || !value.trim()) throw new Error('页面提取需要变量名和唯一 CSS 选择器');
      }
      c.extensions.extract = structuredClone(outputs);
    }
  }
  if (Object.hasOwn(payload.extensions ?? {}, 'postconditions')) {
    const checks = payload.extensions.postconditions;
    if (!Array.isArray(checks) || !checks.length || checks.some((id) => typeof id !== 'string' || !id.trim())
      || new Set(checks).size !== checks.length) throw new Error('extensions.postconditions 必须是非空且不重复的后置用例编号数组');
    c.extensions.postconditions = [...checks];
  } else if (current?.extensions?.postconditions) {
    c.extensions.postconditions = [...current.extensions.postconditions];
  }
  let preservedReqs = [];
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
    c.requirement_ids = [...new Set([...preservedReqs, ...rawReqs.map((i) => i.trim())])];
  } else if (preservedReqs.length) {
    c.requirement_ids = preservedReqs;
  }

  if (Object.hasOwn(payload, 'priority') && payload.priority !== null) {
    const normalizedPriority = normalizePriority(String(payload.priority));
    if (!ALLOWED_PRIORITIES.has(normalizedPriority)) throw new Error('priority 必须是 P0、P1 或 P2');
    c.priority = normalizedPriority;
  } else if (current && ALLOWED_PRIORITIES.has(current.priority)) {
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
    c.tags = payload.tags.map((item) => item.trim());
  } else if (current) {
    c.tags = structuredClone(current.tags ?? c.tags);
  }

  if (Object.hasOwn(payload, 'risk') && payload.risk !== null) {
    if (!ALLOWED_RISKS.has(payload.risk)) throw new Error('risk 必须是 read / write / delete / payment / refund / message 之一');
    c.risk = payload.risk;
  } else if (current && ALLOWED_RISKS.has(current.risk)) {
    c.risk = current.risk;
  }
  const cleanStrIds = (raw) => (Array.isArray(raw) ? [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))] : []);
  const rawCovers = payload.covers ?? payload.extensions?.covers;
  if (Array.isArray(rawCovers)) {
    const cleanedCovers = cleanStrIds(rawCovers);
    if (cleanedCovers.length) c.extensions.covers = cleanedCovers;
  } else if (Array.isArray(current?.extensions?.covers) && current.extensions.covers.length) {
    c.extensions.covers = [...current.extensions.covers];
  }
  for (const linkField of ['boundary_ids', 'equivalence_ids']) {
    const rawList = payload[linkField] ?? payload.extensions?.[linkField];
    if (Array.isArray(rawList)) {
      const cleaned = cleanStrIds(rawList);
      if (cleaned.length) c.extensions[linkField] = cleaned;
    } else if (Array.isArray(current?.extensions?.[linkField]) && current.extensions[linkField].length) {
      c.extensions[linkField] = [...current.extensions[linkField]];
    }
  }
  const rawReqIds = payload.requirement_ids ?? payload.extensions?.requirement_ids;
  if (Array.isArray(rawReqIds)) {
    const cleanedReqs = cleanStrIds(rawReqIds);
    if (cleanedReqs.length) {
      c.requirement_ids = cleanedReqs;
      c.extensions.requirement_ids = cleanedReqs;
    }
  } else if (Array.isArray(current?.extensions?.requirement_ids) && current.extensions.requirement_ids.length) {
    c.extensions.requirement_ids = [...current.extensions.requirement_ids];
  }
  if (payload.update_reason) c.extensions.update_reason = String(payload.update_reason).trim();
  const prevBinding = isRecord(current?.extensions?.design_binding) ? current.extensions.design_binding : {};
  const rawBinding = isRecord(payload.design_binding) ? payload.design_binding : {};
  const traceBinding = {
    ...(prevBinding.design_id ? { design_id: prevBinding.design_id } : {}),
    ...(prevBinding.design_version !== undefined ? { design_version: prevBinding.design_version } : {}),
    ...(prevBinding.design_hash ? { design_hash: prevBinding.design_hash } : {}),
    ...(prevBinding.feature_id ? { feature_id: prevBinding.feature_id } : {}),
    ...(prevBinding.scenario_id ? { scenario_id: prevBinding.scenario_id } : {}),
  };
  const designId = String(payload.design_id ?? rawBinding.design_id ?? '').trim();
  const featureId = String(payload.feature_id ?? rawBinding.feature_id ?? '').trim();
  const scenarioId = String(payload.scenario_id ?? rawBinding.scenario_id ?? '').trim();
  const designHash = String(payload.design_hash ?? rawBinding.design_hash ?? '').trim();
  const designVersion = payload.design_version ?? rawBinding.design_version;
  if (designId) traceBinding.design_id = designId;
  if (featureId) traceBinding.feature_id = featureId;
  if (scenarioId) traceBinding.scenario_id = scenarioId;
  if (designHash) traceBinding.design_hash = designHash;
  if (designVersion !== undefined && designVersion !== null && designVersion !== '') traceBinding.design_version = designVersion;
  if (Object.keys(traceBinding).length) c.extensions.design_binding = traceBinding;
}

function assertLoginPrerequisite(projectId, parsedItems, { root = workspace() } = {}) {
  const uiItems = parsedItems.filter(([, , kind]) => kind === 'ui');
  if (!uiItems.length) return;
  const auth = projects.auth(projectId, root);
  const activeIds = new Set(projects.cases(projectId, { root }).map((item) => item.id));
  if (auth.ui_case && activeIds.has(auth.ui_case)) return;
  if (candidatePublication.findStagedLogin(projectId, 'ui', root)) return;
  if (uiItems.some(([item]) => Boolean(item.as_login))) return;
  if (uiItems.some(([item]) => !item.no_login)) {
    throw new Error(
      '项目尚未绑定登录前置用例：请在同批提交 as_login:true 的登录用例（密码可直接明文填写）。'
      + '用户说“不测登录”只表示不设计登录功能场景，登录前置仍必须入库；确实免登录的站点请对该用例显式写 no_login:true',
    );
  }
}

async function readPlanProgressSafe(projectId, { folder = null, sync = false, planMod = null, root = workspace() } = {}) {
  try {
    const plan = planMod ?? await import('./plan.mjs');
    if (sync && folder && typeof plan.sync === 'function') {
      try { withWorkspace(root, () => plan.sync({ quiet: true, folder })); } catch { /* Best-effort sync before reading progress. */ }
    }
    return typeof plan.projectProgress === 'function' ? plan.projectProgress(projectId, { folder, root }) : null;
  } catch {
    return null;
  }
}

function ensureRequirementRecords(projectId, c, root = workspace()) {
  const existingReqs = new Set(readRequirementRecords(projects.path(projectId, root)).filter((r) => isRecord(r) && r.id).map((r) => r.id));
  const missing = (c.requirement_ids ?? [])
    .filter((rid) => !existingReqs.has(rid))
    .map((rid) => ({ id: rid, module: c.module || '未分组', title: c.title || rid, source: 'autoskill case submit' }));
  if (missing.length) projects.syncRequirementRecords(projectId, missing, { candidateCases: [c], root });
}

function allocateCaseId(projectId, kind, reservedIds = null, root = workspace()) {
  const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
  let number = Number.parseInt(candidatePublication.nextCaseId(projectId, kind, root).slice(prefix.length), 10);
  if (reservedIds) while (reservedIds.has(`${prefix}${String(number).padStart(3, '0')}`)) number += 1;
  const allocated = `${prefix}${String(number).padStart(3, '0')}`;
  if (reservedIds) reservedIds.add(allocated);
  return allocated;
}

function parseOptionalStr(payload, key) {
  if (!Object.hasOwn(payload, key) || payload[key] === null || payload[key] === undefined) return null;
  const raw = payload[key];
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${key} 必须是非空字符串`);
  return raw.trim();
}

function validateCaseHeader(payload, index = null) {
  const prefix = index !== null ? `第 ${index} 条` : '';
  if (!isRecord(payload)) throw new Error(`${prefix}用例输入必须是 JSON 对象`);
  const title = String(payload.title ?? '').trim();
  if (!title) throw new Error(`${prefix}用例缺少有效的 title`);
  const kind = String(payload.kind ?? 'ui').trim().toLowerCase();
  if (kind !== 'ui' && kind !== 'api') throw new Error(`${prefix}用例 kind 只能是 ui 或 api`);
  return [title, kind];
}

async function loadProjectPlanSheet(projectId, { planMod = null, planExecMod = null, root = workspace() } = {}) {
  const plan = planMod ?? await import('./plan.mjs');
  const planExec = planExecMod ?? await import('./plan-execution.mjs');
  let directError = null;
  try {
    const sheet = plan.show({ recording: true, projectId, root });
    if (sheet && (!sheet.project || sheet.project === projectId)) return { sheet, plan, planExec, error: null };
    if (sheet?.project && sheet.project !== projectId) directError = '用例设计表属于其他项目，未将其功能描述套用到本次提交';
  } catch (error) { directError = error.message; }
  try {
    const [chosen, matches] = planExec.registered(projectId, taskContext.sessionId() || '', { root });
    const uniqueTasks = [...new Map((matches || []).map((m) => [m.task_id, m])).values()];
    const picked = chosen || (uniqueTasks.length === 1 ? uniqueTasks[0] : null);
    if (picked?.folder) {
      const regSheet = plan.useFolder(picked.folder, () => plan.show({ recording: true, root }));
      if (regSheet && (!regSheet.project || regSheet.project === projectId)) return { sheet: regSheet, plan, planExec, error: null };
    }
  } catch { /* Keep original lookup error when fallback registry cannot resolve. */ }
  return { sheet: null, plan, planExec, error: directError || '当前会话没有活动用例设计表' };
}

function inferPlanCaseFromSheet(sheet, payload, usedPlanIds) {
  if (!sheet || !Array.isArray(sheet.cases) || !sheet.cases.length) return null;
  const rows = sheet.cases.filter((r) => r?.id && !usedPlanIds.has(r.id));
  if (!rows.length) return null;
  const unexecuted = rows.filter((r) => !r.status || r.status === '未执行' || r.status === 'NotRun');
  const norm = (s) => String(s || '').trim().toLowerCase();
  const titleNorm = norm(payload.title);
  const explicitIdNorm = norm(payload.id || payload.case_id || '');
  const matchesIdOrTitle = (row) => {
    const rid = norm(row.id);
    if (explicitIdNorm && rid === explicitIdNorm) return true;
    return Boolean(titleNorm) && (rid === titleNorm || norm(row.title) === titleNorm || titleNorm.startsWith(`${rid} `) || titleNorm.startsWith(`${rid}:`) || titleNorm.startsWith(`${rid}：`));
  };
  const exactUnexec = unexecuted.filter(matchesIdOrTitle);
  if (exactUnexec.length === 1) return exactUnexec[0].id;
  if (!payload.as_login && titleNorm.length >= 4) {
    const subUnexec = unexecuted.filter((row) => {
      const rt = norm(row.title);
      return rt.length >= 4 && (rt.includes(titleNorm) || titleNorm.includes(rt));
    });
    if (subUnexec.length === 1) return subUnexec[0].id;
  }
  if (!payload.as_login && sheet.cases.length === 1 && unexecuted.length === 1) return unexecuted[0].id;
  return null;
}

async function resolvePlanDocument(projectId, planCase, { loadedPlan = null, planMod = null, planExecMod = null, runnerMod = null, root = workspace() } = {}) {
  try {
    const { sheet, plan, planExec, error } = loadedPlan ?? await loadProjectPlanSheet(projectId, { planMod, planExecMod, root });
    if (!sheet) throw new Error(error || '当前会话没有活动用例设计表');
    const row = sheet.cases.find((item) => item.id === planCase);
    if (!row) throw new Error(`设计表中未找到用例 ${planCase}`);
    const document = buildPlanCaseDocument(projectId, sheet, row, plan, planExec, root);
    const folder = runnerMod?.planFolder ? dirname(runnerMod.planFolder(sheet.excel)) : dirname(sheet.excel);
    const rowCovers = Array.isArray(row.covers) ? row.covers.filter(Boolean) : [];
    return [document, folder, null, rowCovers];
  } catch (error) {
    return [null, null, `功能设计未能关联：${error.message}`, []];
  }
}


function makeDesignGateError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function resolveTaskLifecycleFrozen(projectId, payload, root, { hostSessionId = '', taskSessionId = '' } = {}) {
  const explicitTask = String(
    payload.task_id
      ?? payload.taskId
      ?? payload.design_binding?.task_id
      ?? payload.task_session_id
      ?? payload.session_id
      ?? (taskSessionId || taskContext.sessionId() || ''),
  ).trim();
  const hostId = String(payload.host_session_id || hostSessionId || '').trim();

  const readForKey = (tid) => {
    const lc = getLifecycle(projectId, { taskId: tid, session: tid, root });
    if (!lc.design_hash || !lc.design_version) return null;
    if (!lc.frozen_at && !['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(lc.phase)) return null;
    const dp = getDesignPlan(projectId, { taskId: tid, session: tid, root });
    return {
      project_id: projectId,
      task_id: lc.task_id,
      design_version: lc.design_version,
      design_hash: lc.design_hash,
      active_case_id: lc.active_case_id,
      cases: dp.cases,
      scenarios: dp.scenarios,
    };
  };

  if (explicitTask) {
    const exact = readForKey(explicitTask);
    if (exact) return exact;
    if (hostId) {
      const byHost = readForKey(hostId);
      if (byHost) return byHost;
    }
    const scoped = testScope.readScope(testScope.taskKey(projectId, hostId, explicitTask), { root });
    if (scoped?.items?.length) {
      return {
        project_id: projectId,
        task_id: explicitTask,
        design_version: 1,
        design_hash: `scope-${explicitTask}`,
        active_case_id: null,
        cases: scoped.items,
        scenarios: [],
      };
    }
    return null;
  }

  for (const candidate of [hostId, 'default'].filter(Boolean)) {
    const hit = readForKey(candidate);
    if (hit) return hit;
  }
  const latestRow = database.one(
    "SELECT session_id FROM task_lifecycles WHERE project_id = ? AND design_hash != '' ORDER BY updated_at DESC LIMIT 1",
    [projectId],
    root,
  );
  if (latestRow?.session_id) {
    const hit = readForKey(latestRow.session_id);
    if (hit) return hit;
  }
  const directScope = testScope.readScope(projectId, { root });
  if (directScope?.items?.length) {
    return {
      project_id: projectId,
      task_id: 'default',
      design_version: 1,
      design_hash: 'scope-default',
      active_case_id: null,
      cases: directScope.items,
      scenarios: [],
    };
  }
  return null;
}

function resolveSheetFrozen(projectId, loadedPlan) {
  const sheet = loadedPlan?.sheet;
  if (!sheet || (sheet.project && sheet.project !== projectId)) return null;
  if (!sheet.design_hash && (!Array.isArray(sheet.cases) || !sheet.cases.length)) return null;
  return {
    project_id: projectId,
    task_id: sheet.task_id || sheet.draft_task_id || String(taskContext.sessionId() || 'default'),
    design_version: sheet.design_version ?? 1,
    design_hash: sheet.design_hash || 'sheet-frozen',
    active_case_id: null,
    cases: Array.isArray(sheet.cases) ? sheet.cases : [],
    scenarios: [],
  };
}

function matchDesignEntry(frozen, payload, planCase) {
  const norm = (s) => String(s || '').trim().toLowerCase();
  const explicitCase = String(
    planCase
      ?? payload.case_id
      ?? payload.design_id
      ?? payload.design_binding?.case_id
      ?? payload.design_binding?.design_id
      ?? '',
  ).trim();
  const explicitScenario = String(
    payload.scenario_id
      ?? payload.scenario
      ?? payload.design_binding?.scenario_id
      ?? '',
  ).trim();
  const itemIdx = Number(payload.item);
  if (Number.isInteger(itemIdx) && itemIdx >= 1 && itemIdx <= frozen.cases.length) {
    return frozen.cases[itemIdx - 1];
  }
  if (explicitCase) {
    const byId = frozen.cases.find((item) => norm(item.case_id ?? item.id) === norm(explicitCase));
    if (byId) return byId;
  }
  if (explicitScenario) {
    const bySc =
      frozen.cases.find((item) => norm(item.scenario_id ?? item.scenario) === norm(explicitScenario))
      ?? frozen.scenarios.find((sc) => norm(sc.scenario_id ?? sc.id) === norm(explicitScenario));
    if (bySc) return bySc;
  }
  if (frozen.active_case_id) {
    const byActive = frozen.cases.find(
      (item) => norm(item.case_id ?? item.id) === norm(frozen.active_case_id),
    );
    if (byActive) return byActive;
  }
  const wantedTitle = norm(payload.title);
  if (wantedTitle) {
    const byTitle = frozen.cases.filter((item) => norm(item.title) === wantedTitle);
    if (byTitle.length === 1) return byTitle[0];
  }
  return null;
}

function enforceFormalCaseDesignGate(
  projectId,
  payload,
  c,
  { planCase, current, loadedPlan, hostSessionId = '', taskSessionId = '', root },
) {
  if (payload.as_login) return;
  if (String(payload.mode || '').trim().toLowerCase() === 'explore' || payload.from_explore === true) {
    assertNoExploratoryPackaging({ mode: 'explore', asLogin: false, hasStartBinding: false });
  }

  const frozen =
    resolveSheetFrozen(projectId, loadedPlan)
    ?? resolveTaskLifecycleFrozen(projectId, payload, root, { hostSessionId, taskSessionId });

  if (!frozen) {
    if (current?.extensions?.design_binding?.design_hash) return;
    throw makeDesignGateError(
      'DESIGN_NOT_FROZEN',
      '禁止在未绑定冻结测试设计的情况下提交正式业务用例：请先通过 design.append + design.review(freeze:true)、plan write 或 scope.set 冻结测试设计并绑定 case_id 后再提交。',
    );
  }

  const declaredVer = payload.design_version ?? payload.design_binding?.design_version ?? null;
  if (
    declaredVer !== null
    && declaredVer !== undefined
    && declaredVer !== ''
    && String(declaredVer) !== String(frozen.design_version)
  ) {
    throw makeDesignGateError(
      'DESIGN_VERSION_MISMATCH',
      `设计已升版（提交携带 design_version=${declaredVer}，当前冻结 design_version=${frozen.design_version}）：旧版本的执行结果不能充当新版通过证据。`,
    );
  }
  const declaredHash = String(
    payload.design_hash ?? payload.design_binding?.design_hash ?? '',
  ).trim();
  if (declaredHash && frozen.design_hash && declaredHash !== String(frozen.design_hash)) {
    throw makeDesignGateError(
      'DESIGN_HASH_MISMATCH',
      `设计哈希不匹配（提交携带 ${declaredHash}，当前冻结 ${frozen.design_hash}）：旧设计结果不能冒充当前冻结设计通过证据。`,
    );
  }

  const matched = matchDesignEntry(frozen, payload, planCase);
  const explicitCaseId = String(
    planCase
      ?? payload.case_id
      ?? payload.design_id
      ?? payload.design_binding?.case_id
      ?? payload.design_binding?.design_id
      ?? matched?.case_id
      ?? matched?.id
      ?? '',
  ).trim();
  const explicitScenarioId = String(
    payload.scenario_id
      ?? payload.scenario
      ?? payload.design_binding?.scenario_id
      ?? matched?.scenario_id
      ?? matched?.scenario
      ?? '',
  ).trim();

  if (frozen.cases.length > 0 && !matched && current === null) {
    throw makeDesignGateError(
      explicitCaseId || explicitScenarioId ? 'UNKNOWN_DESIGN_CASE' : 'MISSING_DESIGN_BINDING',
      explicitCaseId || explicitScenarioId
        ? `冻结测试设计中未找到用例/场景 ${explicitCaseId || explicitScenarioId}，禁止提交未登记的正式用例。`
        : '正式业务用例提交必须绑定已冻结设计中的 case_id（或 plan / scenario_id / item），禁止无设计绑定直接落库。',
    );
  }

  const rawFeatureId = String(
    payload.feature_id
      ?? payload.design_binding?.feature_id
      ?? matched?.feature_id
      ?? 'F-001',
  ).trim() || 'F-001';
  const canonKey = (v) => String(v || '').trim().toUpperCase().replace(/[^\p{L}\p{N}.]+/gu, '_').replace(/^_+|_+$/g, '');
  const wantedCanon = canonKey(rawFeatureId);
  const canonicalMatchedFeatureId =
    (matched?.feature_id && canonKey(matched.feature_id) === wantedCanon ? String(matched.feature_id).trim() : '')
    || (Array.isArray(frozen.cases)
      ? String(frozen.cases.find((it) => canonKey(it?.feature_id) === wantedCanon)?.feature_id || '').trim()
      : '')
    || rawFeatureId;

  c.extensions.design_binding = buildFormalDesignBinding(c, frozen, {
    project_id: projectId,
    task_id: frozen.task_id,
    case_id: explicitCaseId || c.id,
    scenario_id: explicitScenarioId || `S-${explicitCaseId || c.id}`,
    feature_id: canonicalMatchedFeatureId,
    design_version: frozen.design_version,
    design_hash: frozen.design_hash,
  });

  const check = validateDesignBinding(c, {
    design_version: frozen.design_version,
    design_hash: frozen.design_hash,
  });
  if (!check.valid) {
    throw makeDesignGateError(
      'DESIGN_GATE_FAILED',
      `设计绑定校验失败：${check.errors.join('；')}`,
    );
  }
}

async function buildCandidateCase(projectId, payload, {
  title, kind, updateCaseId, updateExpected, planCase, reservedIds = null, extraActiveIds = null,
  batchAuth = null, loadedPlan = null, planMod = null, planExecMod = null, runnerMod = null,
  hostSessionId = '', taskSessionId = '', root = workspace(),
}) {
  const info = projects.get(projectId, { root });
  let config = projects.config(projectId, root);
  if (kind === 'ui' && !config.base_url) {
    const candidateStart = String(payload.start_url || payload.automation?.start_url || '').trim();
    if (/^https?:\/\//i.test(candidateStart)) {
      try {
        const inferredOrigin = new URL(candidateStart).origin;
        projects.updateProject(projectId, { base_url: inferredOrigin }, root);
        config = projects.config(projectId, root);
      } catch { /* non-fatal */ }
    }
  }
  const auth = { ...projects.auth(projectId, root), ...(batchAuth || {}) };
  let current = null;
  let caseId;
  let autoReuseLogin = false;
  let autoAllocated = false;
  if (updateCaseId) {
    current = projects.case(projectId, updateCaseId, root);
    if (current.kind !== kind) throw new Error(`不能修改已有用例类型：${updateCaseId} 是 ${current.kind}，提交为 ${kind}`);
    caseId = current.id;
    if (reservedIds) reservedIds.add(caseId);
  } else if (payload.as_login) {
    const authKey = kind === 'api' ? 'api_case' : 'ui_case';
    const existingLoginId = auth[authKey];
    const publishedMatch = existingLoginId ? projects.cases(projectId, { root }).find((item) => item.id === existingLoginId) : null;
    if (publishedMatch) {
      current = publishedMatch;
      caseId = publishedMatch.id;
      autoReuseLogin = true;
    } else {
      const stagedLogin = candidatePublication.findStagedLogin(projectId, kind, root);
      if (stagedLogin) {
        caseId = stagedLogin.case_id;
      } else {
        caseId = allocateCaseId(projectId, kind, reservedIds, root);
        autoAllocated = true;
      }
    }
    if (reservedIds) reservedIds.add(caseId);
  } else {
    caseId = allocateCaseId(projectId, kind, reservedIds, root);
    autoAllocated = true;
  }
  const dependsOn = resolveDependsOn(projectId, kind, caseId, payload, auth, current, { extraActiveIds, root });
  const moduleName = Object.hasOwn(payload, 'module') && payload.module !== null ? String(payload.module).trim() : (current ? (current.module ?? '') : '');
  const category = Object.hasOwn(payload, 'category') && payload.category !== null ? String(payload.category).trim() : (current ? (current.extensions?.category ?? '') : '');

  let c;
  if (kind === 'ui') {
    c = builder.ui_case(caseId, title, normalizeUiAutomation(payload, info, config, current), {
      module: moduleName, depends_on: dependsOn, category, source: 'autoskill case submit',
    });
    // Tag what the recorded flow really does; the title only names an operation the flow could have performed.
    if (!payload.as_login) c.extensions.crud = crudProfile(c.extensions.automation, { title });
  } else {
    const api = normalizeApiFields(payload, current);
    c = builder.api_case(caseId, title, api.method, api.path, api.assertions, {
      module: moduleName, headers: api.headers, params: api.params, json: api.json, hasJson: Object.hasOwn(api, 'json'),
      form: api.form, extract: api.extract, depends_on: dependsOn, category, source: 'autoskill case submit',
    });
    c.extensions.execution = { api_only: true };
  }
  applyMetadata(c, payload, current);
  // A case the tester saved as a product defect keeps that verdict whatever a later replay shows.
  const rawDefect = typeof payload.recorded_defect === 'string' && payload.recorded_defect.trim()
    ? payload.recorded_defect
    : (typeof payload.bug === 'string' ? payload.bug : '');
  const defect = rawDefect.trim().slice(0, 500);
  if (defect) c.extensions.recording_result = { status: 'Fail', reason: defect };

  let [planFolderPath, designNote] = [null, null];
  if (planCase) {
    const [planDoc, folderPath, note, rowCovers] = await resolvePlanDocument(projectId, planCase, { loadedPlan, planMod, planExecMod, runnerMod, root });
    const friendlyNote = note && payload.as_login && note.includes('设计表中未找到用例')
      ? `登录前置用例无需关联设计表（设计表中无 ${planCase}，已作为项目登录前置独立提交）`
      : note;
    [planFolderPath, designNote] = [folderPath, friendlyNote];
    if (planDoc !== null) {
      caseDocument.apply(c, planDoc);
      if (current?.requirement_ids?.length) c.requirement_ids = [...new Set([...current.requirement_ids, ...c.requirement_ids])];
    }
    if (!c.extensions.covers?.length && Array.isArray(rowCovers) && rowCovers.length) {
      c.extensions.covers = [...rowCovers];
    }
    const sheet = loadedPlan?.sheet;
    const mergedBinding = {
      ...(isRecord(c.extensions.design_binding) ? c.extensions.design_binding : {}),
      design_id: c.extensions.design_binding?.design_id || planCase,
      ...(planDoc?.feature_id && !c.extensions.design_binding?.feature_id ? { feature_id: planDoc.feature_id } : {}),
      ...(planDoc?.scenario_id && !c.extensions.design_binding?.scenario_id ? { scenario_id: planDoc.scenario_id } : {}),
      ...(sheet?.design_version !== undefined && c.extensions.design_binding?.design_version === undefined ? { design_version: sheet.design_version } : {}),
      ...(sheet?.design_hash && !c.extensions.design_binding?.design_hash ? { design_hash: sheet.design_hash } : {}),
    };
    c.extensions.design_binding = mergedBinding;
  }
  enforceFormalCaseDesignGate(projectId, payload, c, {
    planCase,
    current,
    loadedPlan,
    hostSessionId,
    taskSessionId,
    root,
  });
  if (kind === 'ui') {
    maybeSynthesizeUiCaseProse(projectId, payload, c, root);
    if (payload.as_login && c.module === '未分组') c.module = '登录';
    const missing = caseDocument.missingFunctionalFields(c);
    if (missing.length) throw new Error(`请补齐功能用例字段 ${missing.join('、')} 后重试，不能用自动化指令或占位文字代替`);
  }
  if (kind === 'ui' && !payload.as_login) {
    const readability = caseDocument.findReadabilityIssues({
      title: c.title,
      preconditions: caseDocument.functionalPreconditions(c),
      steps: caseDocument.functionalSteps(c),
      expected: caseDocument.functionalExpected(c),
    });
    if (readability.length) {
      throw new Error(`人类可读用例门禁拦截：${readability[0]}`);
    }
  }
  if (current) checkOracleSafety(current, c, { updateExpected: Boolean(updateExpected || autoReuseLogin) });
  // Plaintext credentials allowed directly per AGENTS.md rule #4.
  return [c, current, planFolderPath, designNote, autoAllocated];
}

function automationFingerprint(caseObj) {
  if (!isRecord(caseObj)) return '';
  if (caseObj.kind === 'ui') {
    const auto = caseObj.extensions?.automation;
    if (!isRecord(auto)) return '';
    return JSON.stringify({
      kind: 'ui',
      start_url: String(auto.start_url || '').trim(),
      actions: Array.isArray(auto.actions) ? auto.actions : [],
      assertions: Array.isArray(auto.assertions) ? auto.assertions : [],
    });
  }
  if (caseObj.kind === 'api') {
    return JSON.stringify({
      kind: 'api',
      method: String(caseObj.method || '').toUpperCase(),
      path: String(caseObj.path || '').trim(),
      params: caseObj.params ?? null,
      json: caseObj.json ?? null,
      form: caseObj.form ?? null,
      assertions: Array.isArray(caseObj.assertions) ? caseObj.assertions : [],
    });
  }
  return '';
}

function mergeUniqueCovers(targetCase, sourceCase) {
  const merged = [];
  const seen = new Set();
  const lists = [
    sourceCase?.covers,
    sourceCase?.extensions?.covers,
    targetCase?.covers,
    targetCase?.extensions?.covers,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const val = String(item || '').trim();
      if (val && !seen.has(val)) {
        seen.add(val);
        merged.push(val);
      }
    }
  }
  if (merged.length) {
    if (!isRecord(targetCase.extensions)) targetCase.extensions = {};
    targetCase.extensions.covers = merged;
  }
}

function remapAllocatedCaseId(entry, allCases, authObj, oldId, freshId) {
  entry.case.id = freshId;
  const binding = entry.case.extensions?.design_binding;
  if (!entry.explicit_design_case && isRecord(binding)) {
    if (binding.case_id === oldId) binding.case_id = freshId;
    if (binding.design_id === oldId) binding.design_id = freshId;
    if (binding.scenario_id === `S-${oldId}`) binding.scenario_id = `S-${freshId}`;
  }
  if (authObj.ui_case === oldId) authObj.ui_case = freshId;
  if (authObj.api_case === oldId) authObj.api_case = freshId;
  for (const other of allCases) {
    if (Array.isArray(other.depends_on) && other.depends_on.includes(oldId)) {
      other.depends_on = other.depends_on.map((dep) => (dep === oldId ? freshId : dep));
    }
    if (Array.isArray(other.extensions?.depends_on) && other.extensions.depends_on.includes(oldId)) {
      other.extensions.depends_on = other.extensions.depends_on.map((dep) => (dep === oldId ? freshId : dep));
    }
  }
}

function isQueueWorkerAlive(rootDir, runnerMod) {
  const file = join(localPath(rootDir), 'queue-worker.json');
  if (!isFile(file)) return false;
  try {
    const val = JSON.parse(readFileSync(file, 'utf8'));
    return Number.isInteger(val?.pid) && typeof runnerMod.processAlive === 'function' && runnerMod.processAlive(val.pid);
  } catch { return false; }
}

function canKickQueuedRun(runRow, runnerMod, rootDir) {
  const active = database.rows("SELECT id, family, project_id, account_lock_key FROM runs WHERE status = 'Running'", [], rootDir);
  if (active.length >= (typeof runnerMod.parallelLimit === 'function' ? runnerMod.parallelLimit() : 2)) return false;
  if (runRow.family === 'replay') {
    const lockKey = runRow.account_lock_key || '';
    if (active.some((a) => a.family === 'replay' && (a.project_id === runRow.project_id || (lockKey && a.account_lock_key === lockKey)))) return false;
  }
  return true;
}

// Another executor (the queue worker or a spawned child) already holds this run: keep polling for its result instead of failing the submit.
function ignoreHeldRun(error) {
  if (!/正在执行中/.test(String(error?.message ?? ''))) throw error;
}

export async function awaitCandidateRuns(runIds, waitSeconds, {
  workerStatus = 'running', allowInProcessFallback = false, runner = null, cliMod = null, root = workspace(),
} = {}) {
  if (!Array.isArray(runIds) || !runIds.length) return { runs: [], publication: null, diagnostics: [], timed_out: false };
  const cli = cliMod ?? await import('./cli.mjs');
  const runnerMod = runner ?? await import('./runner.mjs');
  const summaryFn = cli.runSummary ?? cli.run_summary;
  const deadlineMs = performance.now() + Math.max(0, Number(waitSeconds)) * 1000;
  let timedOut = false;

  for (const rid of runIds) {
    const queuedSince = performance.now();
    let [lastRecover, spawnAttempted, inProcessAttempted] = [queuedSince, false, false];
    while (true) {
      const run = database.one('SELECT * FROM runs WHERE id = ?', [rid], root);
      if (!run) throw new Error('运行不存在');
      if (
        allowInProcessFallback
        && !inProcessAttempted
        && run.status === 'Blocked'
        && String(run.reason || '').startsWith('无法启动运行进程')
        && typeof runnerMod.execute === 'function'
      ) {
        inProcessAttempted = true;
        database.execute(
          "UPDATE runs SET status = 'Queued', reason = '', finished_at = NULL, started_at = NULL, pid = NULL, claim_token = '' WHERE id = ? AND status = 'Blocked'",
          [rid], root,
        );
        const prevHeaded = process.env.AUTOSKILL_HEADED;
        try { await withWorkspace(root, () => runnerMod.execute(rid)).catch(ignoreHeldRun); }
        finally {
          if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
          else process.env.AUTOSKILL_HEADED = prevHeaded;
        }
        continue;
      }
      if (database.FINISHED.includes(run.status)) break;
      const now = performance.now();
      if (run.status === 'Queued' && !spawnAttempted && typeof runnerMod.spawn === 'function') {
        const createdMs = Date.parse(run.created_at);
        const queuedAgeMs = Math.max(now - queuedSince, Number.isFinite(createdMs) ? Date.now() - createdMs : 0);
        const needFallback = workerStatus === 'unavailable' || (queuedAgeMs > 1500 && !isQueueWorkerAlive(root, runnerMod));
        if (needFallback && canKickQueuedRun(run, runnerMod, root)) {
          spawnAttempted = true;
          let [pid, spawnErr] = [null, null];
          try { pid = await withWorkspace(root, () => runnerMod.spawn(rid)); } catch (error) { spawnErr = error; }
          if (pid === null && allowInProcessFallback && typeof runnerMod.execute === 'function') {
            const afterSpawn = database.one('SELECT * FROM runs WHERE id = ?', [rid], root);
            const sandboxDenied = ['EPERM', 'EACCES'].includes(spawnErr?.code)
              || (afterSpawn?.status === 'Blocked' && String(afterSpawn.reason || '').startsWith('无法启动运行进程'));
            if (sandboxDenied) {
              database.execute(
                "UPDATE runs SET status = 'Queued', reason = '', finished_at = NULL, started_at = NULL, pid = NULL, claim_token = '' WHERE id = ? AND status = 'Blocked'",
                [rid], root,
              );
              const prevHeaded = process.env.AUTOSKILL_HEADED;
              try { await withWorkspace(root, () => runnerMod.execute(rid)).catch(ignoreHeldRun); }
              finally {
                if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
                else process.env.AUTOSKILL_HEADED = prevHeaded;
              }
              continue;
            }
          }
          continue;
        }
      }
      if (now >= deadlineMs) { timedOut = true; break; }
      if (now - lastRecover >= 5000 && typeof runnerMod.recoverRuns === 'function') {
        await withWorkspace(root, () => runnerMod.recoverRuns());
        lastRecover = performance.now();
      }
      await delay(Math.min(200, Math.max(40, deadlineMs - performance.now())));
    }
  }

  const lastRunId = runIds[runIds.length - 1];
  let publication = candidatePublication.receipt(lastRunId, root);
  if (!timedOut && publication && !publication.complete) {
    const settleUntil = Math.min(deadlineMs, performance.now() + 1500);
    while (publication && !publication.complete && performance.now() < settleUntil) {
      await delay(60);
      publication = candidatePublication.receipt(lastRunId, root);
    }
    if (publication && !publication.complete) {
      for (const rid of runIds) {
        const row = database.one('SELECT * FROM runs WHERE id = ?', [rid], root);
        if (row && database.FINISHED.includes(row.status)) {
          await candidatePublication.completeRun(row, { root });
        }
      }
      publication = candidatePublication.receipt(lastRunId, root);
    }
  }

  const runsOut = [];
  for (const rid of runIds) {
    const row = database.one('SELECT * FROM runs WHERE id = ?', [rid], root);
    const summary = summaryFn(await withWorkspace(root, () => runnerMod.publicRun(row)), { brief: true });
    if (!Array.isArray(summary.failed_cases)) {
      const badRows = database.rows(
        "SELECT case_id, status, category, reason, actual, prerequisite FROM results WHERE run_id = ? AND status != 'Pass' ORDER BY id",
        [rid], root,
      );
      if (badRows.length) summary.failed_cases = badRows;
    }
    runsOut.push(summary);
  }
  return { runs: runsOut, publication, diagnostics: buildWaitDiagnostics(runsOut), timed_out: timedOut };
}

async function settleFinishedTaskBatches(initialTask, candidateId, root) {
  let currentTask = initialTask;
  for (const batch of currentTask.batches ?? []) {
    if (batch?.publication?.complete || !Array.isArray(batch?.run_ids) || !batch.run_ids.length) continue;
    const rows = batch.run_ids.map((rid) => database.one('SELECT * FROM runs WHERE id = ?', [rid], root));
    if (rows.every((r) => Boolean(r) && database.FINISHED.includes(r.status))) {
      for (const r of rows) await candidatePublication.completeRun(r, { root });
      currentTask = candidatePublication.read(candidateId, root);
    }
  }
  return currentTask;
}

function collectExistingPublishedState(existingTask, projectId, root) {
  const existingCases = Array.isArray(existingTask.cases) ? existingTask.cases : [];
  const existingIdsList = existingCases.map((c) => c.id).filter(Boolean);
  const publishedSet = new Set();
  if (existingTask.status === 'published') {
    for (const id of existingIdsList) publishedSet.add(id);
  }
  for (const batch of existingTask.batches ?? []) {
    for (const pid of batch?.publication?.published_ids ?? []) {
      if (pid) publishedSet.add(pid);
    }
  }
  if (existingCases.length > 0 && publishedSet.size < existingIdsList.length) {
    const activeById = new Map(projects.cases(projectId, { root }).map((c) => [c.id, c]));
    for (const c of existingCases) {
      const active = activeById.get(c.id);
      if (active && stableJson(active) === stableJson(c)) publishedSet.add(c.id);
    }
  }
  const lastBatch = Array.isArray(existingTask.batches) && existingTask.batches.length
    ? existingTask.batches.at(-1)
    : null;
  const lastRunIds = Array.isArray(lastBatch?.run_ids) ? [...lastBatch.run_ids] : [];
  const lastPub = lastBatch?.publication ?? null;
  const allCasesPublished = existingIdsList.length > 0 && existingIdsList.every((id) => publishedSet.has(id));
  const settledWithPublished = publishedSet.size > 0 && lastPub?.complete !== false;
  const isPublished = existingTask.status === 'published' || allCasesPublished || settledWithPublished;
  const publishedList = existingTask.status === 'published' && !publishedSet.size
    ? existingIdsList
    : existingIdsList.filter((id) => publishedSet.has(id));
  return { existingCases, existingIdsList, publishedList, lastBatch, lastRunIds, lastPub, isPublished };
}

function resolveExistingCaseAction(existingTask, caseObj, isBatch) {
  if (!isBatch && existingTask.source?.action) return existingTask.source.action;
  return (caseObj?.revision ?? 1) > 1 ? 'update' : 'create';
}

function extractExistingCasePlanMeta(caseObj, isBatch, fallbackPlanCase, runnerMod, root) {
  const docSource = isRecord(caseObj?.extensions?.test_case_document?.source)
    ? caseObj.extensions.test_case_document.source
    : null;
  if (docSource?.kind === 'case_plan') {
    const planId = docSource.case_id ?? null;
    let folderPath = null;
    if (docSource.file) {
      try {
        const resolved = runnerMod?.planFolder
          ? runnerMod.planFolder(docSource.file)
          : resolveDataRef(docSource.file, root);
        folderPath = String(resolved).toLowerCase().endsWith('.xlsx') ? dirname(resolved) : resolved;
      } catch { /* Keep null folderPath when external plan ref is unmapped. */ }
    }
    return { planId, folderPath };
  }
  return { planId: !isBatch ? fallbackPlanCase : null, folderPath: null };
}

function buildIdempotentTaskReceipt(existingTask, {
  isBatch, status, deferredVerify = null, publishedIds = [], existingIdsList = [], unpublished = {}, runIds = [],
}) {
  const tail = {
    run_id: runIds[0] ?? null,
    run_ids: [...runIds],
    status,
    ...(deferredVerify !== null ? { deferred_verify: deferredVerify } : {}),
    published_ids: [...publishedIds],
    resolved_case_ids: existingIdsList,
    unpublished: { ...unpublished },
    idempotent: true,
  };
  if (isBatch) {
    return {
      candidate_id: existingTask.id,
      case_ids: (existingTask.cases || []).map((c) => c.id),
      cases: (existingTask.cases || []).map((c) => {
        const docSource = isRecord(c.extensions?.test_case_document?.source)
          ? c.extensions.test_case_document.source
          : null;
        return {
          case_id: c.id,
          action: status === 'staged' ? 'create' : resolveExistingCaseAction(existingTask, c, true),
          revision: c.revision,
          plan: status === 'staged' ? null : (docSource?.kind === 'case_plan' ? (docSource.case_id ?? null) : null),
        };
      }),
      ...tail,
    };
  }
  return {
    candidate_id: existingTask.id,
    case_id: existingIdsList[0] ?? existingTask.cases?.[0]?.id ?? null,
    action: existingTask.source?.action ?? resolveExistingCaseAction(existingTask, existingTask.cases?.[0], false),
    revision: existingTask.cases?.[0]?.revision ?? 1,
    ...tail,
  };
}

function buildEntriesFromExistingTask(existingTask, { isBatch, planCase, runnerMod, root }) {
  const entries = [];
  const planFolders = [];
  for (const c of existingTask.cases ?? []) {
    const { planId, folderPath } = extractExistingCasePlanMeta(c, isBatch, planCase, runnerMod, root);
    if (folderPath && !planFolders.includes(folderPath)) planFolders.push(folderPath);
    entries.push({
      case: c,
      action: resolveExistingCaseAction(existingTask, c, isBatch),
      auto_allocated: false,
      explicit_design_case: Boolean(planId),
      plan_case: planId,
      plan_folder_path: folderPath,
      design_note: null,
    });
  }
  return { entries, planFolders };
}

function findInFlightQueuedState(existingTask, root) {
  const lastBatch = Array.isArray(existingTask.batches) && existingTask.batches.length
    ? existingTask.batches.at(-1)
    : null;
  const runIds = Array.isArray(lastBatch?.run_ids) ? lastBatch.run_ids : [];
  if (!runIds.length) return null;
  const inFlight = runIds.some((rid) => (
    ['Queued', 'Running'].includes(database.one('SELECT status FROM runs WHERE id = ?', [rid], root)?.status)
  ));
  if (!inFlight) return null;
  return {
    candidate_id: existingTask.id,
    batch_id: lastBatch.id,
    run_id: runIds[0] ?? null,
    run_ids: [...runIds],
    publication: lastBatch.publication ?? {},
    worker_status: 'running',
  };
}

async function verifyAndPublish(projectId, task, entries, planFolders, preflightWarnings, {
  isBatch, headed, waitSeconds, allowInProcessFallback, reusedExistingTask = false,
  existingQueued = null, runner, jobs, planMod, cliMod, started, root,
}) {
  const firstEntry = entries[0];
  const resolvedCaseIds = entries.map((e) => e.case.id);
  let singlePlanReceipt = null;
  const planGroups = new Map();
  for (const entry of entries) {
    if (entry.plan_case && entry.plan_folder_path) {
      if (!planGroups.has(entry.plan_folder_path)) planGroups.set(entry.plan_folder_path, []);
      planGroups.get(entry.plan_folder_path).push(entry);
      if (!planFolders.includes(entry.plan_folder_path)) planFolders.push(entry.plan_folder_path);
    } else if (!isBatch && entry.plan_case && entry.design_note) {
      singlePlanReceipt = { case: entry.plan_case, error: entry.design_note };
    }
  }
  if (planGroups.size) {
    const plan = planMod ?? await import('./plan.mjs');
    for (const [folder, group] of planGroups) {
      if (typeof plan.bindExecutionBatch === 'function') {
        const boundList = plan.bindExecutionBatch(
          group.map((entry) => ({ planCase: entry.plan_case, candidateCase: entry.case })),
          projectId,
          { folder, candidateId: task.id, sync: false },
        );
        if (!isBatch) singlePlanReceipt = Array.isArray(boundList) ? boundList[0] : boundList;
      } else {
        for (const entry of group) {
          const bound = plan.bindExecution(entry.plan_case, projectId, entry.case, null, {
            folder, candidateId: task.id, sync: false,
          });
          if (!isBatch) singlePlanReceipt = bound;
        }
      }
    }
  }

  const queued = existingQueued ?? await candidatePublication.queue(task.id, {
    headed: headed === null ? false : headed,
    planCase: !isBatch && firstEntry?.plan_folder_path ? firstEntry.plan_case : null,
    planPath: isBatch ? (planFolders[0] ?? null) : (firstEntry?.plan_folder_path ?? null),
    runner, jobs, planMod, root,
  });
  if (planFolders.length && !queued.run_ids?.length) {
    const plan = planMod ?? await import('./plan.mjs');
    if (isBatch) for (const folder of planFolders) plan.sync({ quiet: true, folder });
    else if (singlePlanReceipt) singlePlanReceipt.sync = plan.sync({ quiet: true, folder: planFolders[0] });
  }

  let [pub, runsOut, diagnostics, timedOut] = [queued.publication ?? {}, null, [], false];
  if (waitSeconds !== null && waitSeconds !== undefined && Number(waitSeconds) > 0 && queued.run_ids?.length) {
    const awaited = await awaitCandidateRuns(queued.run_ids, waitSeconds, {
      workerStatus: queued.worker_status ?? 'running', allowInProcessFallback, runner, cliMod, root,
    });
    [runsOut, diagnostics, timedOut] = [awaited.runs, awaited.diagnostics, awaited.timed_out];
    if (awaited.publication) pub = awaited.publication;
  }

  const commonTail = {
    run_id: queued.run_id ?? null,
    run_ids: [...(queued.run_ids ?? [])],
    status: pub.status ?? 'pending',
    published_ids: [...(pub.published_ids ?? [])],
    resolved_case_ids: resolvedCaseIds,
    unpublished: { ...(pub.unpublished ?? {}) },
    ...(reusedExistingTask ? { idempotent: true } : {}),
  };
  const receipt = isBatch
    ? {
        candidate_id: task.id, case_ids: entries.map((e) => e.case.id),
        cases: entries.map((e) => ({
          case_id: e.case.id, action: e.action, revision: e.case.revision, plan: e.plan_case,
          ...(e.design_note ? { plan_error: e.design_note } : {}),
        })),
        ...commonTail,
      }
    : {
        candidate_id: task.id,
        case_id: firstEntry?.case.id ?? null,
        action: firstEntry?.action ?? 'create',
        revision: firstEntry?.case.revision ?? 1,
        ...commonTail,
      };

  if (!isBatch && singlePlanReceipt !== null) receipt.plan = singlePlanReceipt;
  if (runsOut !== null) {
    receipt.runs = runsOut;
    if (diagnostics.length) receipt.diagnostics = diagnostics;
  }
  if (preflightWarnings.length) receipt.warnings = preflightWarnings;
  if (timedOut) receipt.timed_out = true;
  const planProgress = await readPlanProgressSafe(projectId, {
    folder: planFolders[0] ?? firstEntry?.plan_folder_path ?? null,
    sync: runsOut !== null && !timedOut && entries.length <= 50,
    planMod,
    root,
  });
  if (planProgress) receipt.plan_progress = planProgress;

  logInfo('task', isBatch ? 'case.submit_batch' : 'case.submit', {
    project_id: projectId, ms: elapsedMs(started), status: receipt.status,
    meta: isBatch
      ? { case_ids: receipt.case_ids, count: entries.length, run_ids: receipt.run_ids }
      : { case_id: receipt.case_id, action: receipt.action, run_ids: receipt.run_ids },
  });
  return receipt;
}

async function submitKernel(projectId, items, {
  apiRequest = null,
  isBatch = false, planCase = null, updateCaseId = null, updateExpected = false,
  headed = null, waitSeconds = null, allowInProcessFallback = false, deferVerify = false,
  idempotencyKey = null, idempotency_key: snakeIdempotencyKey = null,
  submissionId: explicitSubmissionId = null, submission_id: snakeSubmissionId = null,
  hostSessionId = '', taskSessionId = '',
  runner = null, jobs = null, planMod = null, planExecMod = null, cliMod = null, root = workspace(),
} = {}) {
  const started = performance.now();
  if (isBatch && (!Array.isArray(items) || !items.length)) throw new Error('批量用例输入必须是非空 JSON 数组');
  const rawSubId = String(
    explicitSubmissionId
      ?? snakeSubmissionId
      ?? idempotencyKey
      ?? snakeIdempotencyKey
      ?? items[0]?.submission_id
      ?? items[0]?.idempotency_key
      ?? '',
  ).trim();
  const idempotentCandidateId = rawSubId
    ? candidatePublication.identity(projectId, { kind: 'idempotent_submission', submission_id: rawSubId })
    : null;
  const TRANSPORT_ENVELOPE_KEYS = new Set([
    'project_id', 'binding_id', 'binding_token', 'host_session_id', 'task_session_id',
    'browser_session', 'from_browser_draft', 'idempotency_key', 'submission_id',
    'wait', 'wait_seconds', 'defer_verify', 'headed', 'allow_in_process_fallback',
  ]);
  const stripEnvelope = (entry) => (
    isRecord(entry)
      ? Object.fromEntries(Object.entries(entry).filter(([k]) => !TRANSPORT_ENVELOPE_KEYS.has(k)))
      : entry
  );
  const inputPayloadHash = rawSubId
    ? createHash('sha256').update(stableJson((apiRequest && !isBatch ? [apiRequest] : items).map(stripEnvelope))).digest('hex')
    : null;
  let supersededExisting = false;
  if (idempotentCandidateId) {
    let existingTask = null;
    let resolvedCandidateId = idempotentCandidateId;
    try {
      existingTask = candidatePublication.read(idempotentCandidateId, root);
    } catch { /* No existing idempotent candidate yet; proceed with submission. */ }
    const visitedIds = new Set([idempotentCandidateId]);
    while (
      existingTask?.superseded_by
      && existingTask.superseded_by !== 'discarded'
      && !visitedIds.has(existingTask.superseded_by)
    ) {
      visitedIds.add(existingTask.superseded_by);
      try {
        resolvedCandidateId = existingTask.superseded_by;
        existingTask = candidatePublication.read(resolvedCandidateId, root);
      } catch {
        break;
      }
    }
    if (existingTask?.superseded_by) {
      supersededExisting = true;
    } else if (existingTask && existingTask.project_id === projectId) {
      if (existingTask.source?.payload_hash && existingTask.source.payload_hash !== inputPayloadHash) {
        throw Object.assign(new Error('同一 idempotency_key 已绑定不同提交内容'), { code: 'idempotency_conflict' });
      }
      existingTask = await settleFinishedTaskBatches(existingTask, resolvedCandidateId, root);
      const state = collectExistingPublishedState(existingTask, projectId, root);
      if (state.isPublished) {
        return buildIdempotentTaskReceipt(existingTask, {
          isBatch,
          status: 'published',
          publishedIds: state.publishedList,
          existingIdsList: state.existingIdsList,
          unpublished: state.lastPub?.unpublished ?? {},
          runIds: state.lastRunIds,
        });
      }
      if (deferVerify) {
        return buildIdempotentTaskReceipt(existingTask, {
          isBatch,
          status: 'staged',
          deferredVerify: true,
          publishedIds: [],
          existingIdsList: state.existingIdsList,
        });
      }
      const { entries: reusedEntries, planFolders: reusedFolders } = buildEntriesFromExistingTask(existingTask, {
        isBatch, planCase, runnerMod: runner, root,
      });
      const existingQueued = findInFlightQueuedState(existingTask, root);
      return verifyAndPublish(projectId, existingTask, reusedEntries, reusedFolders, [], {
        isBatch, headed, waitSeconds, allowInProcessFallback,
        reusedExistingTask: true, existingQueued,
        runner, jobs, planMod, cliMod, started, root,
      });
    }
  }
  let loadedPlan = null;
  const ensureLoadedPlan = async () => {
    if (!loadedPlan) loadedPlan = await loadProjectPlanSheet(projectId, { planMod, planExecMod, root });
    return loadedPlan;
  };
  const usedPlanIds = new Set();
  const parsedItems = [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const [title, kind] = validateCaseHeader(item, isBatch ? idx + 1 : null);
    let itemPlan = isBatch ? parseOptionalStr(item, 'plan') : (planCase ?? parseOptionalStr(item, 'plan'));
    const itemUpdate = isBatch ? parseOptionalStr(item, 'update') : (updateCaseId ?? parseOptionalStr(item, 'update'));
    const itemUpdateExp = isBatch ? Boolean(item.update_expected) : Boolean(updateExpected || item.update_expected);
    if (!itemPlan) itemPlan = inferPlanCaseFromSheet((await ensureLoadedPlan()).sheet, item, usedPlanIds);
    if (itemPlan) usedPlanIds.add(itemPlan);
    parsedItems.push([item, title, kind, itemPlan, itemUpdate, itemUpdateExp]);
  }
  assertLoginPrerequisite(projectId, parsedItems, { root });
  // Build the login case first so business cases in the same batch depend on it whatever order they arrived in.
  if (isBatch) parsedItems.sort((a, b) => Number(Boolean(b[0].as_login)) - Number(Boolean(a[0].as_login)));

  const [reservedIds, seenCaseIds, batchActiveIds] = [new Set(), new Set(), new Set()];
  const candidateAuth = { ...projects.auth(projectId, root) };
  const [builtCases, entries, planFolders] = [[], [], []];
  const rawItemsByCaseId = new Map();

  for (const [item, title, kind, itemPlan, itemUpdate, itemUpdateExp] of parsedItems) {
    if (itemPlan) await ensureLoadedPlan();
    const [c, current, planFolderPath, designNote, autoAllocated] = await buildCandidateCase(projectId, item, {
      title, kind, updateCaseId: itemUpdate, updateExpected: itemUpdateExp, planCase: itemPlan,
      reservedIds: isBatch ? reservedIds : null, extraActiveIds: isBatch ? batchActiveIds : null,
      batchAuth: isBatch ? candidateAuth : null, loadedPlan, planMod, planExecMod, runnerMod: runner, hostSessionId, taskSessionId, root,
    });
    if (seenCaseIds.has(c.id)) throw new Error(`批量提交中包含重复的目标用例编号：${c.id}`);
    seenCaseIds.add(c.id);
    batchActiveIds.add(c.id);
    rawItemsByCaseId.set(c.id, item);
    if (item.as_login) candidateAuth[kind === 'ui' ? 'ui_case' : 'api_case'] = c.id;
    const explicitDesignCase = Boolean(
      itemPlan || item.case_id || item.design_id || item.design_binding?.case_id || item.design_binding?.design_id,
    );
    builtCases.push(c);
    entries.push({
      case: c,
      action: current ? 'update' : 'create',
      auto_allocated: Boolean(autoAllocated),
      explicit_design_case: explicitDesignCase,
      plan_case: itemPlan,
      plan_folder_path: planFolderPath,
      design_note: designNote,
    });
  }

  const preflightWarnings = inspectUiCases(projectId, builtCases, { rawItemsByCaseId, root });
  let task;
  let racedExistingTask = null;
  withProjectLock(projectId, () => {
    if (idempotentCandidateId && !supersededExisting) {
      try {
        const concurrent = candidatePublication.read(idempotentCandidateId, root);
        if (concurrent && concurrent.project_id === projectId && !concurrent.superseded_by) {
          racedExistingTask = concurrent;
          task = concurrent;
          return;
        }
      } catch { /* Proceed to stage under project lock. */ }
    }
    const allExistingCases = projects.cases(projectId, { activeOnly: false, root });
    const activeCases = allExistingCases.filter((item) => item?.status !== 'deleted' && item?.active !== false);
    const activeCaseIds = new Set(activeCases.map((item) => item.id));
    const stagedCases = candidatePublication.projectCandidateCases(projectId, root);
    const fingerprintMap = new Map();
    for (const item of [...activeCases, ...stagedCases]) {
      const fp = automationFingerprint(item);
      if (fp && !fingerprintMap.has(fp)) fingerprintMap.set(fp, item);
    }
    const existingIds = new Set([
      ...allExistingCases.map((item) => item.id),
      ...stagedCases.map((item) => item.id),
    ]);
    for (const entry of entries) {
      if (!entry.auto_allocated && entry.case?.id) existingIds.add(entry.case.id);
    }
    for (const entry of entries) {
      if (!entry.auto_allocated) continue;
      const oldId = entry.case.id;
      const fp = automationFingerprint(entry.case);
      const dup = fp ? fingerprintMap.get(fp) : null;
      if (dup?.id && !builtCases.some((bc) => bc !== entry.case && bc.id === dup.id)) {
        remapAllocatedCaseId(entry, builtCases, candidateAuth, oldId, dup.id);
        entry.action = activeCaseIds.has(dup.id) ? 'update' : 'create';
        entry.auto_allocated = false;
        mergeUniqueCovers(entry.case, dup);
        existingIds.add(dup.id);
        continue;
      }
      if (existingIds.has(oldId)) {
        const freshId = allocateCaseId(projectId, entry.case.kind, existingIds, root);
        remapAllocatedCaseId(entry, builtCases, candidateAuth, oldId, freshId);
      } else {
        existingIds.add(oldId);
      }
      if (fp && !fingerprintMap.has(fp)) fingerprintMap.set(fp, entry.case);
    }
    for (const c of builtCases) ensureRequirementRecords(projectId, c, root);
    const submissionId = (rawSubId && !supersededExisting) ? rawSubId : randomUUID().replaceAll('-', '');
    const source = isBatch
      ? {
          kind: 'case_submit_batch',
          case_ids: builtCases.map((c) => c.id),
          submission_id: submissionId,
          ...(inputPayloadHash ? { payload_hash: inputPayloadHash } : {}),
        }
      : {
          kind: 'case_submit', action: entries[0].action, case_id: builtCases[0].id, submission_id: submissionId,
          ...(inputPayloadHash ? { payload_hash: inputPayloadHash } : {}),
          ...(items[0].update_reason ? { update_reason: String(items[0].update_reason).trim() } : {}),
        };
    task = candidatePublication.stage(projectId, builtCases, candidateAuth, source, {
      ...(idempotentCandidateId && !supersededExisting ? { candidateId: idempotentCandidateId } : {}),
      root,
    });
    if (idempotentCandidateId && supersededExisting) {
      candidatePublication.linkSuperseded(idempotentCandidateId, task.id, { root });
    }
  }, root);

  if (racedExistingTask) {
    const settledRace = await settleFinishedTaskBatches(racedExistingTask, idempotentCandidateId, root);
    const raceState = collectExistingPublishedState(settledRace, projectId, root);
    if (raceState.isPublished) {
      return buildIdempotentTaskReceipt(settledRace, {
        isBatch,
        status: 'published',
        publishedIds: raceState.publishedList,
        existingIdsList: raceState.existingIdsList,
        unpublished: raceState.lastPub?.unpublished ?? {},
        runIds: raceState.lastRunIds,
      });
    }
    if (deferVerify) {
      return buildIdempotentTaskReceipt(settledRace, {
        isBatch,
        status: 'staged',
        deferredVerify: true,
        publishedIds: [],
        existingIdsList: raceState.existingIdsList,
      });
    }
    const { entries: raceEntries, planFolders: raceFolders } = buildEntriesFromExistingTask(settledRace, {
      isBatch, planCase, runnerMod: runner, root,
    });
    const existingQueued = findInFlightQueuedState(settledRace, root);
    return verifyAndPublish(projectId, settledRace, raceEntries, raceFolders, [], {
      isBatch, headed, waitSeconds, allowInProcessFallback,
      reusedExistingTask: true, existingQueued,
      runner, jobs, planMod, cliMod, started, root,
    });
  }

  const firstEntry = entries[0];
  const resolvedCaseIds = entries.map((e) => e.case.id);
  if (deferVerify) {
    const tail = {
      run_id: null,
      run_ids: [],
      status: 'staged',
      deferred_verify: true,
      published_ids: [],
      resolved_case_ids: resolvedCaseIds,
      unpublished: {},
    };
    const stagedReceipt = isBatch
      ? {
          candidate_id: task.id,
          case_ids: entries.map((e) => e.case.id),
          cases: entries.map((e) => ({
            case_id: e.case.id, action: e.action, revision: e.case.revision, plan: e.plan_case,
            ...(e.design_note ? { plan_error: e.design_note } : {}),
          })),
          ...tail,
        }
      : { candidate_id: task.id, case_id: firstEntry.case.id, action: firstEntry.action, revision: firstEntry.case.revision, ...tail };
    if (preflightWarnings.length) stagedReceipt.warnings = preflightWarnings;
    logInfo('task', isBatch ? 'case.submit_batch' : 'case.submit', {
      project_id: projectId, ms: elapsedMs(started), status: 'staged',
      meta: isBatch ? { case_ids: stagedReceipt.case_ids, count: entries.length, deferred: true } : { case_id: firstEntry.case.id, action: stagedReceipt.action, deferred: true },
    });
    return stagedReceipt;
  }

  return verifyAndPublish(projectId, task, entries, planFolders, preflightWarnings, {
    isBatch, headed, waitSeconds, allowInProcessFallback,
    runner, jobs, planMod, cliMod, started, root,
  });
}

/** The result a verification left for one case, or null when no run got as far as that case. */
export function replayRow(runIds, caseId, { root = workspace() } = {}) {
  for (const runId of [...(Array.isArray(runIds) ? runIds : [])].reverse()) {
    const row = database.one(
      'SELECT status, category, reason, actual FROM results WHERE run_id = ? AND case_id = ? AND prerequisite = 0 ORDER BY id DESC LIMIT 1',
      [runId, caseId], root,
    );
    if (row) return row;
  }
  return null;
}

async function runPreparedCandidatesInProcess(runIds, { runner = null, root = workspace() } = {}) {
  const runnerMod = runner ?? await import('./runner.mjs');
  if (typeof runnerMod.execute !== 'function') return;
  const prevHeaded = process.env.AUTOSKILL_HEADED;
  process.env.AUTOSKILL_HEADED = '0';
  try {
    for (const rid of runIds) {
      await withWorkspace(root, () => runnerMod.execute(rid)).catch(ignoreHeldRun);
    }
  } finally {
    if (prevHeaded === undefined) delete process.env.AUTOSKILL_HEADED;
    else process.env.AUTOSKILL_HEADED = prevHeaded;
  }
}

export async function verifyPending(projectId, {
  caseIds = null,
  engine = 'playwright', headed = null, waitSeconds = 300, allowInProcessFallback = true,
  runner = null, jobs = null, planMod = null, cliMod = null, root = workspace(),
} = {}) {
  let merged = candidatePublication.mergePending(projectId, { root, caseIds });
  let queued = null;
  let retryIds = null;
  if (!merged) {
    // Nothing newly staged: rejoin a verification cut short by a timeout, or retry cases the environment blocked.
    const resume = candidatePublication.resumable(projectId, { root, caseIds });
    if (!resume) {
      return { verified: 0, candidate_id: null, run_id: null, run_ids: [], status: 'noop', published_ids: [], unpublished: {} };
    }
    merged = { id: resume.task.id, cases: resume.retry_ids.length ? resume.retry_ids : resume.task.cases };
    if (resume.retry_ids.length) retryIds = resume.retry_ids;
    else {
      queued = {
        run_id: resume.run_ids[0] ?? null, run_ids: resume.run_ids,
        publication: resume.task.batches.at(-1).publication ?? {}, worker_status: 'running',
      };
    }
  }
  const directInProcess = Boolean(
    !queued
    && !headed
    && allowInProcessFallback
    && !runner
    && !jobs
    && waitSeconds !== null
    && waitSeconds !== undefined
    && Number(waitSeconds) > 0,
  );
  queued ??= await candidatePublication.queue(merged.id, {
    caseIds: retryIds,
    engine,
    headed: headed === null ? false : headed,
    start: !directInProcess,
    trigger: 'candidate',
    runner,
    jobs,
    planMod,
    root,
  });
  let [pub, runsOut, diagnostics, timedOut] = [queued.publication ?? {}, null, [], false];
  if (waitSeconds !== null && waitSeconds !== undefined && Number(waitSeconds) > 0 && queued.run_ids?.length) {
    if (directInProcess) {
      await runPreparedCandidatesInProcess(queued.run_ids, { runner, root });
    }
    const awaited = await awaitCandidateRuns(queued.run_ids, waitSeconds, {
      workerStatus: queued.worker_status ?? 'running', allowInProcessFallback, runner, cliMod, root,
    });
    [runsOut, diagnostics, timedOut] = [awaited.runs, awaited.diagnostics, awaited.timed_out];
    if (awaited.publication) pub = awaited.publication;
  }
  return {
    verified: merged.cases.length,
    candidate_id: merged.id,
    run_id: queued.run_id ?? null,
    run_ids: [...(queued.run_ids ?? [])],
    status: pub.status ?? 'pending',
    published_ids: [...(pub.published_ids ?? [])],
    unpublished: { ...(pub.unpublished ?? {}) },
    ...(runsOut !== null ? { runs: runsOut } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(timedOut ? { timed_out: true } : {}),
  };
}

export function submitBatch(projectId, payloads, options = {}) {
  return submitKernel(projectId, payloads, { ...options, isBatch: true });
}

export function submit(projectId, payload, { planCase = null, updateCaseId = null, updateExpected = false, ...rest } = {}) {
  if (Array.isArray(payload)) {
    if (planCase || updateCaseId || updateExpected) {
      throw new Error('批量提交 JSON 数组时不能在顶层指定 --plan / --update / --update-expected，请在数组内每条用例对象中分别设置 "plan"、"update" 或 "update_expected"');
    }
    return submitKernel(projectId, payload, { ...rest, isBatch: true });
  }
  return submitKernel(projectId, [payload], { ...rest, isBatch: false, planCase, updateCaseId, updateExpected });
}
