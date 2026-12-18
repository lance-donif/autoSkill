import { fromBrowserLoopbackUrl } from './browser-config.mjs';
// Per-session single-track draft recorder and physical execution gate for raw browser actions.
import { createHash, randomUUID } from 'node:crypto';
import { withNamedLock } from './locking.mjs';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isRecord } from './files.mjs';
import { routeKey } from './observed-testids.mjs';
import { workspace } from './paths.mjs';
import * as candidatePublication from './candidate-publication.mjs';
import * as projects from './projects.mjs';
import { compactReplaySteps, mergeDeltaRefs, parseSnapshotArgs, RecordError, sameOriginOrHttpsUpgrade } from './recorder/session.mjs';
import * as secrets from './secrets.mjs';
import * as testScope from './test-scope.mjs';
import {
  assertFormalRecordingStart,
  assertNoExploratoryPackaging,
  classifyAction,
  EXECUTION_MODES,
  EXPLORATION_ACTIONS,
  getLifecycle,
} from './testing/index.mjs';

const SAFE_SESSION = /[^A-Za-z0-9._-]/g;
const REF_TOKEN_RE = /^@?((?:f\d+)?e\d+)$/i;
const EXPOSED_REF_RE = /\[[^\]]*?\bref=((?:f\d+)?e\d+)\b[^\]]*\]/gi;
const TARGETED_NO_VAL = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck']);
const TARGETED_WITH_VAL = new Set(['fill', 'type', 'select']);
const PREFIX_LOCATORS = new Set(['testid', 'text', 'label', 'placeholder', 'xpath', 'css']);
const ROLE_SHORTHANDS = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog',
  'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);

const normRefRole = (entry) => String(entry?.role ?? '').trim();
const normRefName = (entry) => String(entry?.name ?? '');

function urlOriginPath(rawUrl) {
  const text = fromBrowserLoopbackUrl(typeof rawUrl === 'string' ? rawUrl.trim() : '');
  if (!/^https?:\/\//i.test(text)) return '';
  try {
    const parsed = new URL(text);
    const pathname = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return '';
  }
}

function normalizeSavedRefs(rawRefs) {
  if (!isRecord(rawRefs)) return {};
  const counts = new Map();
  const seen = new Map();
  const entries = Object.entries(rawRefs).filter(([, item]) => isRecord(item) && typeof item.role === 'string' && item.role);
  for (const [, item] of entries) {
    const key = `${item.role}\0${String(item.name ?? '')}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const normalized = {};
  for (const [id, item] of entries) {
    const name = typeof item.name === 'string' ? item.name : '';
    const key = `${item.role}\0${name}`;
    const idx = seen.get(key) ?? 0;
    seen.set(key, idx + 1);
    normalized[String(id).replace(/^@/, '')] = {
      ...item,
      role: item.role,
      name,
      ...(counts.get(key) > 1 ? { nth: idx } : {}),
    };
  }
  return normalized;
}

function parseRoleValue(value) {
  const trimmed = String(value || '').trim();
  const bracket = /^([A-Za-z][A-Za-z0-9_-]*)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*?))(?:\s+[is])?\s*\](?:\[.*\])?$/i.exec(trimmed);
  if (bracket) {
    const role = bracket[1].trim();
    const name = (bracket[2] ?? bracket[3] ?? bracket[4] ?? '').trim();
    return role ? { by: 'role', role, ...(name ? { name } : {}) } : null;
  }
  const colon = value.indexOf(':');
  const role = (colon === -1 ? value : value.slice(0, colon)).trim();
  const name = colon === -1 ? '' : value.slice(colon + 1);
  return role ? { by: 'role', role, ...(name ? { name } : {}) } : null;
}

function parseExplicitTarget(text) {
  const eq = text.indexOf('=');
  if (eq !== -1) {
    const kind = text.slice(0, eq);
    const value = text.slice(eq + 1);
    if (PREFIX_LOCATORS.has(kind) && value) return { locators: [{ by: kind, value }] };
    if (ROLE_SHORTHANDS.has(kind) && value) return { locators: [{ by: 'role', role: kind, name: value }] };
    if (kind === 'role' && value) {
      const loc = parseRoleValue(value);
      if (loc) return { locators: [loc] };
    }
  }
  if (text.startsWith('//') || text.startsWith('.//')) return { locators: [{ by: 'xpath', value: text }] };
  return { locators: [{ by: 'css', value: text }] };
}

const ALWAYS_WRITE_OPS = new Set(['drag', 'fill', 'type', 'select', 'check', 'uncheck', 'upload', 'captcha', 'dialog']);
const NON_BLOCKER_PATTERNS = /Unknown command:|Unknown ref|covered by|intercepts pointer events|Illegal return statement|已失效|找不到|不是有效元素选择器/i;
const LAUNCH_BLOCKER_PATTERNS = /crashpad|openprocess|failed to launch|chrome exited|browser process|target closed|browser has been closed|browser disconnected|os error 5|access is denied|拒绝访问|当前进程受限|没有找到随包|没有找到.*chrome|图形界面|桌面显示|DISPLAY|WAYLAND_DISPLAY/i;
const NETWORK_BLOCKER_PATTERNS = /chrome-error:|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SSL_|ERR_CERT_|ERR_HTTP_RESPONSE_CODE_FAILURE|\bHTTP\s+5\d\d\b|\b50[0234]\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i;
const AUTH_401_403_PATTERNS = /\bHTTP\s+40[13]\b|\b401\s+Unauthorized\b|\b403\s+Forbidden\b/i;

const safeSessionKey = (session) => String(session || '').replace(SAFE_SESSION, '_') || 'default';
const draftsDir = (root = workspace()) => join(root, '.local', 'browser-drafts');
const draftFile = (session, root = workspace()) => join(draftsDir(root), `${safeSessionKey(session)}.json`);

export function hasDraft(session, { root = workspace() } = {}) {
  return Boolean(session) && existsSync(draftFile(session, root));
}

function hydrateDraft(session, data = null) {
  const rec = isRecord(data) ? data : {};
  const rawSteps = Array.isArray(rec.steps) ? rec.steps : (Array.isArray(rec.actions) ? rec.actions : []);
  const steps = [...rawSteps];
  const blocker = isRecord(rec.blocker)
    ? rec.blocker
    : (typeof rec.blocker === 'string' && rec.blocker ? { category: 'environment', reason: rec.blocker } : null);
  return {
    turn: rec.turn ?? null,
    session: typeof rec.session === 'string' && rec.session ? rec.session : String(session || ''),
    host_session_id: typeof rec.host_session_id === 'string' ? rec.host_session_id : '',
    task_session_id: typeof rec.task_session_id === 'string' ? rec.task_session_id : '',
    agent_id: typeof rec.agent_id === 'string' ? rec.agent_id : '',
    binding_id: typeof rec.binding_id === 'string' ? rec.binding_id : '',
    project_id: typeof rec.project_id === 'string' ? rec.project_id : '',
    mode: rec.mode === EXECUTION_MODES.EXECUTE ? EXECUTION_MODES.EXECUTE : (rec.mode === EXECUTION_MODES.EXPLORE ? EXECUTION_MODES.EXPLORE : ''),
    design_id: typeof rec.design_id === 'string' ? rec.design_id : '',
    scenario_id: typeof rec.scenario_id === 'string' ? rec.scenario_id : '',
    design_hash: typeof rec.design_hash === 'string' ? rec.design_hash : '',
    start_url: typeof rec.start_url === 'string' ? rec.start_url : '',
    last_url: typeof rec.last_url === 'string' ? rec.last_url : '',
    start_url_inherited: Boolean(rec.start_url_inherited),
    steps,
    actions: steps,
    step_count: steps.length,
    refs: isRecord(rec.refs) ? { ...rec.refs } : {},
    snapshot_rev: Number.isInteger(rec.snapshot_rev) && rec.snapshot_rev >= 0 ? rec.snapshot_rev : 0,
    exposed_rev: Number.isInteger(rec.exposed_rev) && rec.exposed_rev >= 0 ? rec.exposed_rev : 0,
    exposed_refs: isRecord(rec.exposed_refs) ? { ...rec.exposed_refs } : {},
    context: Array.isArray(rec.context) ? [...rec.context] : [],
    active_frames: Array.isArray(rec.active_frames) ? rec.active_frames.filter(isRecord) : [],
    secrets: Array.isArray(rec.secrets) ? [...rec.secrets] : [],
    write_ops: Number.isInteger(rec.write_ops) && rec.write_ops > 0 ? rec.write_ops : 0,
    login_draft: isRecord(rec.login_draft) && Array.isArray(rec.login_draft.steps) && rec.login_draft.steps.length > 0
      ? {
        start_url: typeof rec.login_draft.start_url === 'string' ? rec.login_draft.start_url : '',
        landed_url: typeof rec.login_draft.landed_url === 'string' ? rec.login_draft.landed_url : '',
        steps: [...rec.login_draft.steps],
      }
      : null,
    blocker,
    builtins: isRecord(rec.builtins) ? { ...rec.builtins } : null,
    token_values: isRecord(rec.token_values) ? { ...rec.token_values } : {},
    chain: Array.isArray(rec.chain) ? rec.chain.filter(isRecord) : [],
    path: isRecord(rec.path) && typeof rec.path.case_id === 'string' && rec.path.case_id ? { ...rec.path } : null,
    entry: isRecord(rec.entry) && typeof rec.entry.route === 'string' && Array.isArray(rec.entry.actions)
      ? {
        route: rec.entry.route,
        actions: rec.entry.actions.filter(isRecord),
        ...(typeof rec.entry.frame_selector === 'string' && rec.entry.frame_selector ? { frame_selector: rec.entry.frame_selector } : {}),
        ...(typeof rec.entry.start_url === 'string' && rec.entry.start_url ? { start_url: rec.entry.start_url } : {}),
      }
      : null,
    start_url_explicit: Boolean(rec.start_url_explicit),
    env_failures: Number.isInteger(rec.env_failures) && rec.env_failures > 0 ? rec.env_failures : 0,
    unreported: Number.isInteger(rec.unreported) && rec.unreported > 0 ? rec.unreported : 0,
    updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : '',
  };
}

const TEMPLATE_SKIP_KEYS = new Set(['action', 'assertion', 'by', 'role', 'key', 'key_target', 'recording_result', 'oracle', 'url', 'frame_url', 'files', 'response', 'mode', 'attribute']);

function sameFrameSegment(a, b) {
  if (!isRecord(a) || !isRecord(b)) return false;
  const urlA = typeof a.frame_url === 'string' ? a.frame_url.trim() : '';
  const urlB = typeof b.frame_url === 'string' ? b.frame_url.trim() : '';
  if (urlA && urlB) return urlA === urlB;
  const valA = Array.isArray(a.locators) && a.locators[0]?.value ? String(a.locators[0].value) : '';
  const valB = Array.isArray(b.locators) && b.locators[0]?.value ? String(b.locators[0].value) : '';
  return Boolean(valA && valB && valA === valB);
}

// Emit explicit frame_enter / frame_exit steps when transitioning between frame scopes, returning only non-frame context.
function syncActiveFrames(current, fullContext) {
  const ctx = Array.isArray(fullContext) ? fullContext.filter(isRecord) : [];
  const nextFrames = ctx
    .filter((seg) => seg.kind === 'frame')
    .map((seg) => ({
      locators: structuredClone(Array.isArray(seg.locators) ? seg.locators : []),
      ...(typeof seg.frame_url === 'string' && seg.frame_url ? { frame_url: seg.frame_url } : {}),
    }));
  const nonFrameContext = ctx.filter((seg) => seg.kind !== 'frame');
  const active = Array.isArray(current.active_frames) ? current.active_frames : [];

  let common = 0;
  while (common < active.length && common < nextFrames.length && sameFrameSegment(active[common], nextFrames[common])) {
    common += 1;
  }

  if (common < active.length) {
    current.steps.push({ action: 'frame_exit', to: 'top' });
    for (const seg of nextFrames) {
      current.steps.push({
        action: 'frame_enter',
        locators: structuredClone(seg.locators),
        ...(seg.frame_url ? { frame_url: seg.frame_url } : {}),
      });
    }
  } else if (common < nextFrames.length) {
    for (let i = common; i < nextFrames.length; i += 1) {
      const seg = nextFrames[i];
      current.steps.push({
        action: 'frame_enter',
        locators: structuredClone(seg.locators),
        ...(seg.frame_url ? { frame_url: seg.frame_url } : {}),
      });
    }
  }

  current.active_frames = nextFrames;
  return nonFrameContext;
}

// Store the live value of a builtin token back as its token so the step re-randomizes on replay.
function templatizeStep(step, tokenValues) {
  const pairs = Object.entries(isRecord(tokenValues) ? tokenValues : {})
    .filter(([token, live]) => typeof live === 'string' && live.length >= 6 && /^\{\{[A-Za-z_][A-Za-z0-9_:]*\}\}$/.test(token))
    .sort((a, b) => b[1].length - a[1].length);
  if (!pairs.length) return step;
  // A page that cuts a generated name short shows only the start of the value, then an ellipsis.
  const heads = pairs.filter(([token]) => /^\{\{(?:random|timestamp|timestamp_ms|uuid)\}\}$/.test(token));
  const cutShort = (text) => {
    let out = text;
    for (const [token, live] of heads) {
      for (let size = live.length - 1; size >= 3; size -= 1) {
        const shown = live.slice(0, size);
        const head = `${token.slice(0, -2)}_head:${size}}}`;
        const before = out;
        out = out.split(`${shown}...`).join(`${head}...`).split(`${shown}…`).join(`${head}…`);
        if (out !== before) break;
      }
    }
    return out;
  };
  const visit = (value, key = '') => {
    if (TEMPLATE_SKIP_KEYS.has(key)) return value;
    if (typeof value === 'string') return cutShort(pairs.reduce((text, [token, live]) => text.split(live).join(token), value));
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child, name)]));
    return value;
  };
  return visit(step);
}

export function looksLikeLoginDraft(draft) {
  if (!draft || !Array.isArray(draft.steps) || draft.steps.length === 0) return false;
  if (/login|signin|sign-in|auth|passport|sso/i.test(String(draft.start_url || ''))) return true;
  return draft.steps.some((step) => isRecord(step) && (
    step.action === 'captcha'
    || (['fill', 'type'].includes(step.action)
      && Array.isArray(step.locators)
      && step.locators.some((loc) => /pass|pwd|密码|口令/i.test(`${loc?.value || ''} ${loc?.name || ''}`)))
  ));
}

export function readDraft(session, { root = workspace() } = {}) {
  const file = draftFile(session, root);
  if (!existsSync(file)) return hydrateDraft(session);
  try { return hydrateDraft(session, JSON.parse(readFileSync(file, 'utf8'))); } catch { return hydrateDraft(session); }
}

const EMPTY_CASE_CONTEXT = { mode: '', design_id: '', scenario_id: '', design_hash: '' };

export function clearDraft(session, {
  keepContext = false,
  explicitRestart = false,
  clearPrefix = false,
  projectId = '',
  root = workspace(),
} = {}) {
  if (keepContext) {
    return withNamedLock('browser-draft', safeSessionKey(session), () => {
      const current = readDraft(session, { root });
      const nextStart = current.last_url || current.start_url || '';
      const preservedLogin = looksLikeLoginDraft(current)
        ? {
          start_url: current.start_url || '',
          landed_url: current.last_url || nextStart,
          steps: [...current.steps],
        }
        : current.login_draft;
      const wipePrefix = Boolean(explicitRestart || clearPrefix);
      Object.assign(current, {
        project_id: current.project_id || projectId || '',
        start_url: nextStart,
        last_url: current.last_url || nextStart,
        start_url_inherited: Boolean(nextStart),
        ...EMPTY_CASE_CONTEXT,
        steps: [],
        turn: null,
        actions: [],
        context: [],
        active_frames: [],
        step_count: 0,
        write_ops: 0,
        login_draft: preservedLogin ?? null,
        blocker: null,
        start_url_explicit: false,
        ...(wipePrefix ? { path: null, entry: null } : {}),
        updated_at: new Date().toISOString(),
      });
      saveDraft(session, current, root);
      return 0;
    }, root);
  }
  const file = draftFile(session, root);
  try { if (existsSync(file)) unlinkSync(file); } catch { /* Ignore missing/locked draft file. */ }
  return 0;
}

function markCrossPathExposedStale(draft, cleanUrl) {
  const curPath = urlOriginPath(cleanUrl);
  if (!curPath || !isRecord(draft.exposed_refs)) return;
  for (const [id, exp] of Object.entries(draft.exposed_refs)) {
    if (!isRecord(exp)) continue;
    const expPath = urlOriginPath(exp.url);
    if (expPath && expPath !== curPath) {
      draft.exposed_refs[id] = { ...exp, stale: true, stale_reason: 'url_changed' };
    }
  }
}

export function updateSnapshot(session, { refs = null, url = '', projectId = '', root = workspace(), ...meta } = {}) {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    const cleanUrl = typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim() : '';
    applyMeta(current, { projectId, ...meta });
    if (refs && isRecord(refs)) current.refs = normalizeSavedRefs(refs);
    if (!current.start_url && current.steps.length === 0 && cleanUrl) current.start_url = cleanUrl;
    if (cleanUrl) {
      current.last_url = cleanUrl;
      markCrossPathExposedStale(current, cleanUrl);
    }
    current.updated_at = new Date().toISOString();
    saveDraft(session, current, root);
  }, root);
}

function applyMeta(draft, {
  hostSessionId = '', host_session_id = '',
  taskSessionId = '', task_session_id = '',
  agentId = '', agent_id = '',
  bindingId = '', binding_id = '',
  projectId = '', project_id = '',
  secretsList = null,
  mode = '', designId = '', design_id = '', scenarioId = '', scenario_id = '', designHash = '', design_hash = '',
  startUrl = '', start_url = '', lastUrl = '', last_url = '',
} = {}) {
  const resolvedHost = String(hostSessionId || host_session_id || '').trim();
  const resolvedTask = String(taskSessionId || task_session_id || '').trim();
  const resolvedAgent = String(agentId || agent_id || '').trim();
  const resolvedBinding = String(bindingId || binding_id || '').trim();
  const resolvedProject = String(projectId || project_id || '').trim();
  if (resolvedHost) draft.host_session_id = resolvedHost;
  if (resolvedTask) draft.task_session_id = resolvedTask;
  if (resolvedAgent) draft.agent_id = resolvedAgent;
  if (resolvedBinding) draft.binding_id = resolvedBinding;
  if (resolvedProject) draft.project_id = resolvedProject;
  if (mode === EXECUTION_MODES.EXPLORE || mode === EXECUTION_MODES.EXECUTE) draft.mode = mode;
  const resolvedDesignId = String(designId || design_id || '').trim();
  const resolvedScenarioId = String(scenarioId || scenario_id || '').trim();
  const resolvedDesignHash = String(designHash || design_hash || '').trim();
  if (resolvedDesignId) draft.design_id = resolvedDesignId;
  if (resolvedScenarioId) draft.scenario_id = resolvedScenarioId;
  if (resolvedDesignHash) draft.design_hash = resolvedDesignHash;
  const cleanStart = String(startUrl || start_url || '').trim();
  if (!draft.start_url && /^https?:\/\//i.test(cleanStart)) draft.start_url = cleanStart;
  const cleanLast = String(lastUrl || last_url || '').trim();
  if (/^https?:\/\//i.test(cleanLast)) {
    draft.last_url = cleanLast;
    markCrossPathExposedStale(draft, cleanLast);
  }
  if (Array.isArray(secretsList) && secretsList.length) {
    draft.secrets = [...new Set([...(draft.secrets || []), ...secretsList])].sort();
  }
  draft.updated_at = new Date().toISOString();
}

export function recordDraftMetadata(session, { root = workspace(), ...meta } = {}) {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current;
  }, root);
}

export function syncExposedRefs(target, result, parsed = {}, { silent = false, url = '' } = {}) {
  if (!isRecord(target)) return {};
  const isPartial = Boolean(parsed?.partial || result?.partial || parsed?.delta || parsed?.selector);
  const nextRev = (Number.isInteger(target.snapshot_rev) && target.snapshot_rev >= 0 ? target.snapshot_rev : 0) + 1;
  target.snapshot_rev = nextRev;

  const rawUrl = url || result?.url || result?.origin || target.last_url || '';
  const cleanUrl = typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : '';
  const curPath = urlOriginPath(cleanUrl);
  const currentRefs = isRecord(target.refs) ? target.refs : {};
  const prevExposed = isRecord(target.exposed_refs) ? target.exposed_refs : {};
  const nextExposed = {};

  for (const [id, exp] of Object.entries(prevExposed)) {
    if (!isRecord(exp)) continue;
    const expPath = urlOriginPath(exp.url);
    if (curPath && expPath && expPath !== curPath) {
      nextExposed[id] = { ...exp, stale: true, stale_reason: 'url_changed' };
    } else if (!isPartial && !Object.hasOwn(currentRefs, id)) {
      nextExposed[id] = { ...exp, stale: true, stale_reason: 'missing_in_dom' };
    } else if (Object.hasOwn(currentRefs, id)) {
      const live = currentRefs[id];
      if (normRefRole(exp) !== normRefRole(live) || normRefName(exp) !== normRefName(live)) {
        nextExposed[id] = { ...exp, stale: true, stale_reason: 'target_drifted' };
      } else {
        nextExposed[id] = { ...exp };
      }
    } else {
      nextExposed[id] = { ...exp };
    }
  }

  if (!silent) {
    target.exposed_rev = nextRev;
    if (result?.unchanged === true) {
      target.exposed_refs = nextExposed;
      return target.exposed_refs;
    }
    const exposedIds = new Set();
    if (typeof result?.snapshot === 'string') {
      for (const match of result.snapshot.matchAll(EXPOSED_REF_RE)) {
        exposedIds.add(match[1]);
      }
    } else if (isRecord(result?.refs)) {
      for (const id of Object.keys(result.refs)) {
        exposedIds.add(String(id).replace(/^@/, ''));
      }
    }
    const refreshed = isPartial ? nextExposed : {};
    for (const id of exposedIds) {
      const live = currentRefs[id];
      if (!isRecord(live)) continue;
      refreshed[id] = {
        role: normRefRole(live),
        name: normRefName(live),
        url: cleanUrl,
        rev: nextRev,
      };
    }
    target.exposed_refs = refreshed;
    return target.exposed_refs;
  }

  target.exposed_refs = nextExposed;
  return target.exposed_refs;
}

export function validateActionRef(sessionOrDraft, token, { currentUrl = '', root = workspace() } = {}) {
  const text = String(token ?? '').trim();
  const match = REF_TOKEN_RE.exec(text);
  if (!match) return { ok: true, is_ref: false, id: null, ref: null };
  const id = match[1];
  const display = `@${id}`;
  const draft = typeof sessionOrDraft === 'string'
    ? readDraft(sessionOrDraft, { root })
    : (isRecord(sessionOrDraft) ? sessionOrDraft : hydrateDraft(''));
  const refs = isRecord(draft?.refs) ? draft.refs : {};
  const live = refs[id];
  if (!isRecord(live)) {
    throw new RecordError(
      `引用 ${display} 已失效或不存在；请先重新运行 snapshot 或 snapshot --grep 获取最新 @编号`,
      { code: 'stale_ref', details: { ref: display, reason: 'missing_ref', snapshot_rev: draft?.snapshot_rev ?? 0 } },
    );
  }
  const exposedMap = isRecord(draft?.exposed_refs) ? draft.exposed_refs : null;
  const exposed = exposedMap && isRecord(exposedMap[id]) ? exposedMap[id] : null;
  if (exposed) {
    const roleMismatch = normRefRole(exposed) !== normRefRole(live);
    const nameMismatch = normRefName(exposed) !== normRefName(live);
    const expPath = urlOriginPath(exposed.url);
    const effectiveUrl = currentUrl || draft?.last_url || '';
    const curPath = urlOriginPath(effectiveUrl);
    const urlChanged = Boolean(expPath && curPath && expPath !== curPath);

    if (urlChanged || exposed.stale_reason === 'url_changed') {
      throw new RecordError(
        `引用 ${display} 来自旧页面 ${expPath || exposed.url}（当前位于 ${curPath || effectiveUrl || '新路径'}），跨路径导航后旧 @编号已失效；请先重新运行 snapshot 或 snapshot --grep`,
        {
          code: 'stale_ref',
          details: {
            ref: display,
            reason: 'url_changed',
            snapshot_url: exposed.url || '',
            current_url: effectiveUrl,
            exposed_rev: exposed.rev ?? draft?.exposed_rev ?? 0,
            snapshot_rev: draft?.snapshot_rev ?? 0,
          },
        },
      );
    }

    if (exposed.stale === true || roleMismatch || nameMismatch) {
      const prevDesc = `${normRefRole(exposed) || 'element'}「${normRefName(exposed)}」`;
      const currDesc = `${normRefRole(live) || 'element'}「${normRefName(live)}」`;
      const detailMsg = roleMismatch || nameMismatch
        ? `引用 ${display} 已失效：快照中为 ${prevDesc}，页面更新后已漂移为 ${currDesc}；请先重新运行 snapshot 或 snapshot --grep 确认最新 @编号`
        : `引用 ${display}（原 ${prevDesc}）在页面更新后已失效；请先重新运行 snapshot 或 snapshot --grep 确认最新 @编号`;
      throw new RecordError(detailMsg, {
        code: 'stale_ref',
        details: {
          ref: display,
          reason: exposed.stale_reason || 'target_drifted',
          expected: { role: normRefRole(exposed), name: normRefName(exposed) },
          actual: { role: normRefRole(live), name: normRefName(live) },
          exposed_rev: exposed.rev ?? draft?.exposed_rev ?? 0,
          snapshot_rev: draft?.snapshot_rev ?? 0,
        },
      });
    }
  }
  return { ok: true, is_ref: true, id, ref: live, snapshot_rev: draft?.snapshot_rev ?? 0 };
}

const LOGIN_HINT_RE = /账号|用户名|邮箱|手机|密码|口令|登录|登\s*录|验证码|username|account|user|email|phone|pass|pwd|login|sign[-\s]*in|captcha/i;
const NAV_CLICK_ROLES = new Set(['link', 'tab', 'menuitem', 'treeitem']);
const MODAL_DISMISS_SELECTOR_RE = /layui-layer(?:-btn\d*|-close\d*)?|el-dialog__close|el-message-box__btns|ant-modal-close|modal-(?:close|dismiss|ok)|dialog-(?:close|dismiss)|notice-close|popup-close/i;
const MODAL_DISMISS_LABEL_RE = /^(?:确定|知道了|我知道了|关闭|好的|明白了|跳过|稍后再说|暂不处理|不再提示|×|✕|x|ok|got it|close|dismiss|skip)$/i;

export function isModalDismissalStep(op, args = [], found = null, current = null) {
  const normalizedOp = String(op || '').trim().toLowerCase();
  if (normalizedOp === 'press') {
    const key = String(args.length >= 3 ? args[2] : (args[1] || '')).trim();
    return /^escape|esc$/i.test(key);
  }
  if (normalizedOp !== 'click') return false;
  const rawTgt = String(args[1] || '').trim();
  const refEntry = REF_TOKEN_RE.test(rawTgt) ? current?.refs?.[rawTgt.replace(/^@/, '')] : null;
  const locatorHay = [
    rawTgt,
    String(found?.selector || ''),
    ...(Array.isArray(found?.locators) ? found.locators.map((l) => `${l?.value || ''} ${l?.name || ''}`) : []),
  ].join(' ');
  if (MODAL_DISMISS_SELECTOR_RE.test(locatorHay)) return true;

  const explicitText = /^text=(.+)$/i.exec(rawTgt)?.[1]
    ?? /^(?:button|link)=(.+)$/i.exec(rawTgt)?.[1]
    ?? /^role=(?:button|link):(.+)$/i.exec(rawTgt)?.[1]
    ?? '';
  const candidateLabel = String(found?.name || found?.text || refEntry?.name || explicitText || '').trim();
  if (candidateLabel && MODAL_DISMISS_LABEL_RE.test(candidateLabel)) {
    const role = String(found?.role || refEntry?.role || '').trim().toLowerCase();
    const looksLikeDialogButton = !role
      || ['button', 'link', 'generic', 'dialog', 'alertdialog', 'img'].includes(role)
      || Boolean(found?.in_dialog || refEntry?.in_dialog);
    if (looksLikeDialogButton) return true;
  }
  return false;
}

function hasSavedOrStagedLogin(projectId, root) {
  if (!projectId) return false;
  try {
    const auth = projects.auth(projectId, root);
    if (auth?.ui_case && projects.findCase(projectId, auth.ui_case, root)) return true;
    if (candidatePublication.findStagedLogin(projectId, 'ui', root)) return true;
  } catch {
    return false;
  }
  return false;
}

function pageHasLoginFormRefs(refs) {
  if (!isRecord(refs)) return false;
  return Object.values(refs).some((entry) => {
    if (!isRecord(entry)) return false;
    const label = String(entry.name || '').trim();
    const role = String(entry.role || '').trim().toLowerCase();
    if (/密码|口令|password|passwd|pwd|验证码|captcha/i.test(`${label} ${role}`)) return true;
    return role === 'button' && /^(?:登\s*录|立即登录|账号登录|安全登录|sign\s*in|log\s*in|sso\s*login)$/i.test(label);
  });
}

export function isLoginInteraction(op, args = [], found = null, current = null, opts = {}) {
  if (opts.isLogin ?? opts.is_login ?? opts.as_login) return true;
  if (op === 'captcha' || looksLikeLoginDraft(current)) return true;
  const curUrl = String(current?.last_url || current?.start_url || '');
  if (/login|signin|sign-in|auth|passport|sso/i.test(curUrl)) return true;
  const projectId = String(opts.projectId || current?.project_id || '').trim();
  const root = opts.root ?? workspace();
  if (hasSavedOrStagedLogin(projectId, root)) return false;
  if (pageHasLoginFormRefs(current?.refs)) return true;
  const rawTgt = String(args[1] || '');
  const refEntry = REF_TOKEN_RE.test(rawTgt) ? current?.refs?.[rawTgt.replace(/^@/, '')] : null;
  const combined = `${rawTgt} ${found?.name || ''} ${refEntry?.name || ''}`;
  return LOGIN_HINT_RE.test(combined);
}

function isPureNavigationStep(op, args = [], found = null, current = null) {
  if (EXPLORATION_ACTIONS.has(String(op || '').toLowerCase())) return true;
  if (op === 'assert') return false;
  if (!isWriteOperation(op, args, found)) return true;
  if (op !== 'click') return false;
  const foundRole = String(found?.role || '').toLowerCase();
  if (NAV_CLICK_ROLES.has(foundRole)) return true;
  const rawTgt = String(args[1] || '').trim();
  if (REF_TOKEN_RE.test(rawTgt)) {
    const refRole = String(current?.refs?.[rawTgt.replace(/^@/, '')]?.role || '').toLowerCase();
    if (NAV_CLICK_ROLES.has(refRole)) return true;
  }
  return false;
}

export function resolveFrozenDraftDesign(projectId, opts = {}) {
  const pid = String(projectId || '').trim();
  if (!pid) return null;
  const root = opts.root ?? workspace();
  const candidates = [
    opts.taskId,
    opts.task_id,
    opts.taskSessionId,
    opts.task_session_id,
    opts.hostSessionId,
    opts.host_session_id,
    opts.session,
    'default',
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  const seen = new Set();
  for (const tid of candidates) {
    if (seen.has(tid)) continue;
    seen.add(tid);
    const lc = getLifecycle(pid, { taskId: tid, session: tid, root });
    if (lc.design_hash && lc.design_version && (lc.frozen_at || ['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(lc.phase))) {
      return {
        project_id: pid,
        task_id: lc.task_id,
        design_version: lc.design_version,
        design_hash: lc.design_hash,
        active_case_id: lc.active_case_id,
      };
    }
  }
  const hostId = String(opts.hostSessionId ?? opts.host_session_id ?? '').trim();
  const taskSess = String(opts.taskSessionId ?? opts.task_session_id ?? '').trim();
  const scoped =
    (hostId || taskSess
      ? testScope.readScope(testScope.taskKey(pid, hostId, taskSess), { root })
      : null) ?? testScope.readScope(pid, { root });
  if (scoped?.items?.length) {
    return {
      project_id: pid,
      task_id: taskSess || hostId || 'default',
      design_version: 1,
      design_hash: 'scope-registered',
      active_case_id: scoped.items.find((i) => !i.done)?.case_id ?? null,
    };
  }
  return null;
}

export function assertFormalBrowserWriteAllowed(sessionOrArgs, opOrOpts, maybeArgs = [], maybeOpts = {}) {
  let session = sessionOrArgs;
  let op = opOrOpts;
  let args = maybeArgs;
  let opts = maybeOpts;
  if (Array.isArray(sessionOrArgs)) {
    args = sessionOrArgs;
    op = String(sessionOrArgs[0] || '').trim().toLowerCase();
    opts = isRecord(opOrOpts) ? opOrOpts : {};
    session = String(opts.session || '').trim();
  }
  const root = opts.root ?? workspace();
  const current = opts.draft ?? (session ? readDraft(session, { root }) : hydrateDraft(''));
  const requested = String(opts.mode || current.mode || '').trim().toLowerCase();
  if (requested === EXECUTION_MODES.EXPLORE) {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE };
  }
  if (isLoginInteraction(op, args, opts.found ?? null, current, { ...opts, root })) {
    return { allowed: true, mode: 'login', login: true };
  }
  if (op === 'assert') {
    const hasPriorLoginSteps = current.steps.some((s) => isRecord(s) && s.mode === 'login');
    if (hasPriorLoginSteps) return { allowed: true, mode: 'login', login: true };
  }
  if (op === 'dialog' && String(args[1] || '').trim().toLowerCase() === 'dismiss') {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE };
  }
  if (requested !== EXECUTION_MODES.EXECUTE && isModalDismissalStep(op, args, opts.found ?? null, current)) {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE, modal_dismiss: true };
  }
  if (requested !== EXECUTION_MODES.EXECUTE && isPureNavigationStep(op, args, opts.found ?? null, current)) {
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE };
  }
  const projectId = String(opts.projectId || current.project_id || '').trim();
  const explicitHash = String(opts.designHash ?? opts.design_hash ?? current.design_hash ?? '').trim();
  const frozen = projectId
    ? resolveFrozenDraftDesign(projectId, {
        ...opts,
        taskSessionId: opts.taskSessionId || current.task_session_id,
        hostSessionId: opts.hostSessionId || current.host_session_id,
        session: current.session || session,
        root,
      })
    : null;

  if (requested === EXECUTION_MODES.EXECUTE) {
    const boundDesign =
      String(opts.designId ?? opts.design_id ?? current.design_id ?? '').trim()
      || String(opts.scenarioId ?? opts.scenario_id ?? current.scenario_id ?? '').trim()
      || String(frozen?.active_case_id ?? '').trim();
    if (!boundDesign) {
      const err = new Error('正式业务执行录制（mode: execute）必须绑定非空 case_id / design_id 或 scenario_id');
      err.code = 'MISSING_DESIGN_BINDING';
      throw err;
    }
  }
  if ((projectId || requested === EXECUTION_MODES.EXECUTE) && !frozen && !explicitHash) {
    const err = new Error(
      '禁止在未冻结测试设计的情况下对页面执行正式业务写操作；请先通过 design.generate -> design.append -> design.review(freeze:true)（或 scope.set / plan.write）冻结测试设计并绑定用例后再执行。',
    );
    err.code = 'DESIGN_NOT_FROZEN';
    throw err;
  }
  return { allowed: true, mode: EXECUTION_MODES.EXECUTE, frozen };
}

function resolveOperationMode(op, current, opts = {}, args = [], found = null) {
  if (!opts.mode && current.mode === EXECUTION_MODES.EXPLORE) {
    const pid = String(opts.projectId || current.project_id || '').trim();
    const frozenNow = pid
      ? resolveFrozenDraftDesign(pid, {
          ...opts,
          taskSessionId: opts.taskSessionId || current.task_session_id,
          hostSessionId: opts.hostSessionId || current.host_session_id,
          session: current.session,
          root: opts.root,
        })
      : null;
    if (frozenNow?.design_hash) {
      current.mode = '';
      current.design_hash = frozenNow.design_hash;
    }
  }
  const requested = opts.mode || current.mode || '';
  const isLogin = Boolean(opts.isLogin ?? opts.is_login);
  const verdict = assertFormalBrowserWriteAllowed(current.session, op, args, {
    ...opts,
    draft: current,
    found,
    mode: requested,
    isLogin,
  });
  if (verdict.mode === 'login') return 'login';
  if (verdict.mode === EXECUTION_MODES.EXPLORE) return EXECUTION_MODES.EXPLORE;
  if (verdict.frozen?.design_hash && !current.design_hash) {
    current.design_hash = verdict.frozen.design_hash;
  }
  return classifyAction(op, { mode: EXECUTION_MODES.EXECUTE, isLogin: false });
}

function tagStepMode(step, stepMode) {
  if (!isRecord(step) || Object.hasOwn(step, 'assertion')) return step;
  return { ...step, mode: stepMode };
}

export function planOpenMetadata(session, caseId, { projectId, taskSessionId, hostSessionId = '', root = workspace() }) {
  const current = readDraft(session, { root });
  if (current.steps.length) {
    const hasPassedAssert = current.steps.some(
      (step) => isRecord(step) && Object.hasOwn(step, 'assertion') && step?.recording_result?.passed !== false,
    );
    const hasFormalWork = Boolean(
      current.design_id
      || current.write_ops > 0
      || hasPassedAssert
      || current.steps.some((step) => isRecord(step) && step.mode === EXECUTION_MODES.EXECUTE && !Object.hasOwn(step, 'assertion')),
    );
    if (hasFormalWork) {
      throw new Error('已有未提交草稿，请先提交或 restart，再绑定用例。');
    }
    clearDraft(session, { keepContext: true, root });
  }
  const effectiveTaskId = String(taskSessionId || hostSessionId || '').trim();
  const { binding, mode } = assertFormalRecordingStart({ projectId, taskId: effectiveTaskId, caseId, root });
  return { mode, designId: binding.case_id, scenarioId: binding.scenario_id, designHash: binding.design_hash };
}

export function setDraftExecutionContext(session, {
  mode = EXECUTION_MODES.EXPLORE, designId = '', design_id = '', scenarioId = '', scenario_id = '',
  designHash = '', design_hash = '', projectId = '', root = workspace(), ...meta
} = {}) {
  if (!session) throw new Error('session 不能为空');
  if (mode !== EXECUTION_MODES.EXPLORE && mode !== EXECUTION_MODES.EXECUTE) {
    throw new Error('mode 只能是 explore 或 execute');
  }
  const boundDesign = String(designId || design_id || '').trim();
  const boundScenario = String(scenarioId || scenario_id || '').trim();
  if (mode === EXECUTION_MODES.EXECUTE && !boundDesign && !boundScenario) {
    throw new Error('正式业务录制（mode: execute）必须绑定非空 design_id 或 scenario_id');
  }
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    applyMeta(current, {
      ...meta,
      projectId,
      mode,
      designId: boundDesign,
      scenarioId: boundScenario,
      designHash: String(designHash || design_hash || '').trim(),
    });
    saveDraft(session, current, root);
    return current;
  }, root);
}

function saveDraft(session, draft, root) {
  const file = draftFile(session, root);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const payload = {
      schema: 2, session: draft.session || session,
      host_session_id: draft.host_session_id || '', task_session_id: draft.task_session_id || '',
      ...(draft.agent_id ? { agent_id: draft.agent_id } : {}),
      ...(draft.binding_id ? { binding_id: draft.binding_id } : {}),
      project_id: draft.project_id || '',
      ...(draft.mode ? { mode: draft.mode } : {}),
      ...(draft.design_id ? { design_id: draft.design_id } : {}),
      ...(draft.scenario_id ? { scenario_id: draft.scenario_id } : {}),
      ...(draft.design_hash ? { design_hash: draft.design_hash } : {}),
      start_url: draft.start_url || '', last_url: draft.last_url || '',
      ...(draft.start_url_inherited ? { start_url_inherited: true } : {}),
      steps: draft.steps, actions: draft.steps,
      refs: draft.refs || {}, context: draft.context || [],
      ...(draft.snapshot_rev ? { snapshot_rev: draft.snapshot_rev } : {}),
      ...(draft.exposed_rev ? { exposed_rev: draft.exposed_rev } : {}),
      ...(draft.exposed_refs && Object.keys(draft.exposed_refs).length ? { exposed_refs: draft.exposed_refs } : {}),
      ...(draft.active_frames?.length ? { active_frames: draft.active_frames } : {}),
      secrets: draft.secrets || [],
      write_ops: draft.write_ops || 0, blocker: draft.blocker || null,
      ...(draft.unreported ? { unreported: draft.unreported } : {}),
      ...(draft.login_draft ? { login_draft: draft.login_draft } : {}),
      ...(draft.builtins ? { builtins: draft.builtins } : {}),
      ...(draft.token_values && Object.keys(draft.token_values).length ? { token_values: draft.token_values } : {}),
      ...(draft.chain?.length ? { chain: draft.chain } : {}),
      ...(draft.path ? { path: draft.path } : {}),
      ...(draft.entry ? { entry: draft.entry } : {}),
      ...(draft.start_url_explicit ? { start_url_explicit: true } : {}),
      ...(draft.env_failures ? { env_failures: draft.env_failures } : {}),
      updated_at: draft.updated_at || new Date().toISOString(),
    };
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
  } catch { /* Draft persistence must never fail live browser interactions. */ }
}

function normalizeStepTarget(rawTarget, locators, refs = {}) {
  if (Array.isArray(locators) && locators.length > 0) return { locators };
  const text = String(rawTarget || '').trim();
  if (!text) return null;
  if (REF_TOKEN_RE.test(text)) {
    const entry = isRecord(refs) ? refs[text.replace(/^@/, '')] : null;
    if (entry?.role && typeof entry.name === 'string' && entry.name.trim()) {
      return {
        locators: [{
          by: 'role',
          role: entry.role,
          name: entry.name.trim(),
          ...(Number.isInteger(entry.nth) && entry.nth > 0 ? { nth: entry.nth } : {}),
        }],
      };
    }
    return null;
  }
  return parseExplicitTarget(text);
}

export function dragStep(draft, args, { locators = null, destinationLocators = null } = {}) {
  const resolved = [locators, destinationLocators];
  const [from, to] = args.slice(1, 3).map((token, idx) => {
    if (REF_TOKEN_RE.test(token)) validateActionRef(draft, token, { currentUrl: draft.last_url });
    const target = normalizeStepTarget(token, resolved[idx], draft.refs);
    if (!target) throw new RecordError('拖拽两端都需要可回放的定位，请使用明确的选择器');
    return target.locators;
  });
  return { action: 'drag', locators: from, destination: to };
}

export function isWriteOperation(op, args = [], found = null) {
  if (ALWAYS_WRITE_OPS.has(op)) return true;
  if (op === 'click' || op === 'dblclick') {
    const pureNavLink = found?.role === 'link' && !found?.editable && !found?.checkable
      && Boolean(found?.href) && !/^javascript:/i.test(String(found.href));
    return !pureNavLink;
  }
  if (op === 'press') {
    const key = String(args.length >= 3 ? args[2] : (args[1] || ''));
    return /^(enter|numpadenter|return|space)$/i.test(key) || key === ' ';
  }
  return false;
}

export function updateRefs(session, result, args = ['snapshot'], { root = workspace(), silent = false, url = '', ...meta } = {}) {
  if (!session || !isRecord(result)) return {};
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    let parsed;
    try {
      parsed = parseSnapshotArgs(Array.isArray(args) ? args.slice(1) : true);
    } catch {
      const hasSliceFlag = Array.isArray(args) && args.some((a) => /^(--grep|--offset|--limit)(?:=|$)/.test(String(a)));
      const partial = Boolean(result?.partial) || hasSliceFlag;
      parsed = {
        delta: Array.isArray(args) && args.includes('--delta'),
        partial,
        full: !partial && Array.isArray(args) && args.includes('--full'),
        selector: Array.isArray(args) && (args.includes('-s') || args.some((a) => String(a).startsWith('--selector'))) ? '1' : null,
      };
    }
    mergeDeltaRefs(current, result, parsed);
    const snapUrl = url || (typeof result.url === 'string' ? result.url : '') || (typeof result.origin === 'string' ? result.origin : '');
    if (typeof snapUrl === 'string' && /^https?:\/\//i.test(snapUrl.trim())) {
      current.last_url = snapUrl.trim();
      if (!current.start_url && current.steps.length === 0) current.start_url = snapUrl.trim();
    }
    syncExposedRefs(current, result, parsed, { silent: Boolean(silent), url: snapUrl });
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current.refs;
  }, root);
}

// A failed expectation only stands when the case is submitted right after it; anything recorded later supersedes it.
function supersedeFailedAsserts(current) {
  const last = current.steps.length - 1;
  current.steps = current.steps.filter((step, index) => index === last || step?.recording_result?.passed !== false);
}

export function appendStep(session, step, { startUrl = '', isWrite = false, resetRefs = false, turn = undefined, tokenValues = null, root = workspace(), ...meta } = {}) {
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.start_url && startUrl) current.start_url = startUrl;
    if (isRecord(tokenValues)) current.token_values = { ...current.token_values, ...tokenValues };
    if (turn !== undefined) current.turn = turn;
    if (step) {
      const stepOp = String(step.action || (Object.hasOwn(step, 'assertion') ? 'assert' : '')).trim();
      const stepMode = resolveOperationMode(stepOp, current, meta);
      const isFrameSensitive = Array.isArray(step.locators) || Array.isArray(step.context);
      if (isFrameSensitive) {
        const { context: stepContext, ...restStep } = step;
        const nonFrame = syncActiveFrames(current, Array.isArray(stepContext) ? stepContext : []);
        const finalStep = nonFrame.length ? { ...restStep, context: structuredClone(nonFrame) } : restStep;
        current.steps.push(tagStepMode(templatizeStep(finalStep, current.token_values), stepMode));
      } else {
        current.steps.push(tagStepMode(templatizeStep(step, current.token_values), stepMode));
      }
      current.start_url_inherited = false;
      current.env_failures = 0;
    }
    if (isWrite) current.write_ops += 1;
    if (resetRefs) {
      current.refs = {};
      current.exposed_refs = {};
      current.context = [];
      current.active_frames = [];
    }
    current.blocker = null;
    supersedeFailedAsserts(current);
    current.actions = current.steps;
    current.step_count = current.steps.length;
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current;
  }, root);
}

export function recordRawStep(session, args, {
  locators = null, destinationLocators = null, imageLocators = null, found = null, startUrl = '', context = null,
  recordedValue = null, focusHint = null, tokenValues = null, root = workspace(), ...meta
} = {}) {
  if (!session || !Array.isArray(args) || !args.length) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const op = String(args[0] || '').trim();
    const current = readDraft(session, { root });
    if (isRecord(tokenValues)) current.token_values = { ...current.token_values, ...tokenValues };
    const stepsBefore = current.steps.length;
    if (op === 'close') {
      if (current.write_ops > 0 || current.steps.some((item) => isRecord(item) && Object.hasOwn(item, 'assertion'))) {
        current.refs = {};
        current.exposed_refs = {};
        current.context = [];
        current.active_frames = [];
        current.entry = null;
        applyMeta(current, meta);
        saveDraft(session, current, root);
        return current.steps.length;
      }
      clearDraft(session, { root });
      return 0;
    }

    const isTargetedOp = (op === 'press' && args.length >= 3)
      || TARGETED_NO_VAL.has(op)
      || (TARGETED_WITH_VAL.has(op) && args.length >= 3)
      || (op === 'upload' && args.length >= 3);
    if (isTargetedOp && REF_TOKEN_RE.test(String(args[1] || '').trim())) {
      validateActionRef(current, args[1], { currentUrl: current.last_url, root });
    }

    let changed = false;
    if (!current.start_url && startUrl && !['open', 'navigate', 'goto'].includes(op)) {
      current.start_url = startUrl;
      changed = true;
    }
    // A target resolved inside an iframe brings its own frame path; otherwise the session-wide context applies.
    const framePath = Array.isArray(context) && context.length ? context : current.context;
    const pushScopedStep = (step, stepContext = framePath) => {
      const nonFrame = syncActiveFrames(current, stepContext);
      current.steps.push(nonFrame.length ? { ...step, context: structuredClone(nonFrame) } : step);
    };

    if (op === 'open' || op === 'navigate' || op === 'goto') {
      const url = String(args[1] || '').trim();
      if (url) {
        const prevRoute = urlOriginPath(current.start_url || current.last_url);
        const nextRoute = urlOriginPath(url);
        const crossRoute = Boolean(prevRoute && nextRoute && prevRoute !== nextRoute);
        const boundCase = Boolean(current.design_id || meta.designId || meta.design_id);
        if (current.steps.length > 0 && crossRoute && !boundCase) {
          const hasPassedAssert = current.steps.some(
            (step) => isRecord(step) && Object.hasOwn(step, 'assertion') && step?.recording_result?.passed !== false,
          );
          const hasLoginStep = current.steps.some((step) => isRecord(step) && step.mode === 'login');
          if (!hasLoginStep && hasPassedAssert) {
            throw new RecordError(
              `当前会话在 ${prevRoute} 已有通过的断言草稿尚未提交；请先调用 case.submit 保存当前用例、传 ["open","${url}","--plan","<新case_id>"] 开启新用例，或执行 ["restart"] 清空草稿后再跨页打开。`,
              { code: 'unsaved_steps' },
            );
          }
          if (!hasLoginStep && current.write_ops === 0) {
            current.steps = [];
          }
        }
        // Nothing recorded yet: the opened page is where this case starts, not a goto step after the old start.
        if (!current.start_url || current.steps.length === 0) {
          current.start_url = url;
          current.start_url_inherited = false;
          current.start_url_explicit = true;
        } else {
          current.steps.push({ action: 'goto', url });
        }
        const prevUrl = current.last_url || current.start_url || '';
        const sameOriginSwitch = Boolean(prevUrl && sameOriginOrHttpsUpgrade(url, prevUrl));
        const sameRoute = Boolean(prevUrl && routeKey(url) === routeKey(prevUrl));
        current.last_url = url;
        current.refs = {};
        current.exposed_refs = {};
        current.context = [];
        current.active_frames = [];
        // Preserve reusable route/frame prefixes across same-origin --plan switches;
        // only clear path/entry when leaving the origin or explicitly restarting.
        const preserveForPlan = Boolean(meta.designId || meta.design_id || meta.planSwitch || meta.preservePrefix) && sameOriginSwitch;
        if (!preserveForPlan) {
          if (current.path && (!sameOriginSwitch || (!sameRoute && routeKey(url) !== current.path.route))) {
            current.path = null;
          }
          if (current.entry && (!sameOriginSwitch || (current.entry.route && routeKey(url) !== current.entry.route))) {
            current.entry = null;
          }
        }
        changed = true;
      }
    } else if (op === 'reload') {
      current.steps.push({ action: 'reload' });
      current.refs = {};
      current.exposed_refs = {};
      current.active_frames = [];
      current.entry = null;
      changed = true;
    } else if (op === 'drag') {
      pushScopedStep(dragStep(current, args, { locators, destinationLocators }));
      changed = true;
    } else if (op === 'press' && args[1]) {
      if (args.length >= 3) {
        const targetObj = normalizeStepTarget(args[1], locators, current.refs);
        if (targetObj) { pushScopedStep({ action: 'press', ...targetObj, key: String(args[2]) }); changed = true; }
      } else {
        current.steps.push({ action: 'press', key: String(args[1]), key_target: 'active', ...(focusHint ? { focus_hint: focusHint } : {}) });
        changed = true;
      }
    } else if (op === 'dialog' && ['accept', 'dismiss'].includes(String(args[1] || '').toLowerCase())) {
      const response = String(args[1]).toLowerCase();
      const step = { action: 'dialog', response };
      if (response === 'accept' && (recordedValue !== null || args.length > 2)) {
        step.prompt_text = recordedValue !== null ? String(recordedValue) : args.slice(2).join(' ');
      }
      // The dialog is answered after the action that raised it, but replay must know the answer before that action runs.
      current.steps.splice(Math.max(0, current.steps.length - 1), 0, step);
      changed = true;
    } else if (TARGETED_NO_VAL.has(op)) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) { pushScopedStep({ action: op, ...targetObj }); changed = true; }
    } else if (TARGETED_WITH_VAL.has(op) && args.length >= 3) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) {
        const options = op === 'select' && args.length > 3 ? (recordedValue ?? args.slice(2)).map(String) : null;
        let value = options ?? String(recordedValue ?? args[2]);
        if (op !== 'select' && value.startsWith('secret:') && secrets.NAME.test(value.slice(7))) {
          value = `\${ENV:${value.slice(7)}}`;
        }
        pushScopedStep({ action: op, ...targetObj, value });
        changed = true;
      }
    } else if (op === 'upload' && args.length >= 3) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) { pushScopedStep({ action: 'upload', ...targetObj, files: args.slice(2).map(String) }); changed = true; }
    } else if (op === 'captcha' && locators?.length && imageLocators?.length) {
      pushScopedStep({ action: 'captcha', locators, image: imageLocators });
      changed = true;
    }

    if (changed) {
      const stepMode = resolveOperationMode(op, current, meta, args, found);
      for (let index = stepsBefore; index < current.steps.length; index += 1) {
        current.steps[index] = tagStepMode(templatizeStep(current.steps[index], current.token_values), stepMode);
      }
      if (!['open', 'navigate', 'goto'].includes(op) && current.steps.length > 0) current.start_url_inherited = false;
      if (isWriteOperation(op, args, found)) current.write_ops += 1;
      current.env_failures = 0;
      current.blocker = null;
      supersedeFailedAsserts(current);
      current.actions = current.steps;
      current.step_count = current.steps.length;
      applyMeta(current, meta);
      saveDraft(session, current, root);
    }
    return current.steps.length;
  }, root);
}

function hasConfiguredCredentials(projectId, root = workspace()) {
  if (!projectId) return secrets.names().length > 0;
  try {
    const auth = projects.auth(projectId, root);
    if (auth?.ui_case || auth?.api_case || projects.credentials(projectId)?.length > 0) return true;
    const cfg = projects.config(projectId, root);
    const acc = projects.account_of(cfg, projects.environment_of(cfg, null, true), null, true, false);
    if (acc && (acc.username || acc.password || acc.password_secret)) return true;
  } catch { /* Fall back to global secrets check. */ }
  return secrets.names().length > 0;
}

export function classifyEnvironmentBlocker(errorOrText, { op = '', projectId = null, pageUrl = '', statusCode = null, root = workspace() } = {}) {
  const code = typeof errorOrText === 'object' && errorOrText ? String(errorOrText.code || '') : '';
  if (['stale_ref', 'locator_not_found', 'assertion_failed', 'validation_error'].includes(code)) return null;
  const msg = String(errorOrText?.message ?? errorOrText ?? '').trim();
  const urlText = String(pageUrl || '').trim();
  if (op === 'captcha' && (msg || !urlText) && /验证码|captcha|未能截取/i.test(msg)) {
    return { category: 'captcha_failed', reason: msg.slice(0, 300) };
  }
  if (NON_BLOCKER_PATTERNS.test(msg)) return null;
  if (urlText.startsWith('chrome-error:') || NETWORK_BLOCKER_PATTERNS.test(msg)
    || (Number.isInteger(statusCode) && statusCode >= 500 && statusCode < 600)) {
    return { category: 'network_or_5xx', reason: (msg || urlText || `HTTP ${statusCode}`).slice(0, 300) };
  }
  if (LAUNCH_BLOCKER_PATTERNS.test(msg)) return { category: 'browser_launch_failed', reason: msg.slice(0, 300) };
  if ((statusCode === 401 || statusCode === 403 || AUTH_401_403_PATTERNS.test(msg)) && !hasConfiguredCredentials(projectId, root)) {
    return { category: 'auth_missing_credentials', reason: (msg || `HTTP ${statusCode}`).slice(0, 300) };
  }
  return null;
}

export function recordBlocker(session, blocker, { root = workspace(), ...meta } = {}) {
  if (!session || !isRecord(blocker)) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.blocker = { ...blocker, recorded_at: new Date().toISOString() };
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current.blocker;
  }, root);
}

export function resetAfterSubmit(session, { consumedSteps = null, nextStartUrl = '', clearLoginDraft = false, savedCase = false, root = workspace() } = {}) {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const file = draftFile(session, root);
    if (!existsSync(file)) return hydrateDraft(session);
    const current = readDraft(session, { root });
    const remaining = Number.isInteger(consumedSteps) && consumedSteps >= 0 && current.steps.length > consumedSteps
      ? current.steps.slice(consumedSteps)
      : [];
    const remainingWrites = remaining.filter((step) => isRecord(step) && typeof step.action === 'string' && (ALWAYS_WRITE_OPS.has(step.action) || step.action === 'click' || step.action === 'dblclick' || step.action === 'press')).length;
    const preservedUrl = nextStartUrl || current.start_url || '';
    Object.assign(current, {
      start_url: preservedUrl,
      start_url_inherited: Boolean(preservedUrl) && remaining.length === 0,
      turn: remaining.length ? current.turn : null,
      ...(!remaining.length ? EMPTY_CASE_CONTEXT : {}),
      steps: remaining,
      actions: remaining,
      context: [],
      active_frames: [],
      step_count: remaining.length,
      write_ops: remainingWrites,
      ...(clearLoginDraft ? { login_draft: null } : {}),
      blocker: null,
      start_url_explicit: false,
      // Cases saved since the last report: the session is not finished until report.build delivers them.
      unreported: current.unreported + (savedCase ? 1 : 0),
      updated_at: new Date().toISOString(),
    });
    saveDraft(session, current, root);
    return current;
  }, root);
}

// The report that delivers the saved cases has been written.
export function markReported(session, { root = workspace() } = {}) {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.unreported) return;
    current.unreported = 0;
    saveDraft(session, current, root);
  }, root);
}

// A replay showed the closing expectations do not hold on a fresh run: mark them failed so the next assert replaces them.
export function failClosingAsserts(session, actual = '', { root = workspace() } = {}) {
  if (!session) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    let marked = 0;
    for (let index = current.steps.length - 1; index >= 0 && Object.hasOwn(current.steps[index] ?? {}, 'assertion'); index -= 1) {
      current.steps[index] = { ...current.steps[index], recording_result: { passed: false, actual: String(actual ?? '') } };
      marked += 1;
    }
    if (marked) saveDraft(session, current, root);
    return marked;
  }, root);
}

// Keep one set of builtin values per draft so a name typed with {{random}} matches later asserts and searches.
export function ensureBuiltins(session, create, { root = workspace() } = {}) {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.builtins) {
      current.builtins = create();
      saveDraft(session, current, root);
    }
    return current.builtins;
  }, root);
}

// Keep the verified setup order, including navigation that was not yet part of the data chain.
export function extendChain(session, stage, { prerequisites = null, root = workspace() } = {}) {
  if (!session || !isRecord(stage)) return [];
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.chain = [...(prerequisites ?? current.chain), stage];
    saveDraft(session, current, root);
    return current.chain;
  }, root);
}

// Remember the passed navigation case that leads to the current page; later cases on that page replay it as their first stage.
export function setPath(session, stage, { root = workspace() } = {}) {
  if (!session || !isRecord(stage) || !stage.case_id) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.path = { ...stage };
    saveDraft(session, current, root);
  }, root);
}

export function clearPath(session, { root = workspace() } = {}) {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.path) return;
    current.path = null;
    saveDraft(session, current, root);
  }, root);
}

// Remember the actions the case saved last replays from its start page, while the browser stays where that case ended.
// A case recorded next may start inside a sub-frame those actions opened; pass null once the page is left.
export function setEntry(session, entry, { root = workspace() } = {}) {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const file = draftFile(session, root);
    if (!existsSync(file)) return;
    const current = readDraft(session, { root });
    const next = isRecord(entry) && typeof entry.route === 'string' && entry.route && Array.isArray(entry.actions) && entry.actions.length
      ? {
        route: entry.route,
        actions: entry.actions.filter(isRecord),
        ...(typeof entry.frame_selector === 'string' && entry.frame_selector ? { frame_selector: entry.frame_selector } : {}),
        ...(typeof entry.start_url === 'string' && entry.start_url ? { start_url: entry.start_url } : {}),
      }
      : null;
    if (!next && !current.entry) return;
    current.entry = next;
    saveDraft(session, current, root);
  }, root);
}

// Query the active reusable route/frame prefix on a draft (for server/app.mjs and plan switches).
export function getActiveRoutePrefix(session, { route = '', url = '', root = workspace() } = {}) {
  if (!session) return null;
  const current = readDraft(session, { root });
  const wantedRoute = String(route || (url ? routeKey(url) : '') || '').trim();
  const pathMatch = current.path && (!wantedRoute || !current.path.route || current.path.route === wantedRoute)
    ? structuredClone(current.path)
    : null;
  const entryMatch = current.entry && Array.isArray(current.entry.actions) && current.entry.actions.length
    && (!wantedRoute || !current.entry.route || current.entry.route === wantedRoute)
    ? structuredClone(current.entry)
    : null;
  if (!pathMatch && !entryMatch) return null;
  const actions = entryMatch?.actions ?? [];
  const frameStep = actions.find((s) => s?.action === 'frame_enter');
  return {
    route: entryMatch?.route || pathMatch?.route || wantedRoute || routeKey(current.last_url || current.start_url || ''),
    start_url: entryMatch?.start_url || current.start_url || current.last_url || '',
    path: pathMatch,
    entry: entryMatch,
    actions,
    frame_selector: entryMatch?.frame_selector || frameStep?.locators?.[0]?.value || '',
  };
}

// Inherit a reusable route/frame prefix into a session draft without wiping across same-origin --plan switches.
export function inheritRoutePrefix(session, {
  fromSession = '', route = '', url = '', path = null, entry = null, root = workspace(),
} = {}) {
  if (!session) return null;
  const sourcePrefix = fromSession ? getActiveRoutePrefix(fromSession, { route, url, root }) : null;
  const nextPath = isRecord(path) && path.case_id ? structuredClone(path) : (sourcePrefix?.path ?? null);
  const nextEntry = isRecord(entry) && typeof entry.route === 'string' && Array.isArray(entry.actions) && entry.actions.length
    ? structuredClone(entry)
    : (sourcePrefix?.entry ?? null);
  if (!nextPath && !nextEntry) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (nextPath) current.path = nextPath;
    if (nextEntry) current.entry = nextEntry;
    current.updated_at = new Date().toISOString();
    saveDraft(session, current, root);
    return getActiveRoutePrefix(session, { route, url, root });
  }, root);
}

// Switch a draft to a new --plan binding while preserving same-origin reusable route/frame prefixes.
export function switchPlanPreservingPrefix(session, {
  designId = '', design_id = '', scenarioId = '', scenario_id = '',
  designHash = '', design_hash = '', projectId = '', url = '', root = workspace(),
} = {}) {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    const prevUrl = current.last_url || current.start_url || '';
    const nextUrl = String(url || prevUrl || '').trim();
    const sameOrigin = !prevUrl || !nextUrl || sameOriginOrHttpsUpgrade(nextUrl, prevUrl);
    Object.assign(current, {
      project_id: projectId || current.project_id || '',
      start_url: nextUrl,
      last_url: nextUrl || current.last_url || '',
      start_url_inherited: Boolean(nextUrl),
      mode: EXECUTION_MODES.EXECUTE,
      design_id: String(designId || design_id || '').trim(),
      scenario_id: String(scenarioId || scenario_id || '').trim(),
      design_hash: String(designHash || design_hash || '').trim(),
      steps: [],
      actions: [],
      turn: null,
      context: [],
      active_frames: [],
      step_count: 0,
      write_ops: 0,
      blocker: null,
      start_url_explicit: false,
      ...(!sameOrigin ? { path: null, entry: null } : {}),
      updated_at: new Date().toISOString(),
    });
    saveDraft(session, current, root);
    return current;
  }, root);
}

// End the data chain and mint fresh builtin values for the next piece of test data.
export function endChain(session, { root = workspace() } = {}) {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    Object.assign(current, { chain: [], builtins: null, token_values: {} });
    saveDraft(session, current, root);
  }, root);
}

// Count consecutive unresponsive-browser failures; any recorded step resets the streak.
export function noteEnvFailure(session, { root = workspace() } = {}) {
  if (!session) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.env_failures += 1;
    saveDraft(session, current, root);
    return current.env_failures;
  }, root);
}

export function compileDraftSteps(draft, { startUrl = '', explicitAssertions = null, allowLogin = false, caseId = '' } = {}) {
  if (draft?.design_id && draft.design_id !== caseId) {
    throw new Error('草稿已绑定 ' + draft.design_id + '，提交时须使用同一 case_id。');
  }
  const effectiveStartUrl = String(startUrl || draft?.start_url || '').trim();
  const rawSteps = Array.isArray(draft?.steps) ? draft.steps : (Array.isArray(draft?.actions) ? draft.actions : []);
  const isLoginDraft = allowLogin || looksLikeLoginDraft(draft) || rawSteps.some((s) => isRecord(s) && s.mode === 'login');
  if (!isLoginDraft) {
    assertNoExploratoryPackaging({
      mode: draft?.mode || '',
      steps: rawSteps,
      asLogin: false,
      hasStartBinding: Boolean(draft?.design_id || draft?.scenario_id || draft?.design_hash),
    });
  }
  const stripActionMode = (step) => {
    if (!isRecord(step) || Object.hasOwn(step, 'assertion') || !Object.hasOwn(step, 'mode')) return step;
    const { mode: _ignoredMode, ...rest } = step;
    return rest;
  };
  const compacted = compactReplaySteps({ start_url: effectiveStartUrl, steps: rawSteps }).map(stripActionMode);
  let tailStart = compacted.length;
  while (tailStart > 0 && isRecord(compacted[tailStart - 1]) && Object.hasOwn(compacted[tailStart - 1], 'assertion')) tailStart -= 1;
  const actions = compacted.slice(0, tailStart);
  const assertions = [...compacted.slice(tailStart), ...(Array.isArray(explicitAssertions) ? explicitAssertions : [])];
  const finalActions = actions.length > 0
    ? actions
    : (!isLoginDraft && effectiveStartUrl && assertions.length > 0 ? [{ action: 'goto', url: effectiveStartUrl }] : []);
  return { start_url: effectiveStartUrl, actions: finalActions, assertions };
}

export function gateOfDraft(draft) {
  const hydrated = hydrateDraft(draft?.session || '', draft);
  if (hydrated.blocker) {
    return { gate: 'BLOCKED', can_stop: true, write_ops: hydrated.write_ops, step_count: hydrated.steps.length, blocker: hydrated.blocker, session: hydrated.session };
  }
  if (hydrated.write_ops > 0) {
    return { gate: 'PENDING_VERIFY', can_stop: false, write_ops: hydrated.write_ops, step_count: hydrated.steps.length, blocker: null, session: hydrated.session };
  }
  return { gate: 'READ_ONLY', can_stop: true, write_ops: 0, step_count: hydrated.steps.length, blocker: null, session: hydrated.session };
}

export function findDraftForHostSession(hostSessionId, {
  taskSessionId = null, task_session_id = null,
  agentId = null, agent_id = null,
  bindingId = null, binding_id = null,
  projectId = null, project_id = null,
  root = workspace(),
} = {}) {
  const hostId = String(hostSessionId || '').trim();
  const taskId = String(taskSessionId ?? task_session_id ?? '').trim();
  const wantedAgentId = String(agentId ?? agent_id ?? '').trim();
  const wantedBindingId = String(bindingId ?? binding_id ?? '').trim();
  const projId = String(projectId ?? project_id ?? '').trim();
  if (!hostId && !taskId && !wantedAgentId && !wantedBindingId) return null;
  const folder = draftsDir(root);
  if (!existsSync(folder)) return null;
  const expectedDshSess = hostId ? `dsh-${createHash('sha256').update(JSON.stringify(hostId)).digest('hex').slice(0, 12)}` : '';
  const candidates = [];
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.json')) continue;
    let draft;
    try { draft = hydrateDraft(name.slice(0, -5), JSON.parse(readFileSync(join(folder, name), 'utf8'))); } catch { continue; }
    if (wantedAgentId && draft.agent_id !== wantedAgentId) continue;
    if (wantedBindingId && draft.binding_id && draft.binding_id !== wantedBindingId) continue;
    if (projId && draft.project_id && draft.project_id !== projId) continue;
    const hostMatched = Boolean(hostId) && (
      draft.host_session_id === hostId
      || (!draft.host_session_id && !wantedAgentId && draft.session === expectedDshSess)
    );
    const taskMatched = Boolean(taskId) && draft.task_session_id === taskId && (!hostId || !draft.host_session_id || draft.host_session_id === hostId);
    const agentMatched = Boolean(wantedAgentId) && draft.agent_id === wantedAgentId && (!hostId || !draft.host_session_id || draft.host_session_id === hostId);
    const bindingMatched = Boolean(wantedBindingId) && draft.binding_id === wantedBindingId && (!hostId || !draft.host_session_id || draft.host_session_id === hostId);
    if (!hostMatched && !taskMatched && !agentMatched && !bindingMatched) continue;
    const activeScore = (draft.write_ops > 0 || draft.blocker ? 4 : 0)
      + (draft.steps.length > 0 ? 2 : 0)
      + (wantedBindingId && draft.binding_id === wantedBindingId ? 3 : 0)
      + (taskId && draft.task_session_id === taskId ? 1 : 0);
    candidates.push({ draft, activeScore, updatedAt: draft.updated_at || '' });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.activeScore - a.activeScore || b.updatedAt.localeCompare(a.updatedAt));
  return candidates[0].draft;
}

export function clearDraftWritesForScope({ projectId = '', taskSessionId = '', agentId = '', root = workspace() } = {}) {
  const folder = draftsDir(root);
  if (!existsSync(folder) || (!projectId && !taskSessionId && !agentId)) return 0;
  let cleared = 0;
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.json')) continue;
    const sess = name.slice(0, -5);
    const draft = readDraft(sess, { root });
    if (agentId && draft.agent_id !== agentId) continue;
    if (projectId && draft.project_id && draft.project_id !== projectId) continue;
    if (taskSessionId && draft.task_session_id && draft.task_session_id !== taskSessionId) continue;
    if (!draft.project_id && !draft.task_session_id && !draft.agent_id) continue;
    if (draft.write_ops > 0) {
      resetAfterSubmit(sess, { root });
      cleared += 1;
    }
  }
  return cleared;
}

export function recordCaptchaStep(session, {
  target = '', targetLocators = null, image = '', imageLocators = null, projectId = '', root = workspace(), ...meta
} = {}) {
  if (!session) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (projectId && !current.project_id) current.project_id = projectId;
    if (REF_TOKEN_RE.test(String(target || '').trim())) {
      validateActionRef(current, target, { currentUrl: current.last_url, root });
    }
    if (REF_TOKEN_RE.test(String(image || '').trim())) {
      validateActionRef(current, image, { currentUrl: current.last_url, root });
    }
    const fieldTarget = normalizeStepTarget(target, targetLocators, current.refs);
    const imgTarget = normalizeStepTarget(image, imageLocators, current.refs);
    if (!fieldTarget?.locators?.length || !imgTarget?.locators?.length) return current.steps.length;
    current.steps.push({ action: 'captcha', locators: fieldTarget.locators, image: imgTarget.locators });
    current.write_ops += 1;
    current.blocker = null;
    current.actions = current.steps;
    current.step_count = current.steps.length;
    applyMeta(current, { projectId, ...meta });
    saveDraft(session, current, root);
    return current.steps.length;
  }, root);
}

function draftSiteKey(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return '';
  try { return new URL(url.trim()).host.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

export function clearProjectDrafts(projectId, {
  sites = [], session = '',
  hostSessionId = '', host_session_id = '',
  taskSessionId = '', task_session_id = '',
  agentId = '', agent_id = '',
  bindingId = '', binding_id = '',
  keepSession = '', keep_session = '',
  root = workspace(),
} = {}) {
  const dir = draftsDir(root);
  if (!existsSync(dir)) return 0;
  const wantedSites = new Set((sites || []).map((s) => String(s || '').toLowerCase().replace(/^www\./, '')).filter(Boolean));
  const safeSess = session ? String(session).replace(SAFE_SESSION, '_') : '';
  const wantedHostId = String(hostSessionId || host_session_id || '').trim();
  const safeWantedHost = wantedHostId ? wantedHostId.replace(SAFE_SESSION, '_') : '';
  const wantedTaskId = String(taskSessionId || task_session_id || '').trim();
  const safeWantedTask = wantedTaskId ? wantedTaskId.replace(SAFE_SESSION, '_') : '';
  const wantedAgentId = String(agentId || agent_id || '').trim();
  const wantedBindingId = String(bindingId || binding_id || '').trim();
  const keepSess = String(keepSession || keep_session || '').trim();
  const safeKeepSess = keepSess ? keepSess.replace(SAFE_SESSION, '_') : '';
  let cleared = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') || name.endsWith('.tmp')) continue;
      const key = name.slice(0, -5);
      const draft = readDraft(key, { root });
      if (keepSess && (key === safeKeepSess || draft.session === keepSess)) continue;
      if (wantedAgentId && draft.agent_id !== wantedAgentId) continue;
      if (wantedTaskId) {
        if (draft.task_session_id) {
          if (draft.task_session_id !== wantedTaskId) continue;
        } else if (draft.session !== wantedTaskId && key !== safeWantedTask) {
          continue;
        }
      }
      if (wantedBindingId && draft.binding_id !== wantedBindingId) continue;
      if (wantedHostId && draft.host_session_id && draft.host_session_id !== wantedHostId) continue;
      const site = draftSiteKey(draft.last_url || draft.start_url);
      if (projectId && draft.project_id && draft.project_id !== projectId && !(site && wantedSites.has(site))) continue;
      const matched = Boolean(projectId && draft.project_id === projectId)
        || Boolean(wantedAgentId && draft.agent_id === wantedAgentId)
        || Boolean(wantedTaskId && (draft.task_session_id === wantedTaskId || draft.session === wantedTaskId || key === safeWantedTask))
        || Boolean(wantedHostId && (draft.host_session_id === wantedHostId || draft.session === wantedHostId || key === safeWantedHost || key === `dsh_${safeWantedHost}`))
        || Boolean(wantedBindingId && draft.binding_id === wantedBindingId)
        || Boolean(safeSess && (key === safeSess || key === `dsh_${safeSess}` || draft.session === session || draft.host_session_id === session || draft.task_session_id === session))
        || Boolean(site && wantedSites.has(site));
      if (!matched) continue;
      const hadSteps = draft.steps.length > 0;
      clearDraft(draft.session || key, { keepContext: true, projectId: projectId || '', root });
      if (hadSteps) cleared += 1;
    }
  } catch { /* Ignore transient errors while resetting exploratory drafts. */ }
  return cleared;
}
