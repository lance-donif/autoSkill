// High-level semantic QA CLI facade hiding low-level Playwright syntax while enforcing design-before-execution.
import * as browserConfig from './browser-config.mjs';
import * as projects from './projects.mjs';
import * as agent from './recorder/agent.mjs';
import * as screenshots from './recorder/screenshots.mjs';
import * as session from './recorder/session.mjs';
import * as ir from './replay/ir.mjs';
import { StepError } from './replay/ui.mjs';
import {
  assertFormalRecordingStart,
  assertFormalRecordingStop,
  assertNoPostHocDesign,
} from './testing/index.mjs';

const BARE_TAGS = new Set([
  'body',
  'html',
  'main',
  'article',
  'form',
  'table',
  'h1',
  'h2',
  'h3',
  'button',
  'input',
  'a',
]);

export function _normalize_target(raw) {
  const val = String(raw ?? '').trim();
  if (!val) throw new session.RecordError('目标不能为空');
  if (/^[@#./[]/.test(val) || val.includes('=') || BARE_TAGS.has(val.toLowerCase())) return val;
  return [...val].some((ch) => ch.charCodeAt(0) > 127) || val.includes(' ') ? `text=${val}` : val;
}

async function qaCall(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof session.RecordError && String(error.message || '').includes('autoskill record start')) {
      throw new session.RecordError(
        String(error.message).replaceAll('autoskill record start', 'autoskill qa start'),
        { code: error.code || 'validation_error', details: error.details || {} },
      );
    }
    throw error;
  }
}

function isWholePageTarget(selector) {
  const trimmed = String(selector ?? '').trim().toLowerCase();
  const unprefixed = trimmed.startsWith('css=') ? trimmed.slice(4).trim() : trimmed;
  if (/^(?:html\s*(?:>\s*)?)?body$|^html$/.test(unprefixed)) return true;
  if (trimmed.startsWith('xpath=')) {
    return /^\/{1,2}(?:html(?:\/body)?|body)$/.test(
      trimmed.slice(6).trim().replace(/\[\s*1\s*\]/g, ''),
    );
  }
  return false;
}

function resolveStartPlanBinding(projectId, requestedPlan, sheet) {
  let selectedPlan = requestedPlan;
  if (!selectedPlan && sheet?.project === projectId && Array.isArray(sheet.cases) && sheet.cases.length > 0) {
    const nextRow = sheet.cases.find(
      (row) => !row.status || row.status === '未执行' || row.status === 'NotRun',
    );
    if (nextRow) {
      selectedPlan = nextRow.id;
    } else if (sheet.cases.length === 1) {
      selectedPlan = sheet.cases[0].id;
    } else {
      const available = sheet.cases.map((row) => row.id).join(', ');
      throw new session.RecordError(
        `当前会话 ${sheet.cases.length} 条正式用例均已执行（${available}），重跑请执行 autoskill qa start ${projectId} --plan <用例编号>`,
      );
    }
  }
  try {
    assertFormalRecordingStart({
      projectId,
      planCase: selectedPlan,
      sheet,
    });
  } catch (err) {
    throw new session.RecordError(err.message, { code: err.code || 'DESIGN_GATE_FAILED' });
  }
  return selectedPlan;
}

export async function start(projectId, opts = {}) {
  let sheet = null;
  try {
    sheet = (opts.planMod ?? (await import('./plan.mjs'))).show({
      recording: true,
      projectId,
    });
  } catch {
    sheet = null;
  }
  const selectedPlan = resolveStartPlanBinding(
    projectId,
    opts.planCase ?? opts.plan_case ?? null,
    sheet,
  );
  const config = projects.config(projectId);
  const activeEnv = projects.environment_of(config) || {};
  const login =
    !(opts.noLogin || opts.no_login)
    && Boolean(activeEnv.login_required ?? config.login_required ?? true);
  const res = await session.start(projectId, {
    login,
    planCase: selectedPlan,
    explicitHeaded: Boolean(opts.explicitHeaded || opts.explicit_headed),
    planMod: opts.planMod ?? null,
  });
  const binfo = browserConfig.browserInfo();
  res.settings_synced = {
    environment: activeEnv.id || 'default',
    base_url: activeEnv.base_url || config.base_url || projects.meta(projectId).start_url || '',
    insecure_tls: ir.ignore_https_errors(config),
    login_enabled: login,
    headed: browserConfig.headed(),
    browser_mode: binfo.mode,
    browser_using: binfo.using,
    viewport: browserConfig.headed() ? 'maximized' : '1920x1080',
  };
  return res;
}

export function find(terms) {
  return qaCall(() => session.browser(['links', ...terms], { includeSnapshot: false }));
}

export function probe(terms) {
  return qaCall(() => session.browser(['probe', ...terms], { includeSnapshot: false }));
}

export function batch(steps, { includeSnapshot = false, delta = false } = {}) {
  return qaCall(() => session.browserBatch(steps, { includeSnapshot, delta }));
}

export function act(opts = {}) {
  const { click = null, fill = null, value = null, press = null } = opts;
  const resolvedOpen = opts.openUrl ?? opts.open_url ?? null;
  const snap = Boolean(opts.includeSnapshot || opts.include_snapshot);
  if ([click, fill, press, resolvedOpen].filter((item) => item !== null && item !== undefined).length !== 1) {
    throw new session.RecordError('qa act 每次只接受一个动作：--click、--fill、--press 或 --open');
  }
  if (click !== null && click !== undefined) {
    return qaCall(() => session.browser(['click', _normalize_target(click)], { includeSnapshot: snap }));
  }
  if (fill !== null && fill !== undefined) {
    if (value === null || value === undefined) {
      throw new session.RecordError('qa act --fill 需要配合 --value 使用');
    }
    return qaCall(() =>
      session.browser(['fill', _normalize_target(fill), value], { includeSnapshot: snap }),
    );
  }
  if (press !== null && press !== undefined) {
    return qaCall(() => session.browser(['press', String(press).trim()], { includeSnapshot: snap }));
  }
  return qaCall(() => session.browser(['open', resolvedOpen || ''], { includeSnapshot: snap }));
}

async function captureVerifiedScreenshot(shotTarget) {
  try {
    await session.browser(['scrollintoview', shotTarget], { includeSnapshot: false });
  } catch (error) {
    if (
      !(error instanceof session.RecordError)
      && !(error instanceof agent.AgentError)
      && !(error instanceof StepError)
    ) {
      throw error;
    }
  }
  const shot = await session.browser(['screenshot', shotTarget], { includeSnapshot: false });
  const proof = shot.result ?? shot;
  if (!proof?.path) throw new session.RecordError('浏览器未返回截图证据');
  const verified = {};
  for (const key of ['path', 'width', 'height', 'scale', 'element_box', 'doc']) {
    if (Object.hasOwn(proof, key)) verified[key] = proof[key];
  }
  const size = proof.size ?? 0;
  if (proof.reference) session.retainScreenshot(shotTarget, proof);
  return {
    screenshot: proof,
    screenshot_verified: { ...verified, target: shotTarget, bytes: size, non_empty: size > 0 },
  };
}

export async function verify({ contains, target = 'body', screenshot = null } = {}) {
  const resolvedTarget = target ? _normalize_target(target) : 'body';
  const shotTarget = screenshot !== null && screenshot !== undefined ? _normalize_target(screenshot) : null;
  if (shotTarget && isWholePageTarget(shotTarget)) {
    throw new session.RecordError(
      '截图目标不能是 body 或 html 整页容器；请传入具体图表或业务元素选择器（可参考 qa probe 返回的 diagram_selectors）',
      { code: 'screenshot_whole_page_selector', details: { target: shotTarget } },
    );
  }
  if (shotTarget && screenshots.target([shotTarget])[0] === null) {
    throw new session.RecordError('截图需要元素选择器，请用 css= 指定目标');
  }
  const phrases = typeof contains === 'string' ? [contains] : [...(contains || [])];
  const recBefore = shotTarget ? session.current(false) : null;
  const checks = [];
  let outcome = { passed: true };
  try {
    for (const phrase of phrases) {
      outcome = await qaCall(() => session.check('contains', resolvedTarget, phrase));
      checks.push({ phrase, passed: Boolean(outcome.passed) });
      if (!outcome.passed) break;
    }
    outcome.checks = checks;
    if (shotTarget && outcome.passed) {
      Object.assign(outcome, await captureVerifiedScreenshot(shotTarget));
    }
  } catch (error) {
    if (recBefore !== null) session.rollbackVerification(recBefore);
    throw error;
  }
  return outcome;
}

export async function finish(opts = {}) {
  if (opts.design !== undefined && opts.design !== null) {
    try {
      assertNoPostHocDesign(opts.design);
    } catch (err) {
      throw new session.RecordError(err.message, { code: err.code || 'POST_HOC_DESIGN_FORBIDDEN' });
    }
  }
  const { title, module = '', category = '', headed = null, wait = false } = opts;
  const cur = session.current(false);
  if (cur) {
    try {
      assertFormalRecordingStop({
        rec: cur,
        planCase: opts.planCase ?? opts.plan_case ?? null,
      });
    } catch (err) {
      throw new session.RecordError(err.message, { code: err.code || 'DESIGN_GATE_FAILED' });
    }
  }
  const replayHeaded =
    headed !== null && headed !== undefined
      ? Boolean(headed)
      : Boolean(cur?.explicit_headed || process.env.AUTOSKILL_HEADED === '1');
  const summary = await qaCall(() =>
    session.stop(title, {
      design: opts.design,
      module,
      category,
      planCase: opts.planCase ?? opts.plan_case ?? null,
      replayHeaded,
    }),
  );
  if (wait && summary.run_ids?.length) {
    const cli = await import('./cli.mjs');
    await cli.settleRuns(summary, typeof wait === 'number' ? wait : 180, {
      assignAll: true,
      ensureReport: true,
    });
    summary.run_status = summary.runs[summary.runs.length - 1];
  }
  return summary;
}
