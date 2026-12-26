// UI replay, login-probe, modal dismissal, and variable extraction helpers for Session.

import { textOrEmpty } from './core/text.mts';
import * as executionInputs from './execution-inputs.mts';
import {
  DETECT_RELOGIN_GUARD_FN,
  resolveEffectivePageGuards,
  type PageGuardApplied,
} from './page-guards.mts';
import * as ir from './replay/ir.mts';
import type { UiAutomation, UiCase, UiDriver } from './replay/ui-locator.mts';
import * as ui from './replay/ui.mts';
import { blocked } from './runner-lifecycle.mts';
import {
  flowStartsWithAction,
  isRedirectedToLoginUrl,
  type UiWriteAndAuthMonitor,
} from './runner-planning.mts';
import {
  asRecord,
  type JsonRecord,
  type RunnerAuthScope,
  type RunnerActionStep,
  type RunnerAutomation,
  type RunnerCase,
  type RunnerConfig,
  type RunnerDriver,
  type RunnerOutcome,
} from './runner-types.mts';

export const runUiCase = ui.runCase as unknown as (
  driver: UiDriver,
  caseObj: UiCase,
  config: RunnerConfig,
  evidenceFolder: string,
  screenshotName: string,
  options: JsonRecord,
) => Promise<RunnerOutcome>;

export const checkUiStep = ui.check as unknown as (
  driver: UiDriver,
  step: RunnerActionStep,
  timeoutSeconds: number,
) => Promise<JsonRecord>;

export const dismissPostLoginModals = ui.dismissPostLoginModals as unknown as (
  driver: UiDriver,
  options: { skipFlow?: UiAutomation | RunnerAutomation | null },
) => Promise<void>;

export type ExtractUiVariablesResult =
  | { ok: true; values: JsonRecord }
  | { ok: false; outcome: RunnerOutcome };

export async function extractUiVariables(
  driver: RunnerDriver | null,
  caseObj: RunnerCase,
): Promise<ExtractUiVariablesResult> {
  const values: JsonRecord = Object.create(null) as JsonRecord;
  for (const [name, selector] of Object.entries(caseObj.extensions?.extract ?? {})) {
    if (!driver) return { ok: false, outcome: blocked('浏览器未启动', 'environment') };
    const loc = { by: 'css', value: ui._require_resolved(ir.expand(selector)) };
    if (await driver.count(loc) !== 1) return { ok: false, outcome: blocked('提取目标不唯一或不存在：' + name, 'missing_variable') };
    const value = textOrEmpty(await driver.read(loc, 'text')).trim();
    if (!value) return { ok: false, outcome: blocked('页面没有返回：' + name, 'missing_variable') };
    values[name] = value;
  }
  return { ok: true, values };
}

export async function hasVisibleLoginInput(
  driver: RunnerDriver | null,
  loginCase: RunnerCase | null | undefined,
): Promise<boolean> {
  if (!driver) return false;
  try {
    const pwdLoc = { by: 'css', value: 'input[type="password"]' };
    if ((await driver.count(pwdLoc)) > 0 && await driver.read(pwdLoc, 'visible')) {
      return true;
    }
  } catch {
    // Fall through to login case fill locators.
  }
  const actions = loginCase?.extensions?.automation?.actions ?? [];
  const fillStep = actions.find((s) => (s?.action === 'fill' || s?.action === 'type') && ir.locators(s).length > 0);
  if (!fillStep) return false;
  try {
    for (const rawLoc of ir.locators(fillStep)) {
      const resolved = ui._require_resolved(ir.expand(rawLoc));
      if ((await driver.count(resolved)) > 0 && await driver.read(resolved, 'visible')) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function isReloginGuardApplied(value: unknown): value is PageGuardApplied {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return rec.kind === 'page_guard_relogin'
    && typeof rec.guard_id === 'string' && rec.guard_id.length > 0
    && typeof rec.label === 'string'
    && typeof rec.action === 'string'
    && rec.phase === 'session_check'
    && typeof rec.url === 'string'
    && (rec.matched_text === undefined || typeof rec.matched_text === 'string');
}

export async function detectUiReloginGuard(
  driver: RunnerDriver | null,
  config: RunnerConfig | null | undefined,
): Promise<PageGuardApplied | null> {
  const rules = resolveEffectivePageGuards(config).filter((rule) => rule.kind === 'relogin');
  if (!rules.length) return null;
  const page = driver?.page as { evaluate?: unknown } | null | undefined;
  if (!page || typeof page.evaluate !== 'function') return null;
  const url = String(await Promise.resolve().then(() => driver?.url?.() ?? '').catch(() => ''));
  try {
    const raw = await (page.evaluate as (fn: unknown, arg?: unknown) => Promise<unknown>)(
      DETECT_RELOGIN_GUARD_FN,
      { rules, url },
    );
    return isReloginGuardApplied(raw) ? raw : null;
  } catch {
    return null;
  }
}

export async function checkUiSessionExpired(
  driver: RunnerDriver | null,
  caseObj: RunnerCase,
  loginCase: RunnerCase | null | undefined,
  monitor: UiWriteAndAuthMonitor,
  config: RunnerConfig | null = null,
): Promise<boolean> {
  if (monitor.sawAuthFailure()) return true;
  const curUrl = await Promise.resolve().then(() => driver?.url?.() ?? '').catch(() => '');
  if (isRedirectedToLoginUrl(curUrl, loginCase, caseObj)) return true;
  if (await hasVisibleLoginInput(driver, loginCase)) return true;
  if (config) return Boolean(await detectUiReloginGuard(driver, config));
  return false;
}

export async function dismissLoginTailModals(
  driver: RunnerDriver,
  tail: RunnerActionStep[],
  { skipFlow = null }: { skipFlow?: RunnerAutomation | null } = {},
): Promise<void> {
  if (Array.isArray(tail) && tail.length && !flowStartsWithAction(skipFlow, tail)) {
    for (const step of tail) {
      for (const loc of ir.locators(step)) {
        try {
          const resolved = ui._require_resolved(ir.expand(loc)) as JsonRecord;
          const scoped = Object.hasOwn(step, 'context')
            ? { ...resolved, context: ui._require_resolved(ir.expand(step.context)) }
            : resolved;
          const nth = typeof scoped.nth === 'number' ? scoped.nth : 0;
          if ((await driver.count(scoped)) > nth && await driver.read(scoped, 'visible')) {
            await driver.act(scoped, 'click', null);
            break;
          }
        } catch {
          // Best-effort dismissal of optional post-login modal on cached probe.
        }
      }
    }
  }
  await dismissPostLoginModals(driver as unknown as UiDriver, { skipFlow });
}

export async function isCandidateLocatorReady(
  driver: RunnerDriver,
  item: JsonRecord,
  ctx: unknown,
  actionName: string | undefined,
): Promise<boolean> {
  const hasCtx = Array.isArray(ctx) ? ctx.length > 0 : Boolean(ctx);
  const loc = hasCtx && !item.context ? { ...item, context: ctx } : item;
  const nth = typeof loc.nth === 'number' ? loc.nth : 0;
  try {
    if ((await driver.count(loc)) <= nth) return false;
    return actionName === 'wait_hidden' || Boolean(await driver.read(loc, 'visible'));
  } catch {
    return false;
  }
}

export async function firstStepReadyOnLivePage(
  driver: RunnerDriver,
  flow: RunnerAutomation | null | undefined,
): Promise<boolean> {
  const first = flow?.actions?.[0] || flow?.assertions?.[0] || null;
  if (!first) return true;
  if (first.action === 'navigate' || first.action === 'dialog') return false;
  const rawLocs = ir.locators(first);
  if (!rawLocs.length) return true;
  let expanded: JsonRecord[];
  let ctx: unknown = null;
  try {
    expanded = ui._require_resolved(ir.expand(rawLocs)) as JsonRecord[];
    if (Object.hasOwn(first, 'context')) ctx = ui._require_resolved(ir.expand(first.context));
  } catch {
    return false;
  }
  for (const item of expanded) {
    if (await isCandidateLocatorReady(driver, item, ctx, first.action)) return true;
  }
  return false;
}

export function asUiCase(caseObj: RunnerCase): UiCase {
  return caseObj as unknown as UiCase;
}

export interface UiSessionProbeHost {
  config: RunnerConfig;
  sessionScope: RunnerAuthScope;
  _postLoginLive: { url: string; scopeKey: string } | null;
  absolute: (url: string) => string;
  _targetUrl: (automation: RunnerAutomation | null | undefined) => string | null;
  _resetDriver: (driver: RunnerDriver, state: unknown, automation?: RunnerAutomation | null) => Promise<void>;
  _loginProbeUrl: (caseOrAutomation: RunnerCase | RunnerAutomation | null | undefined, targetStartUrl?: string) => string;
  attempt: (
    caseObj: RunnerCase,
    kind: string,
    invoke: (attemptId: string) => Promise<RunnerOutcome> | RunnerOutcome,
  ) => Promise<RunnerOutcome>;
}

export async function verifyCommittedUiWrite(
  host: UiSessionProbeHost,
  driver: RunnerDriver | null,
  caseObj: RunnerCase,
  state: unknown,
): Promise<RunnerOutcome> {
  if (!driver) return blocked('浏览器未启动', 'environment');
  const automation = caseObj.extensions?.automation ?? {};
  await host._resetDriver(driver, state, automation);
  return host.attempt(caseObj, 'relogin_retry', async () => {
    const targetUrl = host._targetUrl(automation);
    executionInputs.markTargetStarted();
    await driver.goto(targetUrl);
    const rows = [];
    for (const step of automation.assertions ?? []) {
      rows.push(await checkUiStep(driver as unknown as UiDriver, step, Number(host.config.timeout_seconds ?? 10)));
    }
    if (rows.length === 0) {
      return {
        status: 'Blocked',
        category: 'unverified',
        reason: '重登恢复后缺少可独立校验的断言，未重复提交已成功写操作',
        actual: '重登后缺少断言，无法确认已提交写操作结果',
        steps: [{ index: 0, text: `打开 ${String(targetUrl ?? '')}`, status: 'done', ms: 0 }],
        assertions: rows,
        duration_ms: 0,
        relogin: true,
        write_deduplicated: true,
      };
    }
    const passed = rows.every((r) => Boolean(asRecord(r).passed));
    return {
      status: passed ? 'Pass' : 'Fail',
      category: passed ? '' : 'assertion_failed',
      reason: passed ? '' : '重登恢复后断言未通过（未重复提交已成功写操作）',
      actual: '重登后仅校验已提交写操作结果',
      steps: [{ index: 0, text: `打开 ${String(targetUrl ?? '')}`, status: 'done', ms: 0 }],
      assertions: rows,
      duration_ms: 0,
      relogin: true,
      write_deduplicated: true,
    };
  });
}

export async function probeSavedUiLogin(
  host: UiSessionProbeHost,
  driver: RunnerDriver,
  caseObj: RunnerCase,
  state: unknown,
  probes: RunnerActionStep[],
  tail: RunnerActionStep[],
  scope: RunnerAuthScope | null,
): Promise<RunnerOutcome | null> {
  const probeUrl = host.absolute(host._loginProbeUrl(caseObj));
  await host._resetDriver(driver, state, caseObj.extensions?.automation ?? null);
  const probeTimeout = Math.min(Number(host.config?.timeout_seconds ?? 10) || 10, 10);
  const trial = await host.attempt(caseObj, 'login_probe', async () => {
    await driver.goto(probeUrl);
    const rows = [];
    for (const step of probes) {
      rows.push(await checkUiStep(driver as unknown as UiDriver, step, probeTimeout));
    }
    const passed = rows.every((r) => Boolean(asRecord(r).passed));
    if (passed && tail.length) await dismissLoginTailModals(driver, tail);
    return {
      status: passed ? 'Pass' : 'Fail',
      actual: '检查已保存的登录态',
      reason: '',
      category: '',
      assertions: rows,
      duration_ms: 0,
      reused: true,
    };
  });
  if (trial.status !== 'Pass') return null;
  host._postLoginLive = {
    url: await Promise.resolve().then(() => driver.url?.() ?? '').catch(() => ''),
    scopeKey: JSON.stringify(scope ?? host.sessionScope),
  };
  return trial;
}

export async function checkStillSignedIn(
  host: UiSessionProbeHost,
  driver: RunnerDriver | null,
  savedUi: unknown,
  login: RunnerCase,
  targetStartUrl = '',
): Promise<boolean> {
  const automation = login.extensions?.automation ?? {};
  const probeUrl = host._loginProbeUrl(login, targetStartUrl);
  const res = await host.attempt(login, 'login_probe', async () => {
    if (!driver) return blocked('浏览器未启动', 'environment');
    await host._resetDriver(driver, savedUi, automation);
    await driver.goto(host.absolute(probeUrl));
    const rows = [];
    const probeTimeout = Math.min(Number(host.config?.timeout_seconds ?? 10) || 10, 10);
    for (const step of automation.assertions ?? []) {
      rows.push(await checkUiStep(driver as unknown as UiDriver, step, probeTimeout));
    }
    return {
      status: rows.length && rows.every((r) => Boolean(asRecord(r).passed)) ? 'Pass' : 'Fail',
      assertions: rows,
      reused: true,
    };
  });
  return res.status === 'Pass';
}
