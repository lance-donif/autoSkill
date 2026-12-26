import { textOrEmpty } from './core/text.mts';
import { fromBrowserLoopbackUrl } from './browser-config.mts';
// Per-session single-track draft recorder and physical execution gate for raw browser actions.
import { randomUUID } from 'node:crypto';
import { withNamedLock } from './locking.mts';
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJsonStrict, shortSha256 } from './files.mts';
import { routeKey } from './observed-testids.mts';
import { workspace } from './paths.mts';
import * as candidatePublication from './candidate-publication-core.mts';
import * as database from './database.mts';
import * as projects from './projects.mts';
import { sameOriginOrHttpsUpgrade } from './recorder/navigation.mts';
import { compactReplaySteps, mergeDeltaRefs, parseSnapshotArgs, RecordError } from './recorder/session-primitives.mts';
import * as secrets from './secrets.mts';
import * as testScope from './test-scope.mts';
import {
  assertFormalRecordingStart,
  assertNoExploratoryPackaging,
  assertWorkflowGate,
  classifyAction,
  EXECUTION_MODES,
  EXPLORATION_ACTIONS,
  getLifecycle,
} from './testing/index.mts';

export interface LocatorSpec {
  by: string;
  role?: string;
  name?: string;
  value?: string;
  nth?: number;
  [key: string]: unknown;
}

export interface RefEntry {
  role: string;
  name: string;
  nth?: number;
  in_dialog?: boolean;
  [key: string]: unknown;
}

export interface ExposedRefEntry {
  role?: string;
  name?: string;
  url?: string;
  rev?: number;
  stale?: boolean;
  stale_reason?: string;
  [key: string]: unknown;
}

export interface FrameSegment {
  locators: unknown[];
  frame_url?: string;
}

export interface LoginDraft {
  start_url: string;
  landed_url: string;
  steps: Record<string, unknown>[];
}

export interface DraftEntry {
  route: string;
  actions: Record<string, unknown>[];
  frame_selector?: string;
  start_url?: string;
}

export interface Draft {
  turn: unknown;
  session: string;
  host_session_id: string;
  task_session_id: string;
  agent_id: string;
  binding_id: string;
  project_id: string;
  mode: string;
  design_id: string;
  scenario_id: string;
  design_hash: string;
  start_url: string;
  last_url: string;
  start_url_inherited: boolean;
  steps: Record<string, unknown>[];
  actions: Record<string, unknown>[];
  step_count: number;
  refs: Record<string, RefEntry | Record<string, unknown>>;
  snapshot_rev: number;
  exposed_rev: number;
  exposed_refs: Record<string, ExposedRefEntry>;
  context: unknown[];
  active_frames: FrameSegment[];
  secrets: string[];
  write_ops: number;
  login_draft: LoginDraft | null;
  blocker: Record<string, unknown> | null;
  builtins: Record<string, unknown> | null;
  token_values: Record<string, unknown>;
  chain: Record<string, unknown>[];
  path: Record<string, unknown> | null;
  entry: DraftEntry | null;
  start_url_explicit: boolean;
  env_failures: number;
  unreported: number;
  updated_at: string;
}

export interface DraftMetaOptions {
  hostSessionId?: string;
  host_session_id?: string;
  taskSessionId?: string;
  task_session_id?: string;
  agentId?: string;
  agent_id?: string;
  bindingId?: string;
  binding_id?: string;
  projectId?: string;
  project_id?: string;
  secretsList?: string[] | null;
  mode?: string;
  designId?: string;
  design_id?: string;
  scenarioId?: string;
  scenario_id?: string;
  designHash?: string;
  design_hash?: string;
  startUrl?: string;
  start_url?: string;
  lastUrl?: string;
  last_url?: string;
  isLogin?: boolean;
  is_login?: boolean;
  as_login?: boolean;
  taskId?: string;
  task_id?: string;
  session?: string;
  root?: string;
  found?: ActionFoundInfo | null;
  draft?: Draft;
  planSwitch?: boolean;
  preservePrefix?: boolean;
  [key: string]: unknown;
}

export interface ActionFoundInfo {
  role?: string;
  name?: string;
  text?: string;
  selector?: string;
  locators?: LocatorSpec[];
  in_dialog?: boolean;
  editable?: boolean;
  checkable?: boolean;
  href?: string;
  [key: string]: unknown;
}

interface CodedError extends Error {
  code?: string;
}

function asRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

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

const normRefRole = (entry: unknown): string => String(asRecord(entry) ? (entry.role ?? '') : '').trim();
const normRefName = (entry: unknown): string => String(asRecord(entry) ? (entry.name ?? '') : '');

function urlOriginPath(rawUrl: unknown): string {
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

function normalizeSavedRefs(rawRefs: unknown): Record<string, RefEntry> {
  if (!asRecord(rawRefs)) return {};
  const counts = new Map<string, number>();
  const seen = new Map<string, number>();
  const entries = Object.entries(rawRefs).filter(
    (entry): entry is [string, Record<string, unknown> & { role: string }] => (
      asRecord(entry[1]) && typeof entry[1].role === 'string' && Boolean(entry[1].role)
    ),
  );
  for (const [, item] of entries) {
    const key = `${item.role}\0${textOrEmpty(item.name)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const normalized: Record<string, RefEntry> = {};
  for (const [id, item] of entries) {
    const name = typeof item.name === 'string' ? item.name : '';
    const key = `${item.role}\0${name}`;
    const idx = seen.get(key) ?? 0;
    seen.set(key, idx + 1);
    normalized[String(id).replace(/^@/, '')] = {
      ...item,
      role: item.role,
      name,
      ...((counts.get(key) ?? 0) > 1 ? { nth: idx } : {}),
    };
  }
  return normalized;
}

function parseRoleValue(value: string): LocatorSpec | null {
  const trimmed = String(value || '').trim();
  const bracket = /^([A-Za-z][A-Za-z0-9_-]*)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*?))(?:\s+[is])?\s*\](?:\[.*\])?$/i.exec(trimmed);
  if (bracket) {
    const role = (bracket[1] ?? '').trim();
    const name = (bracket[2] ?? bracket[3] ?? bracket[4] ?? '').trim();
    return role ? { by: 'role', role, ...(name ? { name } : {}) } : null;
  }
  const colon = value.indexOf(':');
  const role = (colon === -1 ? value : value.slice(0, colon)).trim();
  const name = colon === -1 ? '' : value.slice(colon + 1);
  return role ? { by: 'role', role, ...(name ? { name } : {}) } : null;
}

function parseExplicitTarget(text: string): { locators: LocatorSpec[] } {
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

const safeSessionKey = (session: unknown): string => String(session || '').replace(SAFE_SESSION, '_') || 'default';
const draftsDir = (root: string = workspace()): string => join(root, '.local', 'browser-drafts');
const draftFile = (session: unknown, root: string = workspace()): string => join(draftsDir(root), `${safeSessionKey(session)}.json`);

export function hasDraft(session: unknown, { root = workspace() }: { root?: string } = {}): boolean {
  return Boolean(session) && existsSync(draftFile(session, root));
}

function hydrateDraft(session: unknown, data: unknown = null): Draft {
  const rec: Record<string, unknown> = asRecord(data) ? data : {};
  const rawSteps = Array.isArray(rec.steps) ? rec.steps : (Array.isArray(rec.actions) ? rec.actions : []);
  const steps: Record<string, unknown>[] = rawSteps.map((item) => (asRecord(item) ? item : {}));
  const blocker: Record<string, unknown> | null = asRecord(rec.blocker)
    ? rec.blocker
    : (typeof rec.blocker === 'string' && rec.blocker ? { category: 'environment', reason: rec.blocker } : null);
  const rawSnapshotRev = rec.snapshot_rev;
  const rawExposedRev = rec.exposed_rev;
  const rawWriteOps = rec.write_ops;
  const rawEnvFailures = rec.env_failures;
  const rawUnreported = rec.unreported;
  const loginDraft = asRecord(rec.login_draft) && Array.isArray(rec.login_draft.steps) && rec.login_draft.steps.length > 0
    ? {
      start_url: typeof rec.login_draft.start_url === 'string' ? rec.login_draft.start_url : '',
      landed_url: typeof rec.login_draft.landed_url === 'string' ? rec.login_draft.landed_url : '',
      steps: rec.login_draft.steps.map((item) => (asRecord(item) ? item : {})),
    }
    : null;
  const activeFrames: FrameSegment[] = Array.isArray(rec.active_frames)
    ? rec.active_frames.filter(asRecord).map((seg) => ({
      locators: Array.isArray(seg.locators) ? seg.locators : [],
      ...(typeof seg.frame_url === 'string' && seg.frame_url ? { frame_url: seg.frame_url } : {}),
    }))
    : [];
  const entry: DraftEntry | null = asRecord(rec.entry) && typeof rec.entry.route === 'string' && Array.isArray(rec.entry.actions)
    ? {
      route: rec.entry.route,
      actions: rec.entry.actions.filter(asRecord),
      ...(typeof rec.entry.frame_selector === 'string' && rec.entry.frame_selector ? { frame_selector: rec.entry.frame_selector } : {}),
      ...(typeof rec.entry.start_url === 'string' && rec.entry.start_url ? { start_url: rec.entry.start_url } : {}),
    }
    : null;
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
    refs: asRecord(rec.refs) ? { ...rec.refs } as Record<string, RefEntry | Record<string, unknown>> : {},
    snapshot_rev: typeof rawSnapshotRev === 'number' && Number.isInteger(rawSnapshotRev) && rawSnapshotRev >= 0 ? rawSnapshotRev : 0,
    exposed_rev: typeof rawExposedRev === 'number' && Number.isInteger(rawExposedRev) && rawExposedRev >= 0 ? rawExposedRev : 0,
    exposed_refs: asRecord(rec.exposed_refs) ? { ...rec.exposed_refs } as Record<string, ExposedRefEntry> : {},
    context: Array.isArray(rec.context) ? [...rec.context] : [],
    active_frames: activeFrames,
    secrets: Array.isArray(rec.secrets) ? rec.secrets.map(String) : [],
    write_ops: typeof rawWriteOps === 'number' && Number.isInteger(rawWriteOps) && rawWriteOps > 0 ? rawWriteOps : 0,
    login_draft: loginDraft,
    blocker,
    builtins: asRecord(rec.builtins) ? { ...rec.builtins } : null,
    token_values: asRecord(rec.token_values) ? { ...rec.token_values } : {},
    chain: Array.isArray(rec.chain) ? rec.chain.filter(asRecord) : [],
    path: asRecord(rec.path) && typeof rec.path.case_id === 'string' && rec.path.case_id ? { ...rec.path } : null,
    entry,
    start_url_explicit: Boolean(rec.start_url_explicit),
    env_failures: typeof rawEnvFailures === 'number' && Number.isInteger(rawEnvFailures) && rawEnvFailures > 0 ? rawEnvFailures : 0,
    unreported: typeof rawUnreported === 'number' && Number.isInteger(rawUnreported) && rawUnreported > 0 ? rawUnreported : 0,
    updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : '',
  };
}

const TEMPLATE_SKIP_KEYS = new Set(['action', 'assertion', 'by', 'role', 'key', 'key_target', 'recording_result', 'oracle', 'url', 'frame_url', 'files', 'response', 'mode', 'attribute']);

function sameFrameSegment(a: unknown, b: unknown): boolean {
  if (!asRecord(a) || !asRecord(b)) return false;
  const urlA = typeof a.frame_url === 'string' ? a.frame_url.trim() : '';
  const urlB = typeof b.frame_url === 'string' ? b.frame_url.trim() : '';
  if (urlA && urlB) return urlA === urlB;
  const locA = Array.isArray(a.locators) && asRecord(a.locators[0]) ? a.locators[0] : null;
  const locB = Array.isArray(b.locators) && asRecord(b.locators[0]) ? b.locators[0] : null;
  const valA = locA?.value ? String(locA.value) : '';
  const valB = locB?.value ? String(locB.value) : '';
  return Boolean(valA && valB && valA === valB);
}

// Emit explicit frame_enter / frame_exit steps when transitioning between frame scopes, returning only non-frame context.
function syncActiveFrames(current: Draft, fullContext: unknown): Record<string, unknown>[] {
  const ctx = Array.isArray(fullContext) ? fullContext.filter(asRecord) : [];
  const nextFrames: FrameSegment[] = ctx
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
      if (!seg) continue;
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
function templatizeStep(step: Record<string, unknown>, tokenValues: unknown): Record<string, unknown> {
  const pairs = Object.entries(asRecord(tokenValues) ? tokenValues : {})
    .filter((entry): entry is [string, string] => (
      typeof entry[1] === 'string' && entry[1].length >= 6 && /^\{\{[A-Za-z_][A-Za-z0-9_:]*\}\}$/.test(entry[0])
    ))
    .sort((a, b) => b[1].length - a[1].length);
  if (!pairs.length) return step;
  // A page that cuts a generated name short shows only the start of the value, then an ellipsis.
  const heads = pairs.filter(([token]) => /^\{\{(?:random|timestamp|timestamp_ms|uuid)\}\}$/.test(token));
  const cutShort = (text: string): string => {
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
  const visit = (value: unknown, key = ''): unknown => {
    if (TEMPLATE_SKIP_KEYS.has(key)) return value;
    if (typeof value === 'string') return cutShort(pairs.reduce((text, [token, live]) => text.split(live).join(token), value));
    if (Array.isArray(value)) return value.map((item) => visit(item));
    if (asRecord(value)) return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child, name)]));
    return value;
  };
  const result = visit(step);
  return asRecord(result) ? result : step;
}

export function looksLikeLoginDraft(draft: Partial<Draft> | null | undefined): boolean {
  if (!draft || !Array.isArray(draft.steps) || draft.steps.length === 0) return false;
  if (/login|signin|sign-in|auth|passport|sso/i.test(String(draft.start_url || ''))) return true;
  return draft.steps.some((step) => asRecord(step) && (
    step.action === 'captcha'
    || (typeof step.action === 'string'
      && ['fill', 'type'].includes(step.action)
      && Array.isArray(step.locators)
      && step.locators.some((loc) => asRecord(loc) && /pass|pwd|密码|口令/i.test(`${loc.value || ''} ${loc.name || ''}`)))
  ));
}

export function readDraft(session: unknown, { root = workspace() }: { root?: string } = {}): Draft {
  const file = draftFile(session, root);
  if (!existsSync(file)) return hydrateDraft(session);
  try { return hydrateDraft(session, readJsonStrict(file)); } catch { return hydrateDraft(session); }
}

const EMPTY_CASE_CONTEXT = { mode: '', design_id: '', scenario_id: '', design_hash: '' };

export function clearDraft(session: unknown, {
  keepContext = false,
  explicitRestart = false,
  clearPrefix = false,
  projectId = '',
  root = workspace(),
}: {
  keepContext?: boolean;
  explicitRestart?: boolean;
  clearPrefix?: boolean;
  projectId?: string;
  root?: string;
} = {}): number {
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
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const file = draftFile(session, root);
    try { if (existsSync(file)) unlinkSync(file); } catch { /* Ignore missing/locked draft file. */ }
  }, root);
  return 0;
}

function markCrossPathExposedStale(draft: Draft, cleanUrl: string): void {
  const curPath = urlOriginPath(cleanUrl);
  if (!curPath || !asRecord(draft.exposed_refs)) return;
  for (const [id, exp] of Object.entries(draft.exposed_refs)) {
    if (!asRecord(exp)) continue;
    const expPath = urlOriginPath(exp.url);
    if (expPath && expPath !== curPath) {
      draft.exposed_refs[id] = { ...exp, stale: true, stale_reason: 'url_changed' };
    }
  }
}

export function updateSnapshot(
  session: unknown,
  { refs = null, url = '', projectId = '', root = workspace(), ...meta }: DraftMetaOptions & { refs?: unknown; url?: string; projectId?: string; root?: string } = {},
): void {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    const cleanUrl = typeof url === 'string' && /^https?:\/\//i.test(url.trim()) ? url.trim() : '';
    applyMeta(current, { projectId, ...meta });
    if (refs && asRecord(refs)) current.refs = normalizeSavedRefs(refs);
    if (!current.start_url && current.steps.length === 0 && cleanUrl) current.start_url = cleanUrl;
    if (cleanUrl) {
      current.last_url = cleanUrl;
      markCrossPathExposedStale(current, cleanUrl);
    }
    current.updated_at = new Date().toISOString();
    saveDraft(session, current, root);
  }, root);
}

function applyMeta(draft: Draft, {
  hostSessionId = '', host_session_id = '',
  taskSessionId = '', task_session_id = '',
  agentId = '', agent_id = '',
  bindingId = '', binding_id = '',
  projectId = '', project_id = '',
  secretsList = null,
  mode = '', designId = '', design_id = '', scenarioId = '', scenario_id = '', designHash = '', design_hash = '',
  startUrl = '', start_url = '', lastUrl = '', last_url = '',
}: DraftMetaOptions = {}): void {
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

export function recordDraftMetadata(
  session: unknown,
  { root = workspace(), ...meta }: DraftMetaOptions = {},
): Draft | null {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current;
  }, root);
}

export function syncExposedRefs(
  target: unknown,
  result: unknown,
  parsed: Record<string, unknown> = {},
  { silent = false, url = '' }: { silent?: boolean; url?: string } = {},
): Record<string, ExposedRefEntry> {
  if (!asRecord(target)) return {};
  const res = asRecord(result) ? result : {};
  const isPartial = Boolean(parsed.partial || res.partial || parsed.delta || parsed.selector);
  const rawRev = target.snapshot_rev;
  const nextRev = (typeof rawRev === 'number' && Number.isInteger(rawRev) && rawRev >= 0 ? rawRev : 0) + 1;
  target.snapshot_rev = nextRev;

  const rawUrl = url || res.url || res.origin || target.last_url || '';
  const cleanUrl = typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim()) ? rawUrl.trim() : '';
  const curPath = urlOriginPath(cleanUrl);
  const currentRefs = asRecord(target.refs) ? target.refs : {};
  const prevExposed = asRecord(target.exposed_refs) ? target.exposed_refs : {};
  const nextExposed: Record<string, ExposedRefEntry> = {};

  for (const [id, exp] of Object.entries(prevExposed)) {
    if (!asRecord(exp)) continue;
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
    if (res.unchanged === true) {
      target.exposed_refs = nextExposed;
      return nextExposed;
    }
    const exposedIds = new Set<string>();
    if (typeof res.snapshot === 'string') {
      for (const match of res.snapshot.matchAll(EXPOSED_REF_RE)) {
        if (match[1]) exposedIds.add(match[1]);
      }
    } else if (asRecord(res.refs)) {
      for (const id of Object.keys(res.refs)) {
        exposedIds.add(String(id).replace(/^@/, ''));
      }
    }
    const refreshed: Record<string, ExposedRefEntry> = isPartial ? nextExposed : {};
    for (const id of exposedIds) {
      const live = currentRefs[id];
      if (!asRecord(live)) continue;
      refreshed[id] = {
        role: normRefRole(live),
        name: normRefName(live),
        url: cleanUrl,
        rev: nextRev,
      };
    }
    target.exposed_refs = refreshed;
    return refreshed;
  }

  target.exposed_refs = nextExposed;
  return nextExposed;
}

export function validateActionRef(
  sessionOrDraft: unknown,
  token: unknown,
  { currentUrl = '', root = workspace() }: { currentUrl?: string; root?: string } = {},
): { ok: true; is_ref: boolean; id: string | null; ref: Record<string, unknown> | null; snapshot_rev?: number } {
  const text = textOrEmpty(token).trim();
  const match = REF_TOKEN_RE.exec(text);
  if (!match || !match[1]) return { ok: true, is_ref: false, id: null, ref: null };
  const id = match[1];
  const display = `@${id}`;
  const draft: Record<string, unknown> = typeof sessionOrDraft === 'string'
    ? readDraft(sessionOrDraft, { root }) as unknown as Record<string, unknown>
    : (asRecord(sessionOrDraft) ? sessionOrDraft : hydrateDraft('') as unknown as Record<string, unknown>);
  const refs = asRecord(draft.refs) ? draft.refs : {};
  const live = refs[id];
  if (!asRecord(live)) {
    throw new RecordError(
      `引用 ${display} 已失效或不存在；请先重新运行 snapshot 或 snapshot --grep 获取最新 @编号`,
      { code: 'stale_ref', details: { ref: display, reason: 'missing_ref', snapshot_rev: draft.snapshot_rev ?? 0 } },
    );
  }
  const exposedMap = asRecord(draft.exposed_refs) ? draft.exposed_refs : null;
  const exposed = exposedMap && asRecord(exposedMap[id]) ? exposedMap[id] : null;
  if (exposed) {
    const roleMismatch = normRefRole(exposed) !== normRefRole(live);
    const nameMismatch = normRefName(exposed) !== normRefName(live);
    const expPath = urlOriginPath(exposed.url);
    const effectiveUrl = currentUrl || String(draft.last_url || '');
    const curPath = urlOriginPath(effectiveUrl);
    const urlChanged = Boolean(expPath && curPath && expPath !== curPath);

    if (urlChanged || exposed.stale_reason === 'url_changed') {
      throw new RecordError(
        `引用 ${display} 来自旧页面 ${expPath || String(exposed.url || '')}（当前位于 ${curPath || effectiveUrl || '新路径'}），跨路径导航后旧 @编号已失效；请先重新运行 snapshot 或 snapshot --grep`,
        {
          code: 'stale_ref',
          details: {
            ref: display,
            reason: 'url_changed',
            snapshot_url: exposed.url || '',
            current_url: effectiveUrl,
            exposed_rev: exposed.rev ?? draft.exposed_rev ?? 0,
            snapshot_rev: draft.snapshot_rev ?? 0,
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
          exposed_rev: exposed.rev ?? draft.exposed_rev ?? 0,
          snapshot_rev: draft.snapshot_rev ?? 0,
        },
      });
    }
  }
  const snapRev = typeof draft.snapshot_rev === 'number' ? draft.snapshot_rev : 0;
  return { ok: true, is_ref: true, id, ref: live, snapshot_rev: snapRev };
}

const LOGIN_HINT_RE = /账号|用户名|邮箱|手机|密码|口令|登录|登\s*录|验证码|username|account|user|email|phone|pass|pwd|login|sign[-\s]*in|captcha/i;
const NAV_CLICK_ROLES = new Set(['link', 'tab', 'menuitem', 'treeitem']);
const MODAL_DISMISS_SELECTOR_RE = /layui-layer(?:-btn\d*|-close\d*)?|el-dialog__close|el-message-box__btns|ant-modal-close|modal-(?:close|dismiss|ok)|dialog-(?:close|dismiss)|notice-close|popup-close/i;
const MODAL_DISMISS_LABEL_RE = /^(?:确定|知道了|我知道了|关闭|好的|明白了|跳过|稍后再说|暂不处理|不再提示|×|✕|x|ok|got it|close|dismiss|skip)$/i;

export function isModalDismissalStep(
  op: unknown,
  args: unknown[] = [],
  found: ActionFoundInfo | null = null,
  current: Draft | null = null,
): boolean {
  const normalizedOp = String(op || '').trim().toLowerCase();
  if (normalizedOp === 'press') {
    const key = String(args.length >= 3 ? args[2] : (args[1] || '')).trim();
    return /^escape|esc$/i.test(key);
  }
  if (normalizedOp !== 'click') return false;
  const rawTgt = String(args[1] || '').trim();
  const refRaw = REF_TOKEN_RE.test(rawTgt) ? current?.refs[rawTgt.replace(/^@/, '')] : null;
  const refEntry = asRecord(refRaw) ? refRaw : null;
  const locatorHay = [
    rawTgt,
    String(found?.selector || ''),
    ...(Array.isArray(found?.locators) ? found.locators.map((l) => `${l.value || ''} ${l.name || ''}`) : []),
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

function hasSavedOrStagedLogin(projectId: string, root: string): boolean {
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

function pageHasLoginFormRefs(refs: unknown): boolean {
  if (!asRecord(refs)) return false;
  return Object.values(refs).some((entry) => {
    if (!asRecord(entry)) return false;
    const label = String(entry.name || '').trim();
    const role = String(entry.role || '').trim().toLowerCase();
    if (/密码|口令|password|passwd|pwd|验证码|captcha/i.test(`${label} ${role}`)) return true;
    return role === 'button' && /^(?:登\s*录|立即登录|账号登录|安全登录|sign\s*in|log\s*in|sso\s*login)$/i.test(label);
  });
}

export function isLoginInteraction(
  op: unknown,
  args: unknown[] = [],
  found: ActionFoundInfo | null = null,
  current: Draft | null = null,
  opts: DraftMetaOptions = {},
): boolean {
  if (opts.isLogin ?? opts.is_login ?? opts.as_login) return true;
  if (op === 'captcha' || looksLikeLoginDraft(current)) return true;
  const curUrl = String(current?.last_url || current?.start_url || '');
  if (/login|signin|sign-in|auth|passport|sso/i.test(curUrl)) return true;
  const projectId = String(opts.projectId || current?.project_id || '').trim();
  const root = opts.root ?? workspace();
  if (hasSavedOrStagedLogin(projectId, root)) return false;
  if (pageHasLoginFormRefs(current?.refs)) return true;
  const rawTgt = String(args[1] || '');
  const refRaw = REF_TOKEN_RE.test(rawTgt) ? current?.refs[rawTgt.replace(/^@/, '')] : null;
  const refEntry = asRecord(refRaw) ? refRaw : null;
  const combined = `${rawTgt} ${found?.name || ''} ${String(refEntry?.name || '')}`;
  return LOGIN_HINT_RE.test(combined);
}

function isPureNavigationStep(
  op: string,
  args: unknown[] = [],
  found: ActionFoundInfo | null = null,
  current: Draft | null = null,
): boolean {
  if (EXPLORATION_ACTIONS.has(String(op || '').toLowerCase())) return true;
  if (op === 'assert') return false;
  if (!isWriteOperation(op, args, found)) return true;
  if (op !== 'click') return false;
  const foundRole = String(found?.role || '').toLowerCase();
  if (NAV_CLICK_ROLES.has(foundRole)) return true;
  const rawTgt = String(args[1] || '').trim();
  if (REF_TOKEN_RE.test(rawTgt)) {
    const refRaw = current?.refs[rawTgt.replace(/^@/, '')];
    const refRole = String(asRecord(refRaw) ? (refRaw.role || '') : '').toLowerCase();
    if (NAV_CLICK_ROLES.has(refRole)) return true;
  }
  return false;
}

export interface FrozenDraftDesign {
  project_id: string;
  task_id: string;
  design_version: string | number;
  design_hash: string;
  active_case_id: string | null;
}

export function resolveFrozenDraftDesign(projectId: unknown, opts: DraftMetaOptions = {}): FrozenDraftDesign | null {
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
  const seen = new Set<string>();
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
  let scopeBypassForbidden = false;
  for (const tid of seen) {
    const lc = getLifecycle(pid, { taskId: tid, session: tid, root });
    if (lc.coverage_mode === 'full_coverage') {
      scopeBypassForbidden = true;
      break;
    }
  }
  if (!scopeBypassForbidden) {
    try {
      const invExists = database.withConnection((conn) => {
        const hasPages = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_pages'").get();
        if (hasPages && conn.prepare('SELECT 1 AS ok FROM inventory_pages WHERE project_id = ? LIMIT 1').get(pid)) {
          return true;
        }
        const hasSrc = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_sources'").get();
        return Boolean(hasSrc && conn.prepare('SELECT 1 AS ok FROM inventory_sources WHERE project_id = ? LIMIT 1').get(pid));
      }, { root, readOnly: true });
      if (invExists) scopeBypassForbidden = true;
    } catch { /* ignore when db does not exist yet */ }
  }
  if (scopeBypassForbidden) return null;
  const scoped =
    (hostId || taskSess
      ? testScope.readScope(testScope.taskKey(pid, hostId, taskSess), { root })
      : null) ?? testScope.readScope(pid, { root });
  if (scoped?.items?.length) {
    const firstUndone = (scoped.items as Array<Record<string, unknown>>).find((i) => !i.done);
    return {
      project_id: pid,
      task_id: taskSess || hostId || 'default',
      design_version: 1,
      design_hash: 'scope-registered',
      active_case_id: typeof firstUndone?.case_id === 'string' ? firstUndone.case_id : null,
    };
  }
  return null;
}

export function assertFormalBrowserWriteAllowed(
  sessionOrArgs: unknown,
  opOrOpts?: unknown,
  maybeArgs: unknown[] = [],
  maybeOpts: DraftMetaOptions = {},
): { allowed: true; mode: string; login?: boolean; modal_dismiss?: boolean; frozen?: FrozenDraftDesign | null } {
  let session: unknown = sessionOrArgs;
  let op = String(opOrOpts || '');
  let args: unknown[] = maybeArgs;
  let opts: DraftMetaOptions = maybeOpts;
  if (Array.isArray(sessionOrArgs)) {
    args = sessionOrArgs;
    op = String(sessionOrArgs[0] || '').trim().toLowerCase();
    opts = asRecord(opOrOpts) ? opOrOpts as DraftMetaOptions : {};
    session = String(opts.session || '').trim();
  }
  const root = opts.root ?? workspace();
  const current = opts.draft ?? (session ? readDraft(session, { root }) : hydrateDraft(''));
  const requested = String(opts.mode || current.mode || '').trim().toLowerCase();
  if (isLoginInteraction(op, args, opts.found ?? null, current, { ...opts, root })) {
    return { allowed: true, mode: 'login', login: true };
  }
  if (op === 'assert') {
    const hasPriorLoginSteps = current.steps.some((s) => asRecord(s) && s.mode === 'login');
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
  if (requested === EXECUTION_MODES.EXPLORE) {
    assertWorkflowGate(op, {
      mode: EXECUTION_MODES.EXPLORE,
      is_write: isWriteOperation(op, args, opts.found ?? null),
      strict: true,
    });
    return { allowed: true, mode: EXECUTION_MODES.EXPLORE };
  }
  const projectId = String(opts.projectId || current.project_id || '').trim();
  const explicitHash = String(opts.designHash ?? opts.design_hash ?? current.design_hash ?? '').trim();
  const frozen = projectId
    ? resolveFrozenDraftDesign(projectId, {
        ...opts,
        taskSessionId: opts.taskSessionId || current.task_session_id,
        hostSessionId: opts.hostSessionId || current.host_session_id,
        session: current.session || String(session || ''),
        root,
      })
    : null;

  if (requested === EXECUTION_MODES.EXECUTE) {
    const boundDesign =
      String(opts.designId ?? opts.design_id ?? current.design_id ?? '').trim()
      || String(opts.scenarioId ?? opts.scenario_id ?? current.scenario_id ?? '').trim()
      || String(frozen?.active_case_id ?? '').trim();
    if (!boundDesign) {
      const err: CodedError = new Error('正式业务执行录制（mode: execute）必须绑定非空 case_id / design_id 或 scenario_id');
      err.code = 'MISSING_DESIGN_BINDING';
      throw err;
    }
  }
  if ((projectId || requested === EXECUTION_MODES.EXECUTE) && !frozen && !explicitHash) {
    const err: CodedError = new Error(
      '禁止在未冻结测试设计的情况下对页面执行正式业务写操作；请先通过 design.generate -> design.append -> design.review(freeze:true)（或 scope.set / plan.write）冻结测试设计并绑定用例后再执行。',
    );
    err.code = 'DESIGN_NOT_FROZEN';
    throw err;
  }
  return { allowed: true, mode: EXECUTION_MODES.EXECUTE, frozen };
}

function resolveOperationMode(
  op: string,
  current: Draft,
  opts: DraftMetaOptions = {},
  args: unknown[] = [],
  found: ActionFoundInfo | null = null,
): string {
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

function tagStepMode(step: Record<string, unknown>, stepMode: string): Record<string, unknown> {
  if (!asRecord(step) || Object.hasOwn(step, 'assertion')) return step;
  return { ...step, mode: stepMode };
}

export function planOpenMetadata(
  session: unknown,
  caseId: string,
  { projectId, taskSessionId, hostSessionId = '', root = workspace() }: {
    projectId: string;
    taskSessionId?: string;
    hostSessionId?: string;
    root?: string;
  },
): { mode: string; designId: string; scenarioId: string; designHash: string } {
  const current = readDraft(session, { root });
  if (current.steps.length) {
    const hasPassedAssert = current.steps.some(
      (step) => asRecord(step) && Object.hasOwn(step, 'assertion') && (!asRecord(step.recording_result) || step.recording_result.passed !== false),
    );
    const hasExecuteAction = current.steps.some(
      (step) => asRecord(step) && step.mode === EXECUTION_MODES.EXECUTE && !Object.hasOwn(step, 'assertion'),
    );
    const hasFormalWork = Boolean(
      current.write_ops > 0
      || hasPassedAssert
      || hasExecuteAction,
    );
    if (hasFormalWork) {
      const boundLabel = current.design_id ? `（已绑定 ${current.design_id}）` : '';
      throw new Error(`已有未提交草稿${boundLabel}，请先提交（case.submit）或执行 restart 清空草稿，再绑定用例 ${caseId}。`);
    }
    clearDraft(session, { keepContext: true, root });
  }
  const effectiveTaskId = String(taskSessionId || hostSessionId || '').trim();
  const { binding, mode } = assertFormalRecordingStart({ projectId, taskId: effectiveTaskId, caseId, root });
  if (!binding) {
    throw new Error(`未找到已冻结的用例绑定: ${caseId}`);
  }
  return { mode, designId: binding.case_id, scenarioId: binding.scenario_id, designHash: binding.design_hash };
}

function saveDraft(session: unknown, draft: Draft, root: string): void {
  const file = draftFile(session, root);
  let tmp = '';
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
      ...(draft.active_frames.length ? { active_frames: draft.active_frames } : {}),
      secrets: draft.secrets || [],
      write_ops: draft.write_ops || 0, blocker: draft.blocker || null,
      ...(draft.unreported ? { unreported: draft.unreported } : {}),
      ...(draft.login_draft ? { login_draft: draft.login_draft } : {}),
      ...(draft.builtins ? { builtins: draft.builtins } : {}),
      ...(draft.token_values && Object.keys(draft.token_values).length ? { token_values: draft.token_values } : {}),
      ...(draft.chain.length ? { chain: draft.chain } : {}),
      ...(draft.path ? { path: draft.path } : {}),
      ...(draft.entry ? { entry: draft.entry } : {}),
      ...(draft.start_url_explicit ? { start_url_explicit: true } : {}),
      ...(draft.env_failures ? { env_failures: draft.env_failures } : {}),
      updated_at: draft.updated_at || new Date().toISOString(),
    };
    tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
    tmp = '';
  } catch {
    if (tmp) {
      try { unlinkSync(tmp); } catch { /* Ignore temp cleanup errors. */ }
    }
    /* Draft persistence must never fail live browser interactions. */
  }
}

function normalizeStepTarget(
  rawTarget: unknown,
  locators: unknown,
  refs: Record<string, RefEntry | Record<string, unknown>> = {},
): { locators: unknown[] } | null {
  if (Array.isArray(locators) && locators.length > 0) return { locators };
  const text = String(rawTarget || '').trim();
  if (!text) return null;
  if (REF_TOKEN_RE.test(text)) {
    const entry = asRecord(refs) ? refs[text.replace(/^@/, '')] : null;
    if (asRecord(entry) && entry.role && typeof entry.name === 'string' && entry.name.trim()) {
      return {
        locators: [{
          by: 'role',
          role: entry.role,
          name: entry.name.trim(),
          ...(typeof entry.nth === 'number' && Number.isInteger(entry.nth) && entry.nth > 0 ? { nth: entry.nth } : {}),
        }],
      };
    }
    return null;
  }
  return parseExplicitTarget(text);
}

export function dragStep(
  draft: Draft,
  args: unknown[],
  { locators = null, destinationLocators = null }: { locators?: unknown; destinationLocators?: unknown } = {},
): { action: 'drag'; locators: unknown[]; destination: unknown[] } {
  const resolved = [locators, destinationLocators];
  const [from, to] = args.slice(1, 3).map((token, idx) => {
    if (REF_TOKEN_RE.test(textOrEmpty(token))) validateActionRef(draft, token, { currentUrl: draft.last_url });
    const target = normalizeStepTarget(token, resolved[idx], draft.refs);
    if (!target) throw new RecordError('拖拽两端都需要可回放的定位，请使用明确的选择器');
    return target.locators;
  });
  return { action: 'drag', locators: from ?? [], destination: to ?? [] };
}

export function isWriteOperation(op: string, args: unknown[] = [], found: ActionFoundInfo | null = null): boolean {
  if (ALWAYS_WRITE_OPS.has(op)) return true;
  if (op === 'click' || op === 'dblclick') {
    const pureNavLink = found?.role === 'link' && !found.editable && !found.checkable
      && Boolean(found.href) && !/^javascript:/i.test(String(found.href));
    return !pureNavLink;
  }
  if (op === 'press') {
    const key = String(args.length >= 3 ? args[2] : (args[1] || ''));
    return /^(enter|numpadenter|return|space)$/i.test(key) || key === ' ';
  }
  return false;
}

export function updateRefs(
  session: unknown,
  result: unknown,
  args: unknown[] = ['snapshot'],
  { root = workspace(), silent = false, url = '', ...meta }: DraftMetaOptions & { root?: string; silent?: boolean; url?: string } = {},
): Record<string, RefEntry | Record<string, unknown>> {
  if (!session || !asRecord(result)) return {};
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    let parsed: Record<string, unknown>;
    try {
      parsed = parseSnapshotArgs(Array.isArray(args) ? args.slice(1) : true) as unknown as Record<string, unknown>;
    } catch {
      const hasSliceFlag = Array.isArray(args) && args.some((a) => /^(--grep|--offset|--limit)(?:=|$)/.test(String(a)));
      const partial = Boolean(result.partial) || hasSliceFlag;
      parsed = {
        delta: Array.isArray(args) && args.includes('--delta'),
        partial,
        full: !partial && Array.isArray(args) && args.includes('--full'),
        selector: Array.isArray(args) && (args.includes('-s') || args.some((a) => String(a).startsWith('--selector'))) ? '1' : null,
      };
    }
    mergeDeltaRefs(current as unknown as Parameters<typeof mergeDeltaRefs>[0], result, parsed);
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
function supersedeFailedAsserts(current: Draft): void {
  const last = current.steps.length - 1;
  current.steps = current.steps.filter((step, index) => (
    index === last || !asRecord(step.recording_result) || step.recording_result.passed !== false
  ));
}

export function appendStep(
  session: unknown,
  step: Record<string, unknown> | null | undefined,
  { startUrl = '', isWrite = false, resetRefs = false, turn = undefined, tokenValues = null, root = workspace(), ...meta }: DraftMetaOptions & {
    startUrl?: string;
    isWrite?: boolean;
    resetRefs?: boolean;
    turn?: unknown;
    tokenValues?: unknown;
    root?: string;
  } = {},
): Draft {
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.start_url && startUrl) current.start_url = startUrl;
    if (asRecord(tokenValues)) current.token_values = { ...current.token_values, ...tokenValues };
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

export function recordRawStep(
  session: unknown,
  args: unknown[],
  {
    locators = null, destinationLocators = null, imageLocators = null, found = null, startUrl = '', context = null,
    recordedValue = null, focusHint = null, tokenValues = null, root = workspace(), ...meta
  }: DraftMetaOptions & {
    locators?: unknown;
    destinationLocators?: unknown;
    imageLocators?: unknown[] | null;
    found?: ActionFoundInfo | null;
    startUrl?: string;
    context?: unknown[] | null;
    recordedValue?: unknown;
    focusHint?: unknown;
    tokenValues?: unknown;
    root?: string;
  } = {},
): number {
  if (!session || !Array.isArray(args) || !args.length) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const op = String(args[0] || '').trim();
    const current = readDraft(session, { root });
    if (asRecord(tokenValues)) current.token_values = { ...current.token_values, ...tokenValues };
    const stepsBefore = current.steps.length;
    let tagStart = stepsBefore;
    let tagEnd: number | null = null;
    if (op === 'close') {
      if (current.write_ops > 0 || current.steps.some((item) => asRecord(item) && Object.hasOwn(item, 'assertion'))) {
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
    const pushScopedStep = (step: Record<string, unknown>, stepContext: unknown = framePath): void => {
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
            (step) => asRecord(step) && Object.hasOwn(step, 'assertion') && (!asRecord(step.recording_result) || step.recording_result.passed !== false),
          );
          const hasLoginStep = current.steps.some((step) => asRecord(step) && step.mode === 'login');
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
        const prevUrl = current.last_url || current.start_url || '';
        // Nothing recorded yet: the opened page is where this case starts, not a goto step after the old start.
        if (!current.start_url || current.steps.length === 0) {
          current.start_url = url;
          current.start_url_inherited = false;
          current.start_url_explicit = true;
        } else {
          current.steps.push({ action: 'goto', url });
        }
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
        if (targetObj) {
          pushScopedStep({ action: 'press', ...targetObj, key: String(args[2]) });
          changed = true;
        }
      } else {
        current.steps.push({ action: 'press', key: String(args[1]), key_target: 'active', ...(focusHint ? { focus_hint: focusHint } : {}) });
        changed = true;
      }
    } else if (op === 'dialog' && ['accept', 'dismiss'].includes(String(args[1] || '').toLowerCase())) {
      const response = String(args[1]).toLowerCase();
      const step: Record<string, unknown> = { action: 'dialog', response };
      if (response === 'accept' && (recordedValue !== null || args.length > 2)) {
        step.prompt_text = recordedValue !== null ? String(recordedValue) : args.slice(2).join(' ');
      }
      // The dialog is answered after the action that raised it, but replay must know the answer before that action runs.
      tagStart = Math.max(0, current.steps.length - 1);
      tagEnd = tagStart + 1;
      current.steps.splice(tagStart, 0, step);
      changed = true;
    } else if (TARGETED_NO_VAL.has(op)) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) {
        pushScopedStep({ action: op, ...targetObj });
        changed = true;
      }
    } else if (TARGETED_WITH_VAL.has(op) && args.length >= 3) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) {
        const rawSelect = recordedValue ?? args.slice(2);
        const options = op === 'select' && args.length > 3 && Array.isArray(rawSelect) ? rawSelect.map(String) : null;
        let value: string | string[] = options ?? String(recordedValue ?? args[2]);
        if (op !== 'select' && typeof value === 'string' && value.startsWith('secret:') && secrets.NAME.test(value.slice(7))) {
          value = `\${ENV:${value.slice(7)}}`;
        }
        pushScopedStep({ action: op, ...targetObj, value });
        changed = true;
      }
    } else if (op === 'upload' && args.length >= 3) {
      const targetObj = normalizeStepTarget(args[1], locators, current.refs);
      if (targetObj) {
        pushScopedStep({ action: 'upload', ...targetObj, files: args.slice(2).map(String) });
        changed = true;
      }
    } else if (op === 'captcha' && Array.isArray(locators) && locators.length && imageLocators?.length) {
      pushScopedStep({ action: 'captcha', locators, image: imageLocators });
      changed = true;
    }

    if (changed) {
      const stepMode = resolveOperationMode(op, current, meta, args, found);
      const loopEnd = tagEnd !== null ? Math.min(tagEnd, current.steps.length) : current.steps.length;
      for (let index = tagStart; index < loopEnd; index += 1) {
        const existing = current.steps[index];
        if (!existing) continue;
        current.steps[index] = tagStepMode(templatizeStep(existing, current.token_values), stepMode);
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

function hasConfiguredCredentials(projectId: string | null | undefined, root: string = workspace()): boolean {
  if (!projectId) return secrets.names().length > 0;
  try {
    const auth = projects.auth(projectId, root);
    const creds = projects.credentials(projectId);
    if (auth?.ui_case || auth?.api_case || Object.keys(creds).length > 0) return true;
    const cfg = projects.config(projectId, root);
    const env = projects.environment_of(cfg, null, { useActive: true });
    const acc = projects.account_of(cfg, env, null, { useActive: true, includePassword: false, root });
    if (acc && (acc.username || acc.password || acc.password_secret)) return true;
  } catch { /* Fall back to global secrets check. */ }
  return secrets.names().length > 0;
}

export function classifyEnvironmentBlocker(
  errorOrText: unknown,
  { op = '', projectId = null, pageUrl = '', statusCode = null, root = workspace() }: {
    op?: string;
    projectId?: string | null;
    pageUrl?: string;
    statusCode?: number | null;
    root?: string;
  } = {},
): { category: string; reason: string } | null {
  const errObj = asRecord(errorOrText) ? errorOrText : null;
  const code = errObj ? String(errObj.code || '') : '';
  if (['stale_ref', 'locator_not_found', 'assertion_failed', 'validation_error'].includes(code)) return null;
  const msg = textOrEmpty(errObj?.message ?? errorOrText).trim();
  const urlText = String(pageUrl || '').trim();
  if (op === 'captcha' && (msg || !urlText) && /验证码|captcha|未能截取/i.test(msg)) {
    return { category: 'captcha_failed', reason: msg.slice(0, 300) };
  }
  if (NON_BLOCKER_PATTERNS.test(msg)) return null;
  if (urlText.startsWith('chrome-error:') || NETWORK_BLOCKER_PATTERNS.test(msg)
    || (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 500 && statusCode < 600)) {
    return { category: 'network_or_5xx', reason: (msg || urlText || `HTTP ${statusCode}`).slice(0, 300) };
  }
  if (LAUNCH_BLOCKER_PATTERNS.test(msg)) return { category: 'browser_launch_failed', reason: msg.slice(0, 300) };
  if ((statusCode === 401 || statusCode === 403 || AUTH_401_403_PATTERNS.test(msg)) && !hasConfiguredCredentials(projectId, root)) {
    return { category: 'auth_missing_credentials', reason: (msg || `HTTP ${statusCode}`).slice(0, 300) };
  }
  return null;
}

export function recordBlocker(
  session: unknown,
  blocker: unknown,
  { root = workspace(), ...meta }: DraftMetaOptions = {},
): Record<string, unknown> | null {
  if (!session || !asRecord(blocker)) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.blocker = { ...blocker, recorded_at: new Date().toISOString() };
    applyMeta(current, meta);
    saveDraft(session, current, root);
    return current.blocker;
  }, root);
}

export function resetAfterSubmit(
  session: unknown,
  { consumedSteps = null, nextStartUrl = '', clearLoginDraft = false, savedCase = false, root = workspace() }: {
    consumedSteps?: number | null;
    nextStartUrl?: string;
    clearLoginDraft?: boolean;
    savedCase?: boolean;
    root?: string;
  } = {},
): Draft | null {
  if (!session) return null;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const file = draftFile(session, root);
    if (!existsSync(file)) return hydrateDraft(session);
    const current = readDraft(session, { root });
    const remaining = typeof consumedSteps === 'number' && Number.isInteger(consumedSteps) && consumedSteps >= 0 && current.steps.length > consumedSteps
      ? current.steps.slice(consumedSteps)
      : [];
    const remainingWrites = remaining.filter((step) => (
      asRecord(step)
      && typeof step.action === 'string'
      && (ALWAYS_WRITE_OPS.has(step.action) || step.action === 'click' || step.action === 'dblclick' || step.action === 'press')
    )).length;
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
export function markReported(session: unknown, { root = workspace() }: { root?: string } = {}): void {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    if (!current.unreported) return;
    current.unreported = 0;
    saveDraft(session, current, root);
  }, root);
}

// A replay showed the closing expectations do not hold on a fresh run: mark them failed so the next assert replaces them.
export function failClosingAsserts(session: unknown, actual: unknown = '', { root = workspace() }: { root?: string } = {}): number {
  if (!session) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    let marked = 0;
    for (let index = current.steps.length - 1; index >= 0 && Object.hasOwn(current.steps[index] ?? {}, 'assertion'); index -= 1) {
      const existing = current.steps[index];
      if (!existing) break;
      current.steps[index] = { ...existing, recording_result: { passed: false, actual: textOrEmpty(actual) } };
      marked += 1;
    }
    if (marked) saveDraft(session, current, root);
    return marked;
  }, root);
}

// Keep one set of builtin values per draft so a name typed with {{random}} matches later asserts and searches.
export function ensureBuiltins(
  session: unknown,
  create: () => Record<string, unknown>,
  { root = workspace() }: { root?: string } = {},
): Record<string, unknown> | null {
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
export function extendChain(
  session: unknown,
  stage: unknown,
  { prerequisites = null, root = workspace() }: { prerequisites?: Record<string, unknown>[] | null; root?: string } = {},
): Record<string, unknown>[] {
  if (!session || !asRecord(stage)) return [];
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.chain = [...(prerequisites ?? current.chain), stage];
    saveDraft(session, current, root);
    return current.chain;
  }, root);
}

// Remember the passed navigation case that leads to the current page; later cases on that page replay it as their first stage.
export function setPath(session: unknown, stage: unknown, { root = workspace() }: { root?: string } = {}): void {
  if (!session || !asRecord(stage) || !stage.case_id) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.path = { ...stage };
    saveDraft(session, current, root);
  }, root);
}

export function clearPath(session: unknown, { root = workspace() }: { root?: string } = {}): void {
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
export function setEntry(session: unknown, entry: unknown, { root = workspace() }: { root?: string } = {}): void {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const file = draftFile(session, root);
    if (!existsSync(file)) return;
    const current = readDraft(session, { root });
    const next: DraftEntry | null = asRecord(entry) && typeof entry.route === 'string' && entry.route && Array.isArray(entry.actions) && entry.actions.length
      ? {
        route: entry.route,
        actions: entry.actions.filter(asRecord),
        ...(typeof entry.frame_selector === 'string' && entry.frame_selector ? { frame_selector: entry.frame_selector } : {}),
        ...(typeof entry.start_url === 'string' && entry.start_url ? { start_url: entry.start_url } : {}),
      }
      : null;
    if (!next && !current.entry) return;
    current.entry = next;
    saveDraft(session, current, root);
  }, root);
}

export interface ActiveRoutePrefix {
  route: string;
  start_url: string;
  path: Record<string, unknown> | null;
  entry: DraftEntry | null;
  actions: Record<string, unknown>[];
  frame_selector: string;
}

// Query the active reusable route/frame prefix on a draft (for server/app.mjs and plan switches).
export function getActiveRoutePrefix(
  session: unknown,
  { route = '', url = '', root = workspace() }: { route?: string; url?: string; root?: string } = {},
): ActiveRoutePrefix | null {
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
  const frameStep = actions.find((s) => s.action === 'frame_enter');
  const firstLoc = frameStep && Array.isArray(frameStep.locators) && asRecord(frameStep.locators[0])
    ? frameStep.locators[0]
    : null;
  return {
    route: entryMatch?.route || String(pathMatch?.route || '') || wantedRoute || routeKey(current.last_url || current.start_url || ''),
    start_url: entryMatch?.start_url || current.start_url || current.last_url || '',
    path: pathMatch,
    entry: entryMatch,
    actions,
    frame_selector: entryMatch?.frame_selector || String(firstLoc?.value || ''),
  };
}

// Inherit a reusable route/frame prefix into a session draft without wiping across same-origin --plan switches.
export function inheritRoutePrefix(
  session: unknown,
  { fromSession = '', route = '', url = '', path = null, entry = null, root = workspace() }: {
    fromSession?: string;
    route?: string;
    url?: string;
    path?: unknown;
    entry?: unknown;
    root?: string;
  } = {},
): ActiveRoutePrefix | null {
  if (!session) return null;
  const sourcePrefix = fromSession ? getActiveRoutePrefix(fromSession, { route, url, root }) : null;
  const nextPath: Record<string, unknown> | null = asRecord(path) && path.case_id ? structuredClone(path) : (sourcePrefix?.path ?? null);
  const nextEntry: DraftEntry | null = asRecord(entry) && typeof entry.route === 'string' && Array.isArray(entry.actions) && entry.actions.length
    ? {
      route: entry.route,
      actions: structuredClone(entry.actions.filter(asRecord)),
      ...(typeof entry.frame_selector === 'string' && entry.frame_selector ? { frame_selector: entry.frame_selector } : {}),
      ...(typeof entry.start_url === 'string' && entry.start_url ? { start_url: entry.start_url } : {}),
    }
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
export function switchPlanPreservingPrefix(
  session: unknown,
  {
    designId = '', design_id = '', scenarioId = '', scenario_id = '',
    designHash = '', design_hash = '', projectId = '', url = '', root = workspace(),
  }: {
    designId?: string;
    design_id?: string;
    scenarioId?: string;
    scenario_id?: string;
    designHash?: string;
    design_hash?: string;
    projectId?: string;
    url?: string;
    root?: string;
  } = {},
): Draft | null {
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
export function endChain(session: unknown, { root = workspace() }: { root?: string } = {}): void {
  if (!session) return;
  withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    Object.assign(current, { chain: [], builtins: null, token_values: {} });
    saveDraft(session, current, root);
  }, root);
}

// Count consecutive unresponsive-browser failures; any recorded step resets the streak.
export function noteEnvFailure(session: unknown, { root = workspace() }: { root?: string } = {}): number {
  if (!session) return 0;
  return withNamedLock('browser-draft', safeSessionKey(session), () => {
    const current = readDraft(session, { root });
    current.env_failures += 1;
    saveDraft(session, current, root);
    return current.env_failures;
  }, root);
}

export function compileDraftSteps(
  draft: Partial<Draft> | null | undefined,
  { startUrl = '', explicitAssertions = null, allowLogin = false, caseId = '' }: {
    startUrl?: string;
    explicitAssertions?: Record<string, unknown>[] | null;
    allowLogin?: boolean;
    caseId?: string;
  } = {},
): { start_url: string; actions: Record<string, unknown>[]; assertions: Record<string, unknown>[] } {
  if (draft?.design_id && draft.design_id !== caseId) {
    throw new Error('草稿已绑定 ' + draft.design_id + '，提交时须使用同一 case_id。');
  }
  const effectiveStartUrl = String(startUrl || draft?.start_url || '').trim();
  const rawSteps = Array.isArray(draft?.steps) ? draft.steps : (Array.isArray(draft?.actions) ? draft.actions : []);
  const isLoginDraft = allowLogin || looksLikeLoginDraft(draft) || rawSteps.some((s) => asRecord(s) && s.mode === 'login');
  if (!isLoginDraft) {
    assertNoExploratoryPackaging({
      mode: draft?.mode || '',
      steps: rawSteps,
      asLogin: false,
      hasStartBinding: Boolean(draft?.design_id || draft?.scenario_id || draft?.design_hash),
    });
  }
  const stripActionMode = (step: unknown): Record<string, unknown> => {
    if (!asRecord(step)) return {};
    if (Object.hasOwn(step, 'assertion') || !Object.hasOwn(step, 'mode')) return step;
    const { mode: _ignoredMode, ...rest } = step;
    return rest;
  };
  const compacted = (compactReplaySteps({ start_url: effectiveStartUrl, steps: rawSteps }) as unknown[]).map(stripActionMode);
  let tailStart = compacted.length;
  while (tailStart > 0 && asRecord(compacted[tailStart - 1]) && Object.hasOwn(compacted[tailStart - 1] ?? {}, 'assertion')) {
    tailStart -= 1;
  }
  const actions = compacted.slice(0, tailStart);
  const assertions = [...compacted.slice(tailStart), ...(Array.isArray(explicitAssertions) ? explicitAssertions : [])];
  const finalActions = actions.length > 0
    ? actions
    : (!isLoginDraft && effectiveStartUrl && assertions.length > 0 ? [{ action: 'goto', url: effectiveStartUrl }] : []);
  return { start_url: effectiveStartUrl, actions: finalActions, assertions };
}

export function gateOfDraft(
  draft: Partial<Draft> | null | undefined,
): { gate: 'BLOCKED' | 'PENDING_VERIFY' | 'READ_ONLY'; can_stop: boolean; write_ops: number; step_count: number; blocker: Record<string, unknown> | null; session: string } {
  const hydrated = hydrateDraft(draft?.session || '', draft);
  if (hydrated.blocker) {
    return { gate: 'BLOCKED', can_stop: true, write_ops: hydrated.write_ops, step_count: hydrated.steps.length, blocker: hydrated.blocker, session: hydrated.session };
  }
  if (hydrated.write_ops > 0) {
    return { gate: 'PENDING_VERIFY', can_stop: false, write_ops: hydrated.write_ops, step_count: hydrated.steps.length, blocker: null, session: hydrated.session };
  }
  return { gate: 'READ_ONLY', can_stop: true, write_ops: 0, step_count: hydrated.steps.length, blocker: null, session: hydrated.session };
}

export function findDraftForHostSession(
  hostSessionId: unknown,
  {
    taskSessionId = null, task_session_id = null,
    agentId = null, agent_id = null,
    bindingId = null, binding_id = null,
    projectId = null, project_id = null,
    root = workspace(),
  }: {
    taskSessionId?: string | null;
    task_session_id?: string | null;
    agentId?: string | null;
    agent_id?: string | null;
    bindingId?: string | null;
    binding_id?: string | null;
    projectId?: string | null;
    project_id?: string | null;
    root?: string;
  } = {},
): Draft | null {
  const hostId = String(hostSessionId || '').trim();
  const taskId = String(taskSessionId ?? task_session_id ?? '').trim();
  const wantedAgentId = String(agentId ?? agent_id ?? '').trim();
  const wantedBindingId = String(bindingId ?? binding_id ?? '').trim();
  const projId = String(projectId ?? project_id ?? '').trim();
  if (!hostId && !taskId && !wantedAgentId && !wantedBindingId) return null;
  const folder = draftsDir(root);
  if (!existsSync(folder)) return null;
  const expectedDshSess = hostId ? `dsh-${shortSha256(JSON.stringify(hostId))}` : '';
  const candidates: Array<{ draft: Draft; activeScore: number; updatedAt: string }> = [];
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.json')) continue;
    let draft: Draft;
    try { draft = hydrateDraft(name.slice(0, -5), readJsonStrict(join(folder, name))); } catch { continue; }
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
  return candidates[0]?.draft ?? null;
}

export function clearDraftWritesForScope(
  { projectId = '', taskSessionId = '', agentId = '', root = workspace() }: {
    projectId?: string;
    taskSessionId?: string;
    agentId?: string;
    root?: string;
  } = {},
): number {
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

function draftSiteKey(url: unknown): string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) return '';
  try { return new URL(url.trim()).host.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

export function clearProjectDrafts(
  projectId: string,
  {
    sites = [], session = '',
    hostSessionId = '', host_session_id = '',
    taskSessionId = '', task_session_id = '',
    agentId = '', agent_id = '',
    bindingId = '', binding_id = '',
    keepSession = '', keep_session = '',
    onlyUnbound = false,
    root = workspace(),
  }: {
    sites?: string[];
    session?: string;
    hostSessionId?: string;
    host_session_id?: string;
    taskSessionId?: string;
    task_session_id?: string;
    agentId?: string;
    agent_id?: string;
    bindingId?: string;
    binding_id?: string;
    keepSession?: string;
    keep_session?: string;
    onlyUnbound?: boolean;
    root?: string;
  } = {},
): number {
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
      if (onlyUnbound && String(draft.design_hash || '').trim()) continue;
      const hadSteps = draft.steps.length > 0;
      clearDraft(draft.session || key, { keepContext: true, projectId: projectId || '', root });
      if (hadSteps) cleared += 1;
    }
  } catch { /* Ignore transient errors while resetting exploratory drafts. */ }
  return cleared;
}
