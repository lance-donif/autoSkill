// One recording per AI session: every browser action becomes a replayable step.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as browserConfig from '../browser-config.mjs';
import { chrome, displayProblem, headed } from '../browser-config.mjs';
import { recordTurn, turnCommand } from './turn.mjs';
import * as candidatePublication from '../candidate-publication.mjs';
import { extractSteps, missingFunctionalFields, technicalSteps } from '../case-document.mjs';
import { sleepMs } from '../core/async.mjs';
import { AT_REF_RE, normalizeBareRefToken } from '../core/target-semantics.mjs';
import * as dataRefs from '../data-refs.mjs';
import { shortSha256 } from '../files.mjs';
import * as database from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import { withProjectLock } from '../locking.mjs';
import * as observedTestIds from '../observed-testids.mjs';
import * as inventoryCollector from '../inventory/collector.mjs';
import { assertNoPostHocDesign } from '../testing/execution-policy.mjs';
import * as paths from '../paths.mjs';
import * as projects from '../projects.mjs';
import { discoverPageControls, MARK_CLICKABLES_JS } from './dom-discover.mjs';
import * as ir from '../replay/ir.mjs';
import { PlaywrightDriver } from '../replay/playwright-driver.mjs';
import { Tabs } from '../replay/tabs.mjs';
import * as ui from '../replay/ui.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import * as secrets from '../secrets.mjs';
import * as sessions from '../sessions.mjs';
import * as taskContext from '../task-context.mjs';
import * as agent from './agent.mjs';
import * as capture from './capture.mjs';
import * as compiler from './compile.mjs';
import * as browserDraft from '../browser-draft.mjs';
import { AttachedPage, ElementLookupError } from './context.mjs';
import * as networkEvidence from './network-evidence.mjs';
import { sameOriginOrHttpsUpgrade } from './navigation.mjs';
import { capStringResult, filterSnapshotLines } from './page-actions.mjs';
import * as screenshots from './screenshots.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const DOM_JS = readFileSync(join(THIS_DIR, '..', 'replay', 'dom.js'), 'utf-8');
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TARGETED = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'type', 'select']);
const DENIED = new Set([
  'install', 'upgrade', 'update', 'doctor', 'skills', 'connect', 'dashboard', 'auth', 'state', 'cookies',
  'storage', 'network', 'close', 'record', 'flow', 'mcp', 'chat', 'batch', 'pdf', 'download',
]);
const DENIED_FLAGS = new Set([
  '--provider', '-p', '--proxy', '--cdp', '--auto-connect', '--config', '--executable-path', '--args',
  '--allowed-domains', '--state', '--profile', '--session', '--headers', '--extension', '--init-script',
  '--restore', '--capture', '--namespace', '--engine',
]);
const ROLE_SHORTHANDS = new Set([
  'heading', 'button', 'link', 'textbox', 'tab', 'dialog', 'checkbox', 'combobox', 'radio', 'menuitem', 'option', 'switch', 'img',
]);
const PAGE_STATE_JS = "JSON.stringify({url: String(location.href || ''), state: document.readyState || '', password: !!document.querySelector('input[type=password]')})";
const MEDIA_OR_STRUCTURED_TAGS = new Set(['img', 'svg', 'canvas', 'pre', 'figure', 'table', 'picture', 'video']);

function callBrowser(browserSession, args, opts = {}, { useAsync = false } = {}) {
  const sess = browserSession || sessionName();
  return useAsync && typeof agent.callAsync === 'function' ? agent.callAsync(sess, args, opts) : agent.call(sess, args, opts);
}

export class RecordError extends Error {
  constructor(message, { code = 'validation_error', details = null } = {}) {
    super(message);
    this.name = 'RecordError';
    this.code = code;
    this.details = details ?? {};
  }
}

export function sessionName() {
  const identity = taskContext.sessionId();
  if (identity === null || identity === undefined) {
    return `autoskill-${createHash('sha1').update(paths.workspace().toLowerCase(), 'utf-8').digest('hex').slice(0, 10)}`;
  }
  const value = Buffer.from(JSON.stringify([paths.workspace(), identity]), 'utf-8');
  return `autoskill-${shortSha256(value, 20)}`;
}

export function recordingDir() {
  let folder = paths.localPath();
  if (taskContext.sessionId() !== null && taskContext.sessionId() !== undefined) {
    folder = join(folder, 'recordings', taskContext.sessionKey());
  }
  mkdirSync(folder, { recursive: true });
  return folder;
}

const recFile = () => join(recordingDir(), 'recording.json');

function unlinkIfPresent(file) {
  try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

export function current(required = true) {
  const file = recFile();
  if (existsSync(file)) {
    const rec = JSON.parse(readFileSync(file, 'utf-8'));
    if (required && (rec.setup_status ?? 'ready') !== 'ready') {
      throw new RecordError('录制尚未就绪。请用 record status 核对前置回执和现场后再处理');
    }
    ir.set_rand(rec.rand ?? '');
    if (rec.builtins && typeof rec.builtins === 'object') {
      ir.set_variables(rec.builtins);
    }
    return rec;
  }
  if (required) throw new RecordError('当前没有进行中的录制；先运行 autoskill record start <项目>');
  return null;
}

const saveRec = (rec) => executionInputs.writeJson(recFile(), rec);

export function retainScreenshot(target, proof) {
  const rec = current();
  const evidence = {};
  for (const key of ['reference', 'sha256', 'width', 'height', 'doc']) evidence[key] = proof[key];
  if (!rec.verification_screenshots) rec.verification_screenshots = [];
  rec.verification_screenshots.push({ target, ...evidence });
  if (rec.verification_screenshots.length > 50) {
    rec.verification_screenshots.splice(0, rec.verification_screenshots.length - 50);
  }
  saveRec(rec);
}

export function rollbackVerification(before) {
  const rec = current(false);
  if (!rec || rec.started_at !== before.started_at) return;
  rec.steps = before.steps;
  if (Object.hasOwn(before, 'plan_at_start')) rec.plan_at_start = before.plan_at_start;
  else Reflect.deleteProperty(rec, 'plan_at_start');
  saveRec(rec);
}

function retainRecording(rec) {
  const file = join(recordingDir(), `recording-retained-${randomUUID().replaceAll('-', '')}.json`);
  writeFileSync(file, JSON.stringify(rec, null, 1), 'utf-8');
  return dataRefs.store(file);
}

export function relative(url, baseUrl) {
  if (baseUrl && sameOriginOrHttpsUpgrade(url, baseUrl)) {
    try {
      const parts = new URL(url);
      return (parts.pathname || '/') + parts.search + parts.hash;
    } catch { return url; }
  }
  return url;
}

async function observeTabs(rec, settle = 0, { useAsync = true } = {}) {
  const deadline = performance.now() + settle * 1000;
  let tabs;
  let live;
  let active;
  let opened;
  let closed;
  let oldActive;
  while (true) {
    tabs = (await callBrowser(sessionName(), ['tab', 'list'], {}, { useAsync }))?.tabs ?? [];
    if (!tabs.length) throw new RecordError('所有标签页都已关闭；请取消录制后重新开始');
    live = tabs.map((tab) => tab.tabId);
    active = tabs.find((tab) => tab.active)?.tabId ?? live[0];
    if (!Object.hasOwn(rec, 'tab_map')) {
      rec.tab_map = Object.fromEntries(live.map((nat, i) => [nat, `t${i + 1}`]));
      rec.live_tabs = live;
      rec.active_tab = active;
      rec.next_tab = live.length + 1;
    }
    const oldLive = rec.live_tabs;
    oldActive = rec.active_tab;
    opened = live.filter((t) => !oldLive.includes(t));
    closed = oldLive.filter((t) => !live.includes(t));
    if (opened.length || closed.length || active !== oldActive || performance.now() >= deadline) break;
    await sleepMs(250);
  }
  for (const nat of opened) {
    rec.tab_map[nat] = `t${rec.next_tab}`;
    rec.next_tab += 1;
  }
  const ids = rec.tab_map;
  const base = projects.config(rec.project_id).base_url;
  const change = {
    opened: tabs.filter((t) => opened.includes(t.tabId)).map((t) => ({ id: ids[t.tabId], url: relative(Tabs.destination(browserConfig.fromBrowserLoopbackUrl(t.url || '')), base) })),
    closed: closed.map((t) => ids[t]),
    active: ids[active],
  };
  rec.live_tabs = live;
  rec.active_tab = active;
  rec.tab_info = tabs.map((t) => ({ id: ids[t.tabId], active: t.tabId === active, url: browserConfig.fromBrowserLoopbackUrl(t.url ?? ''), title: t.title ?? '' }));
  if (active !== oldActive) {
    rec.context = [];
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    Reflect.deleteProperty(rec, 'last_probe');
  }
  return opened.length || closed.length || active !== oldActive ? change : null;
}

function isBlankTabReset(change) {
  const opened = change.opened ?? [];
  return Boolean(opened.length) && opened.every((item) => item.url === '' || item.url === 'about:blank');
}

async function syncTabs(rec) {
  const change = await observeTabs(rec);
  if (!change) return;
  if (!rec.steps.length && isBlankTabReset(change)) {
    await snapshot(rec, true, { silent: true });
    saveRec(rec);
    return;
  }
  recordStep(rec, { action: 'tab_sync', tabs: change });
  await snapshot(rec, true, { silent: true });
}

async function dispatch(rec, argv, { captureMeta = null } = {}) {
  const active = rec.tab_map[rec.active_tab];
  try {
    const reply = agent.call(sessionName(), argv);
    if (captureMeta && reply && typeof reply === 'object' && reply.state_diff) {
      captureMeta.state_diff = reply.state_diff;
    }
  } catch (err) {
    if (!(err instanceof agent.AgentError)) throw err;
    const change = await observeTabs(rec);
    if (!change?.closed.includes(active)) throw err;
    return change;
  }
  return null;
}

function pageState() {
  let info = {};
  const raw = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: PAGE_STATE_JS, check: false, timeout: 15 })?.result;
  try { info = typeof raw === 'string' ? JSON.parse(raw) : {}; } catch { info = {}; }
  const rawUrl = info.url || agent.call(sessionName(), ['get', 'url'], { check: false, timeout: 15 })?.url || '';
  const url = browserConfig.fromBrowserLoopbackUrl(rawUrl);
  return { url, state: /^https?:\/\//i.test(url) ? (info.state ?? '') : '', password: Boolean(info.password) };
}

const MAX_WAIT_READY_SECONDS = 12;
const INTERACTIVE_QUIET_SETTLE_MS = 1500;

export async function waitReady(budget, problem = '', {
  getState = pageState,
  sleep = sleepMs,
  interactiveSettleMs = INTERACTIVE_QUIET_SETTLE_MS,
  maxSeconds = MAX_WAIT_READY_SECONDS,
} = {}) {
  const started = performance.now();
  const rawBudget = Number(budget);
  const effectiveBudget = Math.max(0.5, Math.min(Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : maxSeconds, maxSeconds));
  let interactiveSince = null;
  let page;
  while (true) {
    page = await Promise.resolve(getState());
    if (page.state === 'complete') break;
    if (page.url.startsWith('chrome-error:')) {
      throw new RecordError(`目标页面打不开（地址不可达、域名或证书有问题）${problem ? `：${problem}` : ''}`);
    }
    const now = performance.now();
    if (page.state === 'interactive' && /^https?:\/\//i.test(page.url)) {
      if (interactiveSince === null) interactiveSince = now;
      if (now - interactiveSince >= interactiveSettleMs) break;
    } else {
      interactiveSince = null;
    }
    if ((now - started) / 1000 >= effectiveBudget) {
      if (!/^https?:\/\//i.test(page.url)) {
        throw new RecordError(`浏览器在 ${effectiveBudget.toFixed(0)} 秒内没有打开目标页面${problem ? `：${problem}` : ''}`);
      }
      page.slow = true;
      break;
    }
    await sleep(250);
  }
  page.seconds = Math.round(((performance.now() - started) / 1000) * 10) / 10;
  return page;
}

async function openUrl(url, budget) {
  const started = performance.now();
  let problem = '';
  for (const _attempt of [1, 2]) {
    try {
      agent.call(sessionName(), ['open', url], { timeout: 90 });
      problem = '';
    } catch (error) {
      if (!(error instanceof agent.AgentError)) throw error;
      if (error.message.startsWith('主文档 HTTP ')) throw new RecordError(error.message);
      problem = error.message;
    }
    const landed = agent.call(sessionName(), ['get', 'url'], { check: false, timeout: 30 })?.url ?? '';
    if (problem || /^https?:\/\//i.test(landed) || landed.startsWith('chrome-error:')) break;
  }
  const page = await waitReady(Math.max(5.0, budget - (performance.now() - started) / 1000), problem);
  page.seconds = Math.round(((performance.now() - started) / 1000) * 10) / 10;
  return page;
}

const _lastSnapshotMeta = new WeakMap();

function parseSnapshotPositiveInt(raw, label, noun = '深度') {
  const text = String(raw ?? '').trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new RecordError(`snapshot ${label} 需要正整数${noun}`);
  }
  return parsed;
}

function parseSnapshotNonNegInt(raw, label) {
  const text = String(raw ?? '').trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed < 0) {
    throw new RecordError(`snapshot ${label} 需要非负整数`);
  }
  return parsed;
}

function parseSnapshotSelector(raw, label) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空 CSS 选择器`);
  return trimmed;
}

function parseSnapshotGrep(raw, label = '--grep') {
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  return trimmed;
}

export function parseSnapshotArgs(input = true) {
  let spec = {};
  if (typeof input === 'boolean') {
    spec = { interactive: input };
  } else if (Array.isArray(input)) {
    let explicitInteractive = false;
    let sawAll = false;
    for (let idx = 0; idx < input.length; idx += 1) {
      const tok = String(input[idx]);
      if (tok === '--all') { spec.interactive = false; sawAll = true; }
      else if (tok === '-i' || tok === '--interactive') { spec.interactive = true; explicitInteractive = true; }
      else if (tok === '-c' || tok === '--compact') spec.compact = true;
      else if (tok === '-u' || tok === '--urls') spec.urls = true;
      else if (tok === '--delta') spec.delta = true;
      else if (tok === '--full') spec.full = true;
      else if (tok === '-d' || tok === '--depth' || tok.startsWith('--depth=')) {
        spec.depth = parseSnapshotPositiveInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '-d/--depth', '深度');
      } else if (tok === '-s' || tok === '--selector' || tok.startsWith('--selector=')) {
        spec.selector = parseSnapshotSelector(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '-s/--selector');
      } else if (tok === '--grep' || tok.startsWith('--grep=')) {
        spec.grep = parseSnapshotGrep(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--grep');
      } else if (tok === '--context' || tok === '-C' || tok.startsWith('--context=') || tok.startsWith('-C=')) {
        spec.context = parseSnapshotNonNegInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--context/-C');
      } else if (tok === '--offset' || tok.startsWith('--offset=')) {
        spec.offset = parseSnapshotNonNegInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--offset');
      } else if (tok === '--limit' || tok.startsWith('--limit=')) {
        spec.limit = parseSnapshotPositiveInt(tok.includes('=') ? tok.slice(tok.indexOf('=') + 1) : input[++idx], '--limit', '行数');
      } else {
        throw new RecordError(`未知 snapshot 参数 ${tok}；支持 -i -c --all -u -d <n> -s <selector> --delta --full --grep <pattern> --context/-C <n> --offset <n> --limit <n>`);
      }
    }
    if (spec.compact && !explicitInteractive && !sawAll) spec.interactive = false;
  } else if (input && typeof input === 'object') {
    spec = { ...input };
    if (spec.depth !== undefined && spec.depth !== null) spec.depth = parseSnapshotPositiveInt(spec.depth, 'depth', '深度');
    if (spec.selector !== undefined && spec.selector !== null) spec.selector = parseSnapshotSelector(spec.selector, 'selector');
    if (spec.grep !== undefined && spec.grep !== null) spec.grep = parseSnapshotGrep(spec.grep, '--grep');
    if (spec.context !== undefined && spec.context !== null) spec.context = parseSnapshotNonNegInt(spec.context, '--context');
    if (spec.offset !== undefined && spec.offset !== null) spec.offset = parseSnapshotNonNegInt(spec.offset, '--offset');
    if (spec.limit !== undefined && spec.limit !== null) spec.limit = parseSnapshotPositiveInt(spec.limit, '--limit', '行数');
  }
  const compact = Boolean(spec.compact);
  const interactive = Object.hasOwn(spec, 'interactive') ? Boolean(spec.interactive) : !compact;
  const urls = Boolean(spec.urls);
  const delta = Boolean(spec.delta);
  const depth = spec.depth ?? null;
  const selector = spec.selector ?? null;
  const grep = spec.grep ?? null;
  const context = spec.context ?? 0;
  const offset = spec.offset ?? null;
  const limit = spec.limit ?? null;
  const partial = Boolean(spec.partial || grep !== null || offset !== null || limit !== null);
  const full = partial ? false : Boolean(spec.full);
  const argv = ['snapshot'];
  if (interactive) argv.push('-i');
  if (compact) argv.push('-c');
  if (urls) argv.push('-u');
  if (depth !== null) argv.push('-d', String(depth));
  if (selector !== null) argv.push('-s', selector);
  if (delta) argv.push('--delta');
  if (full) argv.push('--full');
  if (grep !== null) argv.push('--grep', grep);
  if (context > 0) argv.push('--context', String(context));
  if (offset !== null) argv.push('--offset', String(offset));
  if (limit !== null) argv.push('--limit', String(limit));
  return { argv, interactive, compact, urls, delta, full, partial, depth, selector, grep, context, offset, limit };
}

function normalizeIncomingRefs(refs) {
  if (!refs || typeof refs !== 'object') return {};
  const normalized = {};
  for (const [key, val] of Object.entries(refs)) {
    normalized[String(key).replace(/^@/, '')] = val;
  }
  return normalized;
}

export function mergeDeltaRefs(rec, data, parsed = {}) {
  const incoming = normalizeIncomingRefs(data?.refs);
  if (data?.unchanged === true && !Object.keys(incoming).length) {
    rec.refs = rec.refs && typeof rec.refs === 'object' ? rec.refs : {};
    return rec.refs;
  }
  const isPartial = Boolean(parsed?.partial || data?.partial);
  const isScoped = Boolean(parsed?.delta || parsed?.selector || isPartial);
  if (!isScoped || (!isPartial && (parsed?.full || data?.full === true))) {
    rec.refs = incoming;
    return rec.refs;
  }
  const merged = { ...(rec.refs ?? {}) };
  const removed = Array.isArray(data?.removedRefs) ? data.removedRefs : (Array.isArray(data?.removed_refs) ? data.removed_refs : []);
  for (const key of removed) Reflect.deleteProperty(merged, String(key).replace(/^@/, ''));
  Object.assign(merged, incoming);
  rec.refs = merged;
  return rec.refs;
}

function extractSnapshotSliceMeta(source) {
  if (!source || typeof source !== 'object' || source.partial !== true) return {};
  const out = { partial: true, full: false };
  for (const key of ['total_lines', 'matched_count', 'grep', 'offset', 'limit', 'has_more', 'next_offset']) {
    if (Object.hasOwn(source, key)) out[key] = source[key];
  }
  return out;
}

function snapshotTreeText(data) {
  if (typeof data.snapshot === 'string') return data.snapshot;
  if (data.unchanged === true) return '(unchanged)';
  if (data.delta !== undefined) return typeof data.delta === 'string' ? data.delta : JSON.stringify(data.delta);
  if (data.treeChange !== undefined) return typeof data.treeChange === 'string' ? data.treeChange : JSON.stringify(data.treeChange);
  return '';
}

function finishSnapshot(rec, data, parsed, silent) {
  if (parsed.partial && !data.partial && typeof data.snapshot === 'string') {
    Object.assign(data, filterSnapshotLines(data.snapshot, parsed));
  }
  mergeDeltaRefs(rec, data, parsed);
  browserDraft.syncExposedRefs(rec, data, parsed, { silent, url: data.origin || activeTabUrl(rec) || '' });
  _lastSnapshotMeta.set(rec, extractSnapshotSliceMeta(data));
}

export function snapshot(rec, options = true, { silent = false, useAsync = true } = {}) {
  const parsed = parseSnapshotArgs(options);
  const sess = sessionName();
  if (rec.context?.length) {
    return AttachedPage.open(sess, rec, async (attached) => {
      const [tree, refs, meta] = await attached.snapshot(parsed);
      const snapPayload = { refs, snapshot: tree, ...(meta ?? {}) };
      mergeDeltaRefs(rec, snapPayload, parsed);
      browserDraft.syncExposedRefs(rec, snapPayload, parsed, { silent, url: activeTabUrl(rec) || '' });
      _lastSnapshotMeta.set(rec, extractSnapshotSliceMeta(meta));
      if (rec?.project_id) observedTestIds.recordObservedControls(rec.project_id, activeTabUrl(rec) || '/', rec.refs);
      return tree;
    }, { useAsync });
  }
  if (useAsync && typeof agent.callAsync === 'function') {
    return (async () => {
      try { await callBrowser(sess, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 }, { useAsync: true }); } catch { /* marking is best-effort */ }
      const data = (await callBrowser(sess, parsed.argv, {}, { useAsync: true })) ?? {};
      finishSnapshot(rec, data, parsed, silent);
      await collectObservedTestIdsAsync(rec);
      return snapshotTreeText(data);
    })();
  }
  try { agent.call(sess, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 }); } catch { /* marking is best-effort */ }
  const data = agent.call(sess, parsed.argv) ?? {};
  finishSnapshot(rec, data, parsed, silent);
  collectObservedTestIds(rec);
  return snapshotTreeText(data);
}

function finishObservedTestIds(rec, pageUrl, raw) {
  let globalNavNames = new Set();
  try {
    const parsed = observedTestIds.parseObservedEvalResult(raw);
    globalNavNames = parsed.globalNavNames;
    if (parsed.testids.length) observedTestIds.recordObservedTestIds(rec.project_id, pageUrl, parsed.testids);
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  const taggedRefs = observedTestIds.tagGlobalNavRefs(rec.refs, globalNavNames);
  observedTestIds.recordObservedControls(rec.project_id, pageUrl, taggedRefs);
  try {
    const controls = Object.values(taggedRefs || {})
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        role: item.role || '',
        label: item.name || '',
        selector: item.selector || '',
        in_global_nav: Boolean(item.in_global_nav),
        constraints: item.constraints || undefined,
      }));
    if (controls.length) {
      inventoryCollector.ingestDiscovery(
        rec.project_id,
        { visible_controls: controls, tabs_and_menus: [], dialogs: [], file_inputs: [] },
        { url: pageUrl, source: 'dom' },
      );
    }
  } catch { /* Passive inventory collection must never interrupt snapshot. */ }
}

function collectObservedTestIds(rec) {
  if (!rec?.project_id) return;
  const pageUrl = activeTabUrl(rec) || '/';
  let raw;
  try {
    raw = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: observedTestIds.COLLECT_TESTIDS_JS, check: false, timeout: 2 })?.result;
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  finishObservedTestIds(rec, pageUrl, raw);
}

async function collectObservedTestIdsAsync(rec) {
  if (!rec?.project_id) return;
  const pageUrl = activeTabUrl(rec) || '/';
  let raw;
  try {
    raw = (await callBrowser(sessionName(), ['eval', '--stdin'], { stdinText: observedTestIds.COLLECT_TESTIDS_JS, check: false, timeout: 2 }, { useAsync: true }))?.result;
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  finishObservedTestIds(rec, pageUrl, raw);
}

async function settledSnapshot(rec) {
  let tree = await snapshot(rec);
  const deadline = performance.now() + 4500;
  while (!Object.keys(rec.refs ?? {}).length && performance.now() < deadline) {
    await sleepMs(350);
    tree = await snapshot(rec);
  }
  return tree;
}

// The target in the top document or, failing that, inside a visible same-origin iframe plus the frame path.
function deepTargetScript(spec, { xpathOnly = true } = {}) {
  const mark = `h${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const { isFrameRef: _ignoredFrameRef, ...cleanSpec } = spec ?? {};
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    const isVisibleFrame = (frame) => {
      try {
        if (!frame.contentDocument || frame.getClientRects().length === 0) return false;
        const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame);
        return Boolean(st && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0);
      } catch { return false; }
    };
    const frames = (doc) => {
      const list = Array.from(doc.querySelectorAll('iframe,frame')).filter(isVisibleFrame);
      list.sort((a, b) => Number(Boolean(b.closest?.('.layui-show,.active,.is-active'))) - Number(Boolean(a.closest?.('.layui-show,.active,.is-active'))));
      return list;
    };
    const shift = (specObj, frame) => {
      if (!specObj.ref?.box) return specObj;
      const rect = frame.getBoundingClientRect();
      return { ...specObj, ref: { ...specObj.ref, box: { ...specObj.ref.box, x: specObj.ref.box.x - rect.left - frame.clientLeft, y: specObj.ref.box.y - rect.top - frame.clientTop } } };
    };
    const frameLocators = (dom, frame) => {
      const out = [];
      const src = frame.getAttribute('src') || '';
      let pathPart = '';
      if (src) {
        try { pathPart = new URL(src, frame.ownerDocument?.URL || location.href).pathname; } catch { pathPart = src.split(/[?#]/)[0]; }
      }
      if (pathPart && pathPart !== '/' && pathPart.length > 2) {
        out.push({ by: 'css', value: 'iframe[src*=' + JSON.stringify(pathPart) + ']' });
      }
      const xpaths = typeof dom.xpathLocators === 'function' ? dom.xpathLocators(frame) : [];
      for (const xp of xpaths) out.push(xp);
      return out.length ? out : [{ by: 'css', value: 'iframe' }];
    };
    const resolve = (doc, specObj, depth) => {
      const dom = make(doc);
      const open = frames(doc);
      const box = specObj.ref?.box;
      const under = box ? doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) : null;
      const host = under && open.includes(under) ? under : null;
      let item = null;
      if (!host) {
        try { item = dom.target(specObj); } catch (error) { if (depth === 0) throw error; }
      }
      if (item && !/^i?frame$/i.test(item.tag)) return { context: [], ...item };
      if (depth < 2) {
        for (const frame of host ? [host] : open) {
          const inner = resolve(frame.contentDocument, shift(specObj, frame), depth + 1);
          if (!inner) continue;
          for (const old of doc.querySelectorAll('[data-autoskill-frame]')) old.removeAttribute('data-autoskill-frame');
          frame.setAttribute('data-autoskill-frame', specObj.mark);
          const frameUrl = String(frame.contentDocument?.URL || frame.getAttribute('src') || '');
          return {
            ...inner,
            context: [{ kind: 'frame', locators: frameLocators(dom, frame), ...(frameUrl ? { frame_url: frameUrl } : {}) }, ...inner.context],
          };
        }
      }
      return item ? { context: [], ...item } : null;
    };
    return resolve(document, ${JSON.stringify({ ...cleanSpec, ...(xpathOnly ? { xpathOnly: true } : {}), mark })}, 0);
  })())`;
}

async function describeSpec(spec, rec = null, { browserSession = null, useAsync = false } = {}) {
  const sess = browserSession || sessionName();
  if (spec?.framePath?.length) {
    // The element is looked up in the frame its ref was read from, never in a namesake higher up.
    const { framePath, preferTop: _preferTop, isFrameRef: _isFrameRef, ...plain } = spec;
    try {
      const item = await AttachedPage.open(sess, { ...rec, context: framePath }, (attached) => attached.target({ ...plain, xpathOnly: Boolean(rec?.deep) }), { useAsync });
      return item ? { ...item, context: structuredClone(framePath) } : null;
    } catch (error) {
      if (error instanceof ui.StepError) return null;
      throw error;
    }
  }
  if (rec?.context?.length) return await AttachedPage.open(sess, rec, (attached) => attached.target(spec), { useAsync });
  const isFrameRef = Boolean(spec?.isFrameRef);
  const { isFrameRef: _droppedFrameRef, ...plainSpec } = spec ?? {};
  const script = (rec?.deep || isFrameRef)
    ? deepTargetScript(plainSpec, { xpathOnly: Boolean(rec?.deep) })
    : `JSON.stringify((${DOM_JS})().target(${JSON.stringify(plainSpec)}))`;
  const result = (await callBrowser(sess, ['eval', '--stdin'], { stdinText: script, timeout: 15 }, { useAsync }))?.result;
  let parsed = typeof result === 'string' && result !== 'null' ? JSON.parse(result) : null;
  if (!rec?.deep && !isFrameRef && !parsed) {
    // Recording/replay symmetry: check active visible child iframes even when rec.deep is unset.
    const childResult = (await callBrowser(sess, ['eval', '--stdin'], { stdinText: deepTargetScript(plainSpec, { xpathOnly: false }), timeout: 15 }, { useAsync }))?.result;
    const childParsed = typeof childResult === 'string' && childResult !== 'null' ? JSON.parse(childResult) : null;
    if (childParsed) parsed = childParsed;
  }
  if ((!parsed || ((rec?.deep || isFrameRef) && /^i?frame$/i.test(parsed.tag || '')))) {
    try {
      const deep = await AttachedPage.open(sess, rec, (attached) => attached.deepTarget({ ...plainSpec, xpathOnly: Boolean(rec?.deep) }), { useAsync });
      if (deep) return deep;
    } catch { /* Degrade gracefully when CDP attach is unavailable. */ }
  }
  return parsed;
}

function isUniqueRef(rec, token) {
  if (!token.startsWith('@')) return false;
  const ref = rec.refs?.[token.slice(1)];
  if (!ref || Object.hasOwn(ref, 'locators') || !ref.role || !ref.name) return false;
  let matches = 0;
  for (const item of Object.values(rec.refs ?? {})) {
    if (item && item.role === ref.role && item.name === ref.name && ++matches > 1) return false;
  }
  return matches === 1;
}

async function parseSpec(rec, token, rich = false, { fetchBox = true, browserSession = null, useAsync = false } = {}) {
  if (token.startsWith('css=') && />>\s*nth\s*=\s*-?\d+\s*$/.test(token)) {
    throw new RecordError('css= 只接受原生 CSS，不能追加 >> nth。请用 snapshot 重新获取目标 @编号或用唯一属性定位。', { code: 'validation_error' });
  }
  if (token.startsWith('@')) {
    const ref = rec.refs?.[token.slice(1)];
    if (!ref) throw new RecordError(`引用 ${token} 已失效；先运行 snapshot 更新引用后再操作`, { code: 'stale_ref' });
    if (Object.hasOwn(ref, 'locators')) {
      // A ref read out of a nested iframe names its own frames even when rec.deep is unset.
      if (!rec.context?.length && ref.context?.length && ref.context.every((segment) => segment?.kind === 'frame')) {
        return { locator: ref.locators[0], framePath: ref.context };
      }
      if (JSON.stringify(ref.context ?? []) !== JSON.stringify(rec.context ?? [])) {
        throw new RecordError(`引用 ${token} 来自其他定位上下文；请重新运行 snapshot`, { code: 'stale_ref' });
      }
      return { locator: ref.locators[0] };
    }
    const sess = browserSession || sessionName();
    const reply = fetchBox ? await callBrowser(sess, ['get', 'box', token], { check: false, timeout: 10 }, { useAsync }) : null;
    const box = reply?.box ?? null;
    if (fetchBox && ![box?.x, box?.y, box?.width, box?.height].every(Number.isFinite)) {
      throw new RecordError(`引用 ${token} 无有效位置，先刷新快照并确认元素可见`, { code: 'stale_ref' });
    }
    const isFrameRef = /^@f\d+e\d+$/i.test(token);
    return {
      ref: { role: ref.role, name: ref.name, box, ...(fetchBox ? {} : { strictBox: true }) },
      ...(isFrameRef ? { isFrameRef: true } : {}),
    };
  }
  if (rich) {
    const eqIdx = token.indexOf('=');
    const kind = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const value = eqIdx === -1 ? '' : token.slice(eqIdx + 1);
    if (['testid', 'text', 'label', 'placeholder', 'xpath', 'css'].includes(kind) && value) return { locator: { by: kind, value } };
    if (ROLE_SHORTHANDS.has(kind) && value) return { locator: { by: 'role', role: kind, name: value } };
    if (kind === 'role' && value) {
      const bracket = /^([A-Za-z][A-Za-z0-9_-]*)\s*\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*?))(?:\s+[is])?\s*\](?:\[.*\])?$/i.exec(value.trim());
      if (bracket) {
        const role = bracket[1].trim();
        const name = (bracket[2] ?? bracket[3] ?? bracket[4] ?? '').trim() || null;
        return { locator: { by: 'role', role, name } };
      }
      const colonIdx = value.indexOf(':');
      const role = colonIdx === -1 ? value : value.slice(0, colonIdx);
      const name = colonIdx === -1 ? null : (value.slice(colonIdx + 1) || null);
      return { locator: { by: 'role', role, name } };
    }
    const trimmedToken = token.trim();
    const hasNonAscii = [...trimmedToken].some((ch) => ch.charCodeAt(0) > 127);
    if (trimmedToken && hasNonAscii && !/[#[\]>~*]|^[.:]|:(?:nth|first|last|not|has|is|where)\b/i.test(trimmedToken)) {
      return { locator: { by: 'text', value: trimmedToken } };
    }
  }
  const trimmedRaw = String(token || '').trim();
  if (trimmedRaw.startsWith('//') || trimmedRaw.startsWith('.//')) return { locator: { by: 'xpath', value: trimmedRaw } };
  return { locator: { by: 'css', value: token } };
}

function asTarget(locator) {
  if (locator.by === 'css') return locator.value;
  if (locator.by === 'role') return `role=${locator.role}:${locator.name || ''}`;
  return `${locator.by}=${locator.value}`;
}

// text= the way a model copies it from a snapshot: the accessible name carries a required mark or colon the element's own text lacks.
async function looseTextTarget(rec, token, callOpts) {
  const wanted = token.slice(5).trim();
  const bare = wanted.replace(/\s*[*:：]\s*$/, '').trim();
  if (!bare) return null;
  if (bare !== wanted) {
    const exact = await describeSpec({ locator: { by: 'text', value: bare }, preferTop: true }, rec, callOpts);
    if (exact?.locators?.length) return exact;
  }
  const literal = bare.includes('"') ? "'" + bare + "'" : '"' + bare + '"';
  if (bare.includes('"') && bare.includes("'")) return null;
  const holds = 'contains(normalize-space(.), ' + literal + ')';
  const value = '//*[not(self::script or self::style) and ' + holds + ' and not(.//*[' + holds + '])]';
  return await describeSpec({ locator: { by: 'xpath', value }, only: true }, rec, callOpts);
}

export function normalizeRefToken(rec, token) {
  return normalizeBareRefToken(rec?.refs, token);
}

export async function resolveTarget(rec, token, rich = false, { browserSession = null, useAsync = false, preferTop = false, currentUrl = '' } = {}) {
  token = normalizeRefToken(rec, token);
  if (AT_REF_RE.test(String(token || '').trim())) {
    const liveUrl = currentUrl || activeTabUrl(rec) || '';
    if (browserSession && browserDraft.hasDraft(browserSession)) {
      browserDraft.validateActionRef(browserSession, token, { currentUrl: liveUrl });
    }
    browserDraft.validateActionRef(rec, token, { currentUrl: liveUrl });
  }
  const callOpts = { browserSession, useAsync };
  let spec;
  let found;
  let loose = false;
  if (token.startsWith('@') && isUniqueRef(rec, token)) {
    spec = await parseSpec(rec, token, rich, { fetchBox: false, ...callOpts });
    found = await describeSpec(spec, rec, callOpts);
    if (!(found?.locators?.length)) {
      spec = await parseSpec(rec, token, rich, { fetchBox: true, ...callOpts });
      found = await describeSpec(spec, rec, callOpts);
    }
  } else {
    spec = await parseSpec(rec, token, rich, callOpts);
    if (preferTop && spec.locator) spec.preferTop = true;
    found = await describeSpec(spec, rec, callOpts);
    // Only re-read the DOM before an action. Snapshot references must never be retried.
    if (!found && preferTop && useAsync && token.startsWith('css=')) {
      const deadline = performance.now() + 2500;
      while (!found && performance.now() < deadline) {
        await sleepMs(150);
        found = await describeSpec(spec, rec, callOpts);
      }
    }
    if (!(found?.locators?.length) && preferTop && token.startsWith('text=')) {
      found = await looseTextTarget(rec, token, callOpts);
      loose = Boolean(found?.locators?.length);
    }
  }
  if (!(found?.locators?.length)) {
    if (token.startsWith('@')) {
      throw new RecordError(`引用 ${token} 已失效或元素已不在当前页面；请先重新运行 snapshot 获取最新 @编号`, { code: 'stale_ref' });
    }
    let hint = preferTop ? '先 ["snapshot"] 找到它的 @编号，或改用 css= / xpath= 定位' : '先运行 autoskill browser snapshot --all 找到它的 @编号，或改用 CSS / xpath= 定位';
    if (token.startsWith('text=')) hint = `text= 要求与元素的完整文字完全一致（不是包含）；${hint}`;
    else if (token.startsWith('testid=')) hint = `页面上没有 data-testid 为这个值的元素；${hint}`;
    throw new RecordError(`页面上找不到 ${token}；${hint}`, { code: 'locator_not_found' });
  }
  const explicit = !token.startsWith('@') && !loose ? spec.locator : null;
  // Deep targets carry only paths verified against the resolved element; the model's own path is not re-added unverified.
  if (explicit && explicit.by === 'xpath' && !rec?.deep) {
    const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    found.locators = [explicit, ...found.locators.filter((loc) => !eq(loc, explicit))];
  }
  return found;
}

export function plainSecretRef(text) {
  return text.startsWith('secret:') && SECRET_NAME.test(text.slice(7)) ? `\${ENV:${text.slice(7)}}` : text;
}

export function createRecordingBuiltins() {
  const nowMs = Date.now();
  return {
    timestamp: String(Math.floor(nowMs / 1000)),
    timestamp_ms: String(nowMs),
    random: randomBytes(3).toString('hex'),
    uuid: randomUUID(),
    run_seq: '1',
  };
}

export function secretValue(rec, text, _isSecretField = false) {
  if (rec?.builtins && typeof rec.builtins === 'object') {
    ir.set_variables(rec.builtins);
  }
  const existingSecrets = Array.isArray(rec.secrets) ? rec.secrets : [];
  if (secrets.references(text).size) {
    rec.secrets = [...new Set([...existingSecrets, ...secrets.references(text)])].sort();
    return [secrets.resolve(ir.expand(text)), text];
  }
  return [ir.expand(text), text];
}

const PAGE_TEXT_JS = `JSON.stringify((() => {
  const parts = [];
  let blocked = false;
  const walk = (doc, depth) => {
    if (!doc || !doc.body) return;
    parts.push(doc.body.innerText || '');
    if (depth >= 2) return;
    for (const frame of doc.querySelectorAll('iframe,frame')) {
      let inner = null;
      try { inner = frame.contentDocument; } catch { inner = null; }
      if (inner) walk(inner, depth + 1);
      else if (frame.getClientRects().length > 0) blocked = true;
    }
  };
  walk(document, 0);
  return { text: parts.join('\\n'), blocked };
})())`;

// One reading inside same-origin frames, following the recorded frame path from the top document.
function scopedReadScript(locator, what, arg, context) {
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    let doc = document;
    for (const segment of ${JSON.stringify(context)}) {
      const dom = make(doc);
      let host = null;
      for (const candidate of segment.locators) {
        try { host = dom.find(candidate)[candidate.nth || 0] || null; } catch { host = null; }
        if (host) break;
      }
      let inner = null;
      try { inner = segment.kind === 'shadow' ? host?.shadowRoot : host?.contentDocument; } catch { inner = null; }
      if (!inner) return null;
      doc = inner;
    }
    return make(doc).read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)});
  })())`;
}

function visibleChildFrameReadScript(locator, what, arg) {
  return `JSON.stringify((() => {
    const make = ${DOM_JS};
    let blocked = false;
    const isVisibleFrame = (frame) => {
      try {
        if (frame.getClientRects().length === 0) return false;
        const st = (frame.ownerDocument?.defaultView || window).getComputedStyle(frame);
        return Boolean(st && st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity || '1') > 0);
      } catch { return false; }
    };
    const walk = (doc, depth) => {
      if (!doc || depth >= 2) return null;
      const frames = Array.from(doc.querySelectorAll('iframe,frame')).filter(isVisibleFrame);
      frames.sort((a, b) => Number(Boolean(b.closest?.('.layui-show,.active,.is-active'))) - Number(Boolean(a.closest?.('.layui-show,.active,.is-active'))));
      for (const frame of frames) {
        let inner = null;
        try { inner = frame.contentDocument; } catch { inner = null; }
        if (!inner) { blocked = true; continue; }
        const dom = make(inner);
        const found = dom.find(${JSON.stringify(locator)});
        if (found.length > (${JSON.stringify(locator.nth ?? 0)})) {
          return { matched: true, value: dom.read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)}) };
        }
        const nested = walk(inner, depth + 1);
        if (nested?.matched) return nested;
      }
      return null;
    };
    const hit = walk(document, 0);
    return hit ? { ...hit, blocked } : { matched: false, value: null, blocked };
  })())`;
}

export class PageProbe {
  constructor(rec = null, attached = null, { browserSession = null, useAsync = false } = {}) {
    this.rec = rec ?? {};
    this.attached = attached;
    this.context = structuredClone(this.rec.context ?? []);
    this.browserSession = browserSession;
    this.useAsync = Boolean(useAsync);
  }

  _session() { return this.browserSession || sessionName(); }

  async _read(locator, what, arg = null) {
    const context = locator.context ?? this.context;
    if (this.attached) return await this.attached.read(locator, what, arg, context);
    const evalJson = async (script) => {
      const result = (await callBrowser(this._session(), ['eval', '--stdin'], { stdinText: script, timeout: 10 }, { useAsync: this.useAsync }))?.result;
      return typeof result === 'string' ? JSON.parse(result) : null;
    };
    // The whole page as replay reads it: the top document and every accessible frame (CDP fallback for cross-origin OOPIFs).
    if (this.rec.deep && what === 'text' && !context?.length && locator.by === 'css' && /^(body|html)$/i.test(String(locator.value || '').trim())) {
      const res = await evalJson(PAGE_TEXT_JS);
      if (res && typeof res === 'object') {
        if (res.blocked) {
          try {
            const full = await AttachedPage.open(this._session(), this.rec, (attached) => attached.deepPageText(), { useAsync: this.useAsync });
            if (typeof full === 'string') return full;
          } catch { /* Degrade gracefully to same-origin text when CDP attach is unavailable. */ }
        }
        return res.text ?? '';
      }
      return res;
    }
    if (context?.length && context.every((segment) => segment?.kind === 'frame' || segment?.kind === 'shadow')) {
      const { context: _dropped, ...plain } = locator;
      const res = await evalJson(scopedReadScript(plain, what, arg, context));
      if (res === null) {
        try {
          return await AttachedPage.open(this._session(), this.rec, (attached) => attached.read(plain, what, arg, context), { useAsync: this.useAsync });
        } catch {
          return what === 'count' ? 0 : null;
        }
      }
      return res;
    }
    if (context?.length) {
      return await AttachedPage.open(this._session(), this.rec, (attached) => attached.read(locator, what, arg, context), { useAsync: this.useAsync });
    }
    const script = `JSON.stringify((${DOM_JS})().read(${JSON.stringify(locator)}, ${JSON.stringify(what)}, ${JSON.stringify(arg)}))`;
    const topRes = await evalJson(script);
    const topMissed = what === 'count'
      ? Number(topRes || 0) <= (locator.nth ?? 0)
      : (topRes === null || topRes === undefined || topRes === false || topRes === '');
    if (topMissed) {
      const childRes = await evalJson(visibleChildFrameReadScript(locator, what, arg));
      if (childRes?.matched) return childRes.value;
    }
    return topRes;
  }

  async count(locator) { return Number((await this._read(locator, 'count')) || 0); }

  read(locator, what, arg = null) { return this._read(locator, what, arg); }

  url() {
    if (this.useAsync && typeof agent.callAsync === 'function') {
      return agent.callAsync(this._session(), ['get', 'url'], { timeout: 10 }).then((o) => browserConfig.fromBrowserLoopbackUrl(o?.url ?? ''));
    }
    return browserConfig.fromBrowserLoopbackUrl(agent.call(this._session(), ['get', 'url'])?.url ?? '');
  }

  title() {
    if (this.useAsync && typeof agent.callAsync === 'function') {
      return agent.callAsync(this._session(), ['get', 'title'], { timeout: 10 }).then((o) => o?.title ?? '');
    }
    return agent.call(this._session(), ['get', 'title'])?.title ?? '';
  }
}

function fitWindow() {
  if (browserConfig.headed()) return;
  try { agent.call(sessionName(), ['set', 'viewport', '1920', '1080'], { check: false }); }
  catch { /* Small viewport is non-fatal. */ }
}

const AUTO_CAPTCHA_JS = `(() => {
  const kw = /captcha|验证码|code|verify|kaptcha|checkcode|vcode|yzm|authcode|imgcode/i;
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    const tid = el.getAttribute('data-testid');
    if (tid && document.querySelectorAll('[data-testid="' + esc(tid) + '"]').length === 1) return '[data-testid="' + tid.replace(/"/g, '\\"') + '"]';
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 6) {
      if (cur.id && document.querySelectorAll('#' + esc(cur.id)).length === 1) { parts.unshift('#' + esc(cur.id)); break; }
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) { if (sib.tagName === cur.tagName) idx += 1; sib = sib.previousElementSibling; }
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      cur = cur.parentElement;
    }
    const sel = parts.join(' > ');
    try { return (sel && document.querySelector(sel) === el) ? sel : ''; } catch (_e) { return ''; }
  };
  const isVis = (el, minW, minH, maxW, maxH) => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < minW || r.height < minH || r.width > maxW || r.height > maxH) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
    if (el.tagName === 'IMG' && (!el.complete || (el.naturalWidth === 0 && r.width === 0))) return false;
    return true;
  };
  let captchaInput = null;
  for (const inp of document.querySelectorAll('input')) {
    const t = (inp.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password', 'file'].includes(t)) continue;
    if (!isVis(inp, 30, 14, 600, 120)) continue;
    const labelText = inp.id ? ((document.querySelector('label[for="' + esc(inp.id) + '"]') || {}).textContent || '') : '';
    const text = [inp.placeholder, inp.name, inp.id, inp.className, inp.getAttribute('aria-label'), inp.getAttribute('data-testid'), labelText].join(' ');
    if (kw.test(text)) { captchaInput = inp; break; }
  }
  const nearSet = new Set();
  if (captchaInput) {
    let box = captchaInput.parentElement;
    for (let depth = 0; box && depth < 4; depth += 1, box = box.parentElement) {
      for (const el of box.querySelectorAll('img, canvas')) nearSet.add(el);
      if (nearSet.size > 0) break;
    }
  }
  let best = null;
  let bestScore = 0;
  for (const el of document.querySelectorAll('img, canvas')) {
    if (!isVis(el, 20, 12, 600, 250)) continue;
    const r = el.getBoundingClientRect();
    const src = el.tagName === 'IMG' ? (el.getAttribute('src') || '') : '';
    const hay = [el.alt, el.title, el.className, el.id, el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('data-testid'), src].join(' ');
    let score = (kw.test(hay) ? 100 : 0) + (nearSet.has(el) ? 80 : 0) + (el.tagName === 'CANVAS' ? 40 : 0);
    if (el.tagName === 'IMG' && (src.startsWith('data:image/') || src.startsWith('blob:'))) score += 35;
    const ratio = r.width / Math.max(1, r.height);
    if (ratio >= 1.2 && ratio <= 6.0 && r.width <= 320 && r.height <= 120) score += 20;
    if (score > bestScore) { bestScore = score; best = el; }
  }
  return JSON.stringify({
    imageSelector: best && bestScore >= 35 ? cssPath(best) : '',
    inputSelector: captchaInput ? cssPath(captchaInput) : '',
  });
})()`;

function discoverCaptchaSelectors() {
  const raw = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: AUTO_CAPTCHA_JS, check: false, timeout: 10 })?.result;
  if (typeof raw !== 'string' || !raw) return { imageSelector: '', inputSelector: '' };
  try {
    const parsed = JSON.parse(raw);
    return {
      imageSelector: String(parsed?.imageSelector || ''),
      inputSelector: String(parsed?.inputSelector || ''),
    };
  } catch {
    return { imageSelector: '', inputSelector: '' };
  }
}

async function elementPng(locator, rec = null) {
  if (rec?.context?.length) return AttachedPage.open(sessionName(), rec, (attached) => attached.image(locator));
  const script = `(() => { const el = (${DOM_JS})().find(${JSON.stringify(locator)})[${locator.nth ?? 0}];`
    + "if (!el) return ''; if (el.tagName === 'CANVAS') return el.toDataURL('image/png');"
    + "const r = el.getBoundingClientRect(); const w = el.naturalWidth || el.width || Math.round(r.width); const h = el.naturalHeight || el.height || Math.round(r.height);"
    + "const c = document.createElement('canvas'); c.width = w; c.height = h;"
    + "c.getContext('2d').drawImage(el, 0, 0, c.width, c.height); return c.toDataURL('image/png'); })()";
  const result = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: script, check: false })?.result;
  if (typeof result === 'string' && result.startsWith('data:image/png;base64,')) {
    return Buffer.from(result.split(',', 2)[1], 'base64');
  }
  try {
    return await AttachedPage.open(sessionName(), rec, (attached) => attached.image(locator));
  } catch {
    throw new RecordError('读不到验证码图片的像素（目标不是图片或画布，或图片来自其他站点）；这一次请用户手动输入验证码');
  }
}

export function launchBrowserArgs(config, stateFile, approvedEntry = null, browser = null) {
  const launch = agent.launchArgs(config.allowed_origins, stateFile, ir.ignore_https_errors(config), browser);
  if (approvedEntry) launch.origin = new URL(approvedEntry).origin;
  return { launch, initial: ['tab', 'list'] };
}

function launchBrowser(config, stateFile, approvedEntry = null) {
  const problem = displayProblem(headed());
  if (problem) throw new RecordError(problem);
  const browsers = [...new Set([chrome(), chrome({ bundled: true })].filter(Boolean))];
  if (!browsers.length) browsers.push(null);
  for (let i = 0; i < browsers.length; i += 1) {
    const { launch, initial } = launchBrowserArgs(config, stateFile, approvedEntry, browsers[i]);
    try {
      agent.call(sessionName(), initial, { launch, timeout: 90 });
      break;
    } catch (error) {
      if (!(error instanceof agent.AgentError)) throw error;
      agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
      if (i === browsers.length - 1) throw new RecordError(agent.launchProblem(error));
    }
  }
}

function reuseStages(projectId, caseId, loginCase, login) {
  const c = projects.getCase(projectId, caseId);
  const extensions = c.extensions ?? {};
  if (c.kind !== 'ui' || c.lifecycle !== 'active') throw new RecordError('同页前置需要当前项目中有效的可复用页面用例');
  if (extensions.postconditions || extensions.oracle?.source === 'observation' || extensions.functional_design?.state === 'unmapped') {
    throw new RecordError('此用例需要独立工作流验证，不能仅执行其页面步骤来准备现场');
  }
  const dependencies = projects.dependsOn(c);
  if (dependencies.some((dep) => dep !== loginCase)) throw new RecordError('此用例还有登录之外的用例依赖。请先使用原工作流执行这些依赖');
  if (dependencies.length && !login) throw new RecordError('此用例依赖项目登录，不能在 --no-login 下执行');
  const automation = extensions.automation;
  ir.validate(automation);
  const flow = Object.fromEntries(Object.entries(automation).filter(([k]) => k !== 'setup_cases'));
  ir.validate_setup(flow);
  const stages = [
    ...(automation.setup_cases ?? []),
    { case_id: caseId, revision: c.revision, content_hash: executionInputs.contentHash(c), automation: flow },
  ];
  const managedLogin = dependencies.length && stages.every((s) => s.case_id !== loginCase) ? loginCase : null;
  return [stages, managedLogin];
}

async function prepareReuse(rec, config) {
  const stages = rec.setup_cases;
  const receiptsPath = join(recordingDir(), 'setups', randomUUID().replaceAll('-', ''));
  rec.setup_status = 'running';
  rec.setup_evidence = dataRefs.store(receiptsPath);
  saveRec(rec);
  const receipts = await AttachedPage.open(sessionName(), rec, async (attached) => {
    const driver = await PlaywrightDriver.attached(attached.page, config);
    const out = await ui.runSetup(driver, stages, config, receiptsPath, 'recording.png');
    if (out.at(-1).status === 'Pass' && attached.page.context().pages().length !== 1) {
      out.at(-1).status = 'Blocked';
      out.at(-1).reason = '前置改变了标签页数量，无法确认原页面的接续状态';
    }
    return out;
  });
  executionInputs.writeJson(join(receiptsPath, 'receipt.json'), receipts);
  rec.setup_results = receipts.map((item) => ({ case_id: item.case_id, revision: item.revision, content_hash: item.content_hash, status: item.status }));
  const last = receipts.at(-1);
  if (last.status !== 'Pass') {
    unlinkIfPresent(recFile());
    throw new RecordError(`前置用例 ${last.case_id} 未通过：${last.reason || last.status}。执行证据：${rec.setup_evidence}`);
  }
  rec.setup_status = 'verified';
  saveRec(rec);
  return { url: new PageProbe().url(), slow: false, seconds: 0 };
}

const setupSummary = (rec) => (rec.setup_cases?.length
  ? { setup: { status: rec.setup_status, cases: rec.setup_results ?? [], evidence: rec.setup_evidence } }
  : {});

export function shouldReuseLiveBrowser(rec, stateFile, curState = null) {
  if (!rec || rec.as_login || rec.setup_cases?.length) return false;
  // NEVER reuse live browser (nor delete stateFile) when a stateFile must be applied
  // (e.g., saved login state, freshly run managed login, or transitioning from --no-login).
  if (stateFile) return false;
  // NEVER reuse a live page that is stuck on a login/password form.
  if (curState?.password === true) return false;
  return true;
}

async function openRecording(rec, config, startUrl, stateFile) {
  const canReuseLive = shouldReuseLiveBrowser(rec, stateFile)
    && agent.call(sessionName(), ['tab', 'list'], { check: false, timeout: 10 }) !== null;
  let networkCapture = null;
  let page = null;
  if (canReuseLive) {
    try {
      const cur = pageState();
      const curUrl = String(cur?.url || '');
      const onSameSite = /^https?:\/\//i.test(curUrl) && sameOriginOrHttpsUpgrade(curUrl, config.base_url);
      if (onSameSite && shouldReuseLiveBrowser(rec, stateFile, cur)) {
        networkCapture = await capture.start(sessionName(), recordingDir());
        if (rec.explicit_url) {
          page = await openUrl(startUrl, Number(config.page_load_seconds ?? 90));
        } else {
          rec.start_url = relative(curUrl, config.base_url);
          page = cur;
        }
        rec.network_capture = networkCapture;
        return page;
      }
    } catch {
      await capture.stop(networkCapture);
      networkCapture = null;
    }
  }
  agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
  try {
    launchBrowser(config, stateFile, rec.approved_entry ?? null);
    fitWindow();
    const reuse = Boolean(rec.setup_cases?.length);
    page = reuse ? await prepareReuse(rec, config) : null;
    networkCapture = await capture.start(sessionName(), recordingDir());
    if (!reuse) page = await openUrl(startUrl, Number(config.page_load_seconds ?? 90));
  } catch (error) {
    await capture.stop(networkCapture);
    agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    if (rec.setup_status === 'verified') { rec.setup_status = 'interrupted'; saveRec(rec); }
    throw error;
  } finally { if (stateFile) unlinkIfPresent(stateFile); }
  rec.network_capture = networkCapture;
  if (rec.setup_cases?.length) saveRec(rec);
  return page;
}

function loginScope(config) {
  const environment = projects.environment_of(config, null, true);
  const account = projects.account_of(config, environment, null, true, false);
  return [String(account?.platform_id || environment?.platform_id || ''), String(environment?.id || ''), String(account?.id || '')];
}

function loadScopedUi(projectId, config) {
  const [platformId, envId, accountId] = loginScope(config);
  const saved = platformId || accountId
    ? sessions.load(projectId, { platform_id: platformId, environment_id: envId, account_id: accountId })
    : sessions.load(projectId);
  return saved.ui && typeof saved.ui === 'object' && Object.keys(saved.ui).length ? saved.ui : {};
}

export async function runManagedLogin(projectId, managedLogin, config, runnerMod) {
  const runner = runnerMod ?? await import('../runner.mjs');
  const run = await runner.create(projectId, [managedLogin], 'playwright', { trigger: 'login' });
  const outcome = await runner.execute(run.id);
  if (outcome.status !== 'Pass') {
    const row = database.one('SELECT reason FROM results WHERE run_id = ? ORDER BY id DESC', [run.id]);
    throw new RecordError(`自动登录没有成功，录制未开始：${row?.reason || '请检查登录用例和凭据'}`);
  }
  const stateFile = join(recordingDir(), 'recording-state.json');
  const rawUi = loadScopedUi(projectId, config);
  const adaptedUi = Object.keys(rawUi).length && config?.base_url ? sessions.cloneStateForOrigin(rawUi, config.base_url) : rawUi;
  writeFileSync(stateFile, JSON.stringify(adaptedUi), 'utf-8');
  return stateFile;
}

function annotateStartResult(result, page, rec, config, stages, startUrl, asLogin, usedLogin, notes) {
  if (page.slow) {
    notes.push(`页面加载很慢，等了 ${page.seconds.toFixed(0)} 秒仍未完全加载，已继续；元素可能还没出齐，必要时再运行 autoskill browser snapshot`);
  } else if (page.seconds >= 20) {
    notes.push(`页面加载用了 ${page.seconds.toFixed(0)} 秒`);
  }
  if (!stages.length && relative(page.url, config.base_url).replace(/\/+$/, '') !== rec.start_url.replace(/\/+$/, '')) {
    result.redirected = `打开的是 ${startUrl}，页面跳转到了 ${page.url}`;
  }
  if (page.password && !asLogin && !usedLogin) {
    result.needs_login = '页面上有密码输入框，看起来要先登录才能继续。保留当前浏览器和录制会话，'
      + '用户可以在此窗口手动登录；完成后保持相同 --session 运行 autoskill browser snapshot，'
      + '必要时用 browser wait 或 browser tab list 确认登录后的页面，再继续操作。'
      + '如果需要自动登录用例，按 SKILL.md「登录」一节另行录制；账号密码不要猜。'
      + '如果要测的就是这个登录页本身，可以直接继续';
  }
  if (notes.length) result.notes = notes;
}

async function snapshotPlan(planMod = null) {
  try {
    const plan = planMod ?? await import('../plan.mjs');
    const sheet = plan.show({ recording: true });
    const out = {};
    for (const key of ['task_id', 'draft_task_id', 'design_version', 'design_hash', 'excel', 'project', 'cases']) {
      if (Object.hasOwn(sheet, key)) out[key] = sheet[key];
    }
    return out;
  } catch { return null; }
}

function identity(rec) {
  const result = { session_id: rec.session_id ?? null, browser_session: sessionName(), headed: rec.headed };
  if (rec.active_tab) result.tab = rec.tab_map[rec.active_tab];
  return result;
}

function activeTabUrl(rec) {
  for (const item of rec.tab_info ?? []) if (item.active && item.url) return String(item.url);
  return '';
}

export { sameOriginOrHttpsUpgrade };

async function settlePostLoginModals(skipToken = '') {
  const hints = [];
  const raw = String(skipToken || '').trim();
  if (raw) {
    const eq = raw.indexOf('=');
    hints.push(eq >= 0 ? raw.slice(eq + 1).trim() : raw);
  }
  const script = `(${ui.DISMISS_POST_LOGIN_NOTICE_FN.toString()})(${JSON.stringify(hints)})`;
  let total = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    const out = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: script, check: false, timeout: 5 })?.result;
    const count = Number(out) || 0;
    if (!count) break;
    total += count;
    await sleepMs(100);
  }
  return total;
}

export function checkPageScope(rec, url) {
  const entry = rec.approved_entry;
  if (!entry) return;
  const trimmed = String(url ?? '').trim();
  if ((!trimmed || trimmed === 'about:blank') && ((rec.visited_urls?.length ?? 0) > 0 || rec.start_url)) {
    throw new RecordError(
      '录制浏览器会话在上一条命令结束后被重置为 about:blank（常见于每条命令退出后自动回收子进程的隔离环境）。请先后台启动 autoskill dashboard 并设置 AUTOSKILL_BRIDGE=on 保持浏览器会话，或改用 browser batch / case submit 在单条命令内完成操作',
      { code: 'browser_session_lost', details: { url: trimmed || 'about:blank', approved_entry: entry } },
    );
  }
  if (!/^https?:\/\//i.test(trimmed) || !sameOriginOrHttpsUpgrade(trimmed, entry)) {
    throw new RecordError(`当前页面已超出录制授权站点，请执行 qa act --open ${entry}（或 browser open ${entry}）返回授权首页，改用 qa find 查找站内栏目`);
  }
}

function checkDirectNavigation(rec, url) {
  const entry = rec.approved_entry;
  if (!entry) return;
  if (sameOriginOrHttpsUpgrade(url, entry)) return;
  throw new RecordError('不能直接导航到未授权站点的页面。请在项目允许的站点范围内继续操作');
}

function recordCandidateHub(rec, curUrl, items) {
  const norm = normUrl(curUrl);
  if (!norm || !/^https?:\/\//i.test(norm) || items.length < 2) return;
  const hubs = Array.isArray(rec.candidate_hubs) ? rec.candidate_hubs.filter((hub) => hub?.norm_url && hub.norm_url !== norm) : [];
  hubs.push({ url: curUrl, norm_url: norm, candidates: items.slice(0, 8).map((item) => ({ text: item.text, url: item.url, target: item.target })) });
  rec.candidate_hubs = hubs.slice(-5);
  saveRec(rec);
}

function nearestBacktrackHub(rec, curUrl) {
  const curNorm = normUrl(curUrl);
  const visited = new Set((rec.visited_urls ?? []).map((u) => normUrl(u)));
  const hubs = Array.isArray(rec.candidate_hubs) ? rec.candidate_hubs : [];
  for (let i = hubs.length - 1; i >= 0; i -= 1) {
    const hub = hubs[i];
    if (!hub?.url || hub.norm_url === curNorm) continue;
    const remaining = (hub.candidates ?? []).filter((cand) => !visited.has(normUrl(cand.url)));
    if (remaining.length > 0) return { url: hub.url, remaining: remaining.slice(0, 4) };
  }
  return null;
}

function normUrl(url) {
  const cleaned = (url || '').split('#', 1)[0].replace(/\/+$/, '');
  return cleaned || ((url || '').trim().startsWith('/') ? '/' : '');
}

export const AS_LOGIN_STEP_BUDGET = 12;

export function buildAsLoginStepWarning(rec) {
  if (!rec?.as_login || !Array.isArray(rec.steps) || rec.steps.length < AS_LOGIN_STEP_BUDGET) return null;
  return {
    warning: 'as_login_step_budget_exceeded',
    step_count: rec.steps.length,
    hint: '登录录制（--as-login）已达到或超过 12 步，建议尽快运行 autoskill record stop --title "登录" 结束登录态录制，再开启业务用例录制',
  };
}

function recordStep(rec, step) {
  if (!rec.steps.length && (rec.plan_at_start === null || rec.plan_at_start === undefined)) rec.plan_at_start = null;
  rec.steps.push(step);
  saveRec(rec);
  const loginWarn = buildAsLoginStepWarning(rec);
  return {
    recorded: rec.steps.length,
    step: ir.describe(step),
    ...(loginWarn ? { warning: loginWarn.warning, warning_hint: loginWarn.hint } : {}),
  };
}

function recordVisitedUrl(rec, url) {
  const norm = normUrl(url);
  if (norm && /^https?:\/\//i.test(norm)) {
    if (!rec.visited_urls) rec.visited_urls = [];
    if (!rec.visited_urls.includes(norm)) { rec.visited_urls.push(norm); saveRec(rec); }
  }
}

function after(rec, result, { url = null } = {}) {
  const resolved = url || new PageProbe().url();
  checkPageScope(rec, resolved);
  recordVisitedUrl(rec, resolved);
  Object.assign(result, { url: resolved }, identity(rec));
  try {
    ir.check_origin(resolved, projects.config(rec.project_id).allowed_origins);
  } catch (error) {
    if (error?.name === 'PermissionError') result.warning = error.message;
    else throw error;
  }
  return result;
}

async function handlePreviousRecordingOnStart(projectId, { planCase, asLogin, isExplore }, notes) {
  const previous = current(false);
  if (!previous) return;
  if (['running', 'verified', 'interrupted'].includes(previous.setup_status)) {
    throw new RecordError('上次录制尚未就绪。请先用 record status 核对前置回执和现场，避免重复操作');
  }
  const hasLivePage = /^https?:\/\//i.test(pageState().url);
  const prevUnbound = !previous.as_login && !(previous.plan_case_id || previous.planned_case);
  const canAutoTransition = prevUnbound && previous.project_id === projectId && Boolean(planCase || asLogin || isExplore);
  if (hasLivePage && !canAutoTransition) {
    throw new RecordError(
      '已有进行中的录制；运行 autoskill browser snapshot 接续当前浏览器，完成后运行 record stop（或运行 record cancel 放弃当前录制）',
    );
  }
  let evidence = null;
  try {
    evidence = await capture.stop(previous.network_capture);
  } finally {
    if (hasLivePage && !canAutoTransition) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
  }
  previous.network_evidence = evidence;
  if (canAutoTransition) {
    capture.discard(previous.network_capture, recordingDir());
    unlinkIfPresent(recFile());
    notes.push(`已自动关闭上一轮未绑定的探索会话（共 ${previous.steps.length} 步）并切换至当前录制`);
    return;
  }
  const retained = retainRecording(previous);
  unlinkIfPresent(recFile());
  notes.push(`上次录制的浏览器已关闭；原 ${previous.steps.length} 步和网络来源已保留：${retained}`);
}

export async function start(projectId, {
  login = true, asLogin = false, explore = false, mode = null, url = null, reuse = null, planCase = null,
  explicitHeaded = false, planMod = null, planExecMod = null, runnerMod = null,
} = {}) {
  const started = performance.now();
  const isExplore = Boolean(explore || mode === 'explore');
  const planAtStart = await snapshotPlan(planMod);
  let plannedRow = null;
  let boundDesignHash = null;
  let boundRowHash = null;
  if (planCase) {
    if (!planAtStart || planAtStart.project !== projectId) {
      throw new RecordError('当前会话没有该项目的用例草稿，请保留 plan write 所用的 --session');
    }
    plannedRow = planAtStart.cases.find((row) => row.id === planCase) ?? null;
    if (!plannedRow) {
      throw new RecordError(`用例草稿中没有编号 ${planCase}；可用编号：${planAtStart.cases.map((row) => row.id).join(', ')}`);
    }
    const planExec = planExecMod ?? await import('../plan-execution.mjs');
    boundRowHash = typeof planExec._design_hash === 'function'
      ? planExec._design_hash(plannedRow)
      : executionInputs.contentHash(plannedRow);
    boundDesignHash = planAtStart.design_hash || boundRowHash;
  }
  const notes = [];
  await handlePreviousRecordingOnStart(projectId, { planCase, asLogin, isExplore }, notes);

  const info = projects.get(projectId);
  const config = projects.config(projectId);
  const auth = projects.auth(projectId);
  if (reuse && (url || asLogin)) throw new RecordError('使用 --reuse 时从已有用例开始，不能同时指定 --url 或 --as-login');
  if (planCase && asLogin) throw new RecordError('录制登录流程（--as-login）时，不能同时指定业务用例编号 --plan');
  const loginCase = auth.ui_case ?? null;
  const [stages, managedLogin] = reuse ? reuseStages(projectId, reuse, loginCase, login) : [[], login && !asLogin ? loginCase : null];
  const landing = managedLogin && !stages.length && !url
    ? projects.getCase(projectId, managedLogin)?.extensions?.login_landing_path : null;
  const sessionUrl = !url && !asLogin && !stages.length ? taskContext.getTargetUrl(paths.localPath(), projectId) : null;
  const validSessionUrl = sessionUrl && sameOriginOrHttpsUpgrade(sessionUrl, config.base_url) ? sessionUrl : null;
  const startUrl = ir.absolute_url(stages.length ? stages[0].automation.start_url : (url || validSessionUrl || landing || info.start_url), config.base_url);
  ir.check_origin(startUrl, config.allowed_origins);
  let approvedEntry = null;
  if (planCase) {
    const baseEntry = ir.absolute_url(info.start_url, config.base_url);
    const landingEntry = landing ? ir.absolute_url(landing, config.base_url) : null;
    approvedEntry = landingEntry || baseEntry;
    if (!/^https?:\/\//i.test(approvedEntry) || !sameOriginOrHttpsUpgrade(startUrl, approvedEntry)) {
      throw new RecordError('正式用例录制必须从项目允许的同源站点地址开始');
    }
  }

  let usedLogin = false;
  let note = '';
  let stateFile = null;
  let reusedSavedLogin = false;
  if (managedLogin) {
    const savedUi = loadScopedUi(projectId, config);
    if (Object.keys(savedUi).length) {
      stateFile = join(recordingDir(), 'recording-state.json');
      writeFileSync(stateFile, JSON.stringify(sessions.cloneStateForOrigin(savedUi, startUrl)), 'utf-8');
      usedLogin = true;
      reusedSavedLogin = true;
      note = `已复用登录用例 ${managedLogin} 保存的登录态`;
    } else {
      stateFile = await runManagedLogin(projectId, managedLogin, config, runnerMod);
      usedLogin = true;
      note = `已用登录用例 ${managedLogin} 自动登录`;
    }
  }

  const builtins = createRecordingBuiltins();
  const rec = {
    project_id: projectId, session_id: taskContext.sessionId(), started_at: database.now(),
    start_url: relative(startUrl, config.base_url), steps: [], refs: {}, secrets: [],
    used_login: usedLogin, as_login: asLogin, setup_cases: stages,
    rand: randomBytes(3).toString('hex'), builtins, plan_at_start: planAtStart, headed: headed(),
  };
  if (explicitHeaded) rec.explicit_headed = true;
  if (url) rec.explicit_url = true;
  if (isExplore) rec.explore = true;
  if (planCase) {
    rec.planned_case = planCase;
    rec.plan_case_id = planCase;
    rec.design_version = planAtStart?.design_version ?? null;
    rec.design_hash = boundDesignHash;
    rec.row_design_hash = boundRowHash;
    rec.approved_entry = approvedEntry;
    if (plannedRow) {
      rec.planned_title = String(plannedRow.title || '');
      rec.planned_expected = String(plannedRow.expected || '');
    }
  }
  ir.set_rand(rec.rand);
  ir.set_variables(rec.builtins);
  let page = await openRecording(rec, config, startUrl, stateFile);
  if (reusedSavedLogin && !stages.length && page.password) {
    await capture.stop(rec.network_capture);
    rec.network_capture = null;
    rec.start_url = relative(startUrl, config.base_url);
    stateFile = await runManagedLogin(projectId, managedLogin, config, runnerMod);
    page = await openRecording(rec, config, startUrl, stateFile);
    note = `已保存登录态已失效，已用登录用例 ${managedLogin} 重新自动登录`;
  }
  if (stages.length) {
    rec.setup_status = 'ready';
    if (stages.some((stage) => stage.case_id === loginCase)) note = `已在当前窗口执行登录用例 ${loginCase}`;
  }
  await observeTabs(rec);
  if (rec.approved_entry) checkPageScope(rec, new PageProbe().url());
  if ((usedLogin || stages.length) && !asLogin) {
    await settlePostLoginModals();
  }
  let tree = await settledSnapshot(rec);
  if ((usedLogin || stages.length) && !asLogin && /\[occluded:[^\]]*(?:shade|layer|modal|dialog|overlay|mask)/i.test(tree)) {
    if ((await settlePostLoginModals()) > 0) tree = await snapshot(rec);
  }
  saveRec(rec);
  page = { ...page, ...pageState() };
  const result = {
    recording: true, project: projectId, url: page.url, title: new PageProbe().title(),
    login: note || (asLogin ? '本次录制的就是登录流程' : '未登录状态'), snapshot: tree,
    ...(planCase && plannedRow ? {
      planned_case: {
        id: plannedRow.id,
        title: String(plannedRow.title || ''),
        expected: String(plannedRow.expected || ''),
        design_version: rec.design_version,
        design_hash: rec.design_hash,
      },
    } : {}),
    ...identity(rec), ...setupSummary(rec),
  };
  annotateStartResult(result, page, rec, config, stages, startUrl, asLogin, usedLogin, notes);
  runtimeLog.info('recorder', 'record.start', {
    project_id: projectId, ms: runtimeLog.elapsedMs(started),
    meta: { as_login: asLogin, reuse: reuse || '', setup: result.setup?.status ?? 'ready' },
  });
  return result;
}

export function undo() {
  const rec = current();
  if (!rec.steps.length) throw new RecordError('还没有记录任何步骤');
  const removed = rec.steps.pop();
  if (removed?.op === 'ai_turn' || removed?.turn_id) {
    Reflect.deleteProperty(rec, 'turn');
  }
  const prevWithCtx = [...rec.steps].reverse().find((step) => Array.isArray(step?.context));
  if (!rec.steps.length) {
    rec.context = [];
  } else if (Array.isArray(removed?.context)) {
    rec.context = prevWithCtx ? structuredClone(prevWithCtx.context) : [];
  }
  saveRec(rec);
  return { removed: ir.describe(removed), remaining: rec.steps.length, note: '只撤销了记录；页面上已经发生的操作不会回退' };
}

export function status() {
  const rec = current(false);
  if (!rec) return { recording: false };
  return {
    recording: true, project: rec.project_id, started_at: rec.started_at, start_url: rec.start_url,
    steps: rec.steps.map((s) => ir.describe(s)), context: rec.context ?? [],
    ...identity(rec), ...setupSummary(rec),
  };
}

export async function cancel() {
  const rec = current(false);
  const handle = rec?.network_capture ?? null;
  let evidence;
  try { evidence = await capture.stop(handle); }
  finally { agent.call(sessionName(), ['close'], { check: false, timeout: 30 }); }
  const existed = existsSync(recFile());
  const retained = rec && (evidence.error || rec.planned_case) ? retainRecording({ ...rec, network_evidence: evidence }) : null;
  unlinkIfPresent(recFile());
  if (!retained) capture.discard(handle, recordingDir());
  if (existed || rec) runtimeLog.info('recorder', 'record.cancel', { project_id: rec?.project_id ?? null, meta: { steps: rec?.steps?.length ?? 0 } });
  return { cancelled: existed, ...(retained ? { retained_recording: retained, notes: evidence.error ? [evidence.error] : [] } : {}) };
}

const richTarget = (token) => ['xpath', 'css', 'testid', 'text', 'label', 'placeholder', 'role'].includes(token.split('=', 1)[0]);

async function scopedAct(rec, command, locator, value = null, { captureMeta = null } = {}) {
  const active = rec.active_tab;
  try {
    const actMeta = await AttachedPage.open(sessionName(), rec, (attached) => attached.act(locator, command, value));
    if (captureMeta && actMeta && typeof actMeta === 'object') {
      captureMeta.state_diff = actMeta;
    }
    return null;
  } catch (error) {
    if (error instanceof ui.StepError) throw error;
    const change = await observeTabs(rec);
    if (change?.closed.includes(rec.tab_map[active])) return change;
    const msg = String(error?.message ?? error);
    const summary = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('；') || error?.name || 'Error';
    const lowered = msg.toLowerCase();
    const occSuffix = error?.occluded_by ? `（遮挡元素：${error.occluded_by}）` : '';
    if (lowered.includes('intercepts pointer events') || lowered.includes('subtree intercepts')) {
      throw new RecordError(`元素被遮挡${occSuffix}，无法执行 ${command}（可先滚动页面或关闭遮挡弹窗）：${summary}`, {
        details: error?.occluded_by ? { occluded_by: error.occluded_by } : {},
      });
    }
    throw new RecordError(`执行 ${command} 失败${occSuffix}：${summary}`, {
      details: error?.occluded_by ? { occluded_by: error.occluded_by } : {},
    });
  }
}

async function tabCommand(rec, rest) {
  if (!rest.length || (rest.length === 1 && rest[0] === 'list')) {
    saveRec(rec);
    return { tabs: rec.tab_info, tab: rec.tab_map[rec.active_tab] };
  }
  const op = rest[0];
  const live = Object.fromEntries(rec.live_tabs.map((t) => [rec.tab_map[t], t]));
  let step;
  if (op === 'new' && rest.length <= 2) {
    const config = projects.config(rec.project_id);
    const url = rest.length === 2 ? ir.absolute_url(rest[1], config.base_url) : 'about:blank';
    if (rec.approved_entry && url !== 'about:blank') checkDirectNavigation(rec, url);
    ir.check_origin(url, config.allowed_origins);
    agent.call(sessionName(), ['tab', 'new', 'about:blank']);
    await observeTabs(rec);
    const tab = rec.tab_map[rec.active_tab];
    if (url !== 'about:blank') await openUrl(url, Number(config.page_load_seconds ?? 90));
    step = { action: 'tab_new', tab, url: relative(url, config.base_url) };
    const change = await observeTabs(rec);
    if (change) step.tabs = change;
  } else {
    const closing = op === 'close';
    const tab = closing ? (rest.length === 2 ? rest[1] : rec.tab_map[rec.active_tab]) : op;
    if ((closing && rest.length > 2) || (!closing && rest.length !== 1) || !/^t[1-9][0-9]*$/.test(tab)) {
      throw new RecordError('用法：browser tab list / tab new [地址] / tab t1 / tab close [t1]');
    }
    if (!Object.hasOwn(live, tab)) throw new RecordError(`标签页 ${tab} 不存在或已关闭；运行 browser tab list 查看当前页面`);
    if (closing && Object.keys(live).length === 1) throw new RecordError('不能关闭最后一个标签页；请结束或取消录制');
    agent.call(sessionName(), ['tab', ...(closing ? ['close'] : []), live[tab]]);
    await observeTabs(rec);
    step = { action: closing ? 'tab_close' : 'tab_switch', tab };
    if (closing) step.active = rec.tab_map[rec.active_tab];
  }
  const result = recordStep(rec, step);
  rec.refs = {};
  Reflect.deleteProperty(rec, 'exposed_refs');
  result.snapshot = await snapshot(rec);
  result.tabs = rec.tab_info;
  saveRec(rec);
  return after(rec, result);
}

async function contextCommand(rec, command, rest) {
  let path = structuredClone(rec.context ?? []);
  if (command === 'context') {
    if (rest.length > 1 || (rest.length && !['show', 'parent', 'top'].includes(rest[0]))) {
      throw new RecordError('用法：browser context show / parent / top');
    }
    if (rest[0] === 'top') path = [];
    else if (rest[0] === 'parent') path = path.slice(0, -1);
  } else if (command === 'frame' && (rest.length === 0 || (rest.length === 1 && (/^\d+$/.test(rest[0]) || ['active', 'visible'].includes(rest[0].toLowerCase()))))) {
    const token = rest.length === 0 ? 'active' : rest[0].toLowerCase();
    const indexArg = /^\d+$/.test(token) ? Number.parseInt(token, 10) : null;
    const picked = await AttachedPage.open(sessionName(), rec, async (attached) => {
      const rootHandle = await attached.root();
      try {
        return await rootHandle.evaluate(
          new Function('root', '[idxArg]', `
            const dom = (${DOM_JS})(root);
            const doc = root.ownerDocument || root;
            const win = doc.defaultView || window;
            const allFrames = Array.from(root.querySelectorAll('iframe,frame'));
            const isVis = (el) => {
              if (!el.getClientRects().length) return false;
              const r = el.getBoundingClientRect();
              if (r.width <= 4 || r.height <= 4) return false;
              const st = win.getComputedStyle(el);
              return st.display !== 'none' && st.visibility !== 'hidden' && Number.parseFloat(st.opacity || '1') > 0;
            };
            const visFrames = allFrames.filter(isVis);
            const activeTabFrames = visFrames.filter((el) => Boolean(el.closest('.layui-show,.el-tab-pane,.ant-tabs-tabpane-active,.tab-pane.active,.is-active,.active')));
            const orderedVis = activeTabFrames.length && (idxArg === null || idxArg <= 1)
              ? [...activeTabFrames, ...visFrames.filter((el) => !activeTabFrames.includes(el))]
              : visFrames;
            const wantIdx = idxArg === null || idxArg <= 1 ? 0 : idxArg - 1;
            const chosen = orderedVis[wantIdx] ?? (orderedVis.length === 0 ? allFrames[wantIdx] : null);
            if (!chosen) {
              return { error: allFrames.length === 0 ? '当前页面没有 iframe' : '未找到第 ' + (wantIdx + 1) + ' 个可见 iframe（当前可见 ' + orderedVis.length + ' 个，总计 ' + allFrames.length + ' 个）' };
            }
            const desc = dom.describe(chosen);
            let frameUrl = '';
            try { frameUrl = chosen.contentWindow?.location?.href || chosen.getAttribute('src') || ''; } catch { frameUrl = chosen.getAttribute('src') || ''; }
            return { locators: desc.locators, frameUrl };
          `),
          [indexArg],
        );
      } finally {
        await rootHandle.dispose();
      }
    });
    if (picked?.error || !picked?.locators?.length) {
      throw new RecordError(picked?.error || '当前页面未找到可用 iframe', { code: 'locator_not_found' });
    }
    const cleanFrameUrl = browserConfig.fromBrowserLoopbackUrl(String(picked.frameUrl || ''));
    path.push({
      kind: 'frame',
      locators: picked.locators,
      ...(/^https?:\/\//i.test(cleanFrameUrl) ? { frame_url: cleanFrameUrl } : {}),
    });
  } else {
    if (rest.length !== 1) throw new RecordError(`用法：browser ${command} <目标>，例如 browser ${command} '#container'`);
    const found = await resolveTarget(rec, rest[0], true);
    path.push({ kind: command, locators: found.locators });
  }
  await AttachedPage.open(sessionName(), { ...rec, context: path }, async (attached) => {
    const rootHandle = await attached.root();
    try {
      const lastSeg = path.at(-1);
      if (lastSeg?.kind === 'frame' && !lastSeg.frame_url) {
        const docUrl = await rootHandle.evaluate((r) => (r.ownerDocument || r)?.URL || '').catch(() => '');
        const cleanUrl = browserConfig.fromBrowserLoopbackUrl(docUrl);
        if (/^https?:\/\//i.test(cleanUrl)) lastSeg.frame_url = cleanUrl;
      }
    } finally {
      await rootHandle.dispose();
    }
  });
  if (JSON.stringify(path) !== JSON.stringify(rec.context ?? [])) Reflect.deleteProperty(rec, 'last_probe');
  rec.context = path;
  rec.refs = {};
  Reflect.deleteProperty(rec, 'exposed_refs');
  const tree = await snapshot(rec);
  saveRec(rec);
  return { context: path, snapshot: tree, note: '后续操作和断言使用此定位上下文；browser context top 返回主文档' };
}

async function scopedRead(rec, command, rest) {
  let what;
  let tgt;
  if (command === 'get' || command === 'is') {
    if (rest.length < 2) throw new RecordError(`用法：browser ${command} <属性> <目标>`);
    [what, tgt] = rest;
  } else {
    if (rest.length !== 1) throw new RecordError(`用法：browser ${command} <目标>`);
    [what, tgt] = [command, rest[0]];
  }
  const spec = await parseSpec(rec, tgt, true);
  return await AttachedPage.open(sessionName(), rec, async (attached) => {
    let locator = spec.locator;
    if (!locator) {
      const found = await attached.target(spec);
      if (!found) throw new RecordError(`当前定位上下文中找不到目标：${tgt}`);
      locator = found.locators[0];
    }
    if (command === 'get' && ['text', 'value', 'count', 'attribute', 'attr'].includes(what)) {
      const attribute = rest.length > 2 ? rest[2] : null;
      if ((what === 'attribute' || what === 'attr') && !attribute) throw new RecordError('get attr 需要属性名');
      const value = await attached.read(locator, what === 'attr' ? 'attribute' : what, attribute);
      return what === 'text' ? capStringResult(what, value) : { [what]: value };
    }
    if (command === 'is' && (what === 'visible' || what === 'checked')) return { [what]: Boolean(await attached.read(locator, what)) };
    if (command === 'wait') {
      const outcome = await ui.check(new PageProbe(rec, attached), { assertion: 'visible', locators: [locator], context: rec.context ?? [] }, 20);
      if (!outcome.passed) throw new RecordError(`等待当前上下文中的目标出现超时：${tgt}`);
      return { visible: true };
    }
    const node = await attached.element(locator);
    try {
      if (command === 'get' && what === 'html') return capStringResult('html', await node.innerHTML());
      if (command === 'get' && what === 'box') return { box: await node.boundingBox() };
      if (command === 'is' && what === 'enabled') return { enabled: await node.isEnabled() };
      if (command === 'is' && what === 'editable') return { editable: await node.isEditable() };
      if (command === 'scrollintoview') { await node.scrollIntoViewIfNeeded(); return { scrolled: true }; }
      throw new RecordError('当前上下文不支持这个读取参数；请使用 get text/value/count/attr/html/box 或 is visible/checked/enabled/editable');
    } finally { await node.dispose(); }
  });
}

async function targetedStep(rec, command, rest, argv) {
  if (!rest.length) throw new RecordError(`${command} 需要目标，例如 @e3`);
  const target = normalizeRefToken(rec, rest[0]);
  if (rec.used_login && !rec.as_login && rec.steps.length === 0 && (command === 'click' || command === 'dblclick') && !rec.context?.length) {
    await settlePostLoginModals(target);
  }
  const found = await resolveTarget(rec, target, true);
  const what = `${found.role || found.tag}「${found.name ?? ''}」`;
  if ((command === 'fill' || command === 'type') && !found.editable) {
    throw new RecordError(`${target} 是 ${what}，不能输入文字；编号可能来自旧的 snapshot，请用最近一次返回的 snapshot 重新确认`);
  }
  if (command === 'select' && found.tag !== 'select') {
    throw new RecordError(`${target} 是 ${what}，不是下拉框；自定义下拉请用 click 打开后再 click 选项`);
  }
  if ((command === 'check' || command === 'uncheck') && !found.checkable) {
    throw new RecordError(`${target} 是 ${what}，不是复选框或单选框；请用最近一次返回的 snapshot 重新确认`);
  }
  const step = { action: command, locators: found.locators };
  if (rec.context?.length) step.context = structuredClone(rec.context);
  let send = [...argv];
  if (target !== rest[0] && send.length > 1) send[1] = target;
  if (command === 'fill' || command === 'type' || command === 'select') {
    if (rest.length < 2) throw new RecordError(`${command} 需要内容`);
    const [typed, recordedVal] = secretValue(rec, plainSecretRef(rest[1]), false);
    step.value = recordedVal;
    send = [command, target, typed];
  }
  const locator = found.locators[0];
  if (rec.approved_entry && (command === 'click' || command === 'dblclick')) {
    const destination = typeof found.href === 'string'
      ? found.href
      : await AttachedPage.open(sessionName(), rec, async (attached) => {
          const node = await attached.element(locator);
          try { return await node.evaluate((el) => el.closest('a[href]')?.href || ''); }
          finally { await node.dispose(); }
        });
    if (destination && !/^javascript:/i.test(destination.trim())) checkPageScope(rec, destination);
  }
  let earlyChange;
  const captureMeta = {};
  if (rec.context?.length || richTarget(target) || locator.unique) {
    earlyChange = await scopedAct(rec, command, locator, send.length > 2 ? send[2] : null, { captureMeta });
  } else {
    try {
      earlyChange = await dispatch(rec, send, { captureMeta });
    } catch (error) {
      if (!(error instanceof agent.AgentError) || !error.message.toLowerCase().includes('outside the viewport')) throw error;
      agent.call(sessionName(), ['scrollintoview', target], { check: false });
      earlyChange = await dispatch(rec, send, { captureMeta });
    }
  }
  const stateDiff = captureMeta.state_diff ?? null;
  if (Array.isArray(stateDiff?.resolved_locators) && stateDiff.resolved_locators.length > 0) {
    step.locators = stateDiff.resolved_locators;
  }
  const publicDiff = stateDiff
    ? Object.fromEntries(Object.entries(stateDiff).filter(([k]) => k !== 'resolved_locators'))
    : null;
  return [step, earlyChange, publicDiff];
}

async function resolveCaptchaTargets(rec, rest) {
  if (rest.length > 2) {
    throw new RecordError('captcha 用法：autoskill browser captcha [图片目标|auto] [输入框目标|auto]');
  }
  let imgArg = rest[0] ?? 'auto';
  let inputArg = rest[1] ?? 'auto';
  if (rest.length === 1 && String(rest[0]).toLowerCase() !== 'auto') {
    const probe = await resolveTarget(rec, rest[0], true);
    if (probe.editable) {
      imgArg = 'auto';
      inputArg = rest[0];
    } else {
      imgArg = rest[0];
      inputArg = 'auto';
    }
  }
  const wantAutoImg = String(imgArg).toLowerCase() === 'auto';
  const wantAutoInput = String(inputArg).toLowerCase() === 'auto';
  const discovered = wantAutoImg || wantAutoInput ? discoverCaptchaSelectors() : { imageSelector: '', inputSelector: '' };
  if (wantAutoImg) {
    if (!discovered.imageSelector) {
      throw new RecordError('页面上未能自动定位到验证码图片；请先运行 snapshot 确认并显式传入图片 @编号');
    }
    imgArg = `css=${discovered.imageSelector}`;
  }
  if (wantAutoInput) {
    if (!discovered.inputSelector) {
      throw new RecordError('页面上未能自动定位到验证码输入框；请先运行 snapshot 确认并显式传入输入框 @编号');
    }
    inputArg = `css=${discovered.inputSelector}`;
  }
  const picture = await resolveTarget(rec, imgArg, true);
  const field = await resolveTarget(rec, inputArg, true);
  return { picture, field, inputArg };
}

async function executeCaptchaStep(rec, rest) {
  const captcha = await import('../captcha.mjs');
  const { picture, field, inputArg } = await resolveCaptchaTargets(rec, rest);
  const recognized = await captcha.solve(await elementPng(picture.locators[0], rec));
  const useScoped = Boolean(rec.context?.length || richTarget(inputArg) || !String(inputArg).startsWith('@'));
  const earlyChange = useScoped
    ? await scopedAct(rec, 'fill', field.locators[0], recognized)
    : await dispatch(rec, ['fill', inputArg, recognized]);
  const step = { action: 'captcha', locators: field.locators, image: picture.locators };
  if (rec.context?.length) step.context = structuredClone(rec.context);
  return [step, earlyChange, recognized];
}

async function browserAction(rec, command, rest, argv, config) {
  let earlyChange = null;
  let recognized = null;
  let step;
  if (command === 'open') {
    if (!rest.length) throw new RecordError('open 需要地址');
    const url = ir.absolute_url(rest[0], config.base_url);
    checkDirectNavigation(rec, url);
    ir.check_origin(url, config.allowed_origins);
    await openUrl(url, Number(config.page_load_seconds ?? 90));
    rec.context = [];
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    step = { action: 'goto', url: relative(url, config.base_url) };
  } else if (command === 'reload') {
    agent.call(sessionName(), ['reload'], { timeout: 90 });
    await waitReady(Number(config.page_load_seconds ?? 90));
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    step = { action: 'reload' };
  } else if (command === 'press') {
    if (rest.length !== 1 || rest[0].startsWith('@')) {
      throw new RecordError('press 只接受一个按键名，例如 browser press Enter；先点击或填入目标以设置焦点');
    }
    let observation = null;
    try { observation = agent.call(sessionName(), ['eval', '--stdin'], { stdinText: `(${DOM_JS})().focusHint()`, check: false, timeout: 2 }); }
    catch { observation = null; }
    earlyChange = await dispatch(rec, ['press', rest[0]]);
    step = { action: 'press', key: rest[0], key_target: 'active' };
    if (observation?.result) step.focus_hint = observation.result;
  } else if (command === 'captcha') {
    [step, earlyChange, recognized] = await executeCaptchaStep(rec, rest);
  } else if (command === 'upload') {
    if (rest.length < 2) throw new RecordError('upload 需要目标与文件路径，例如 autoskill browser upload @e4 ./fixture.png');
    const targetArg = rest[0];
    const resolvedFiles = rest.slice(1).map((filePath) => {
      if (!ir.is_safe_upload_path(filePath)) throw new RecordError(`禁止上传敏感路径：${filePath}`);
      const abs = resolve(filePath);
      if (!existsSync(abs)) throw new RecordError(`上传文件不存在：${abs}`);
      return abs;
    });
    const field = await resolveTarget(rec, targetArg, true);
    earlyChange = await dispatch(rec, ['upload', targetArg, ...resolvedFiles]);
    step = { action: 'upload', locators: field.locators, files: resolvedFiles };
    if (rec.context?.length) step.context = structuredClone(rec.context);
  } else if (command === 'dialog') {
    const response = String(rest[0] || '').toLowerCase();
    if (!['accept', 'dismiss'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字] 或 dismiss，例如 autoskill browser dialog accept');
    }
    const promptText = response === 'accept' && rest.length > 1 ? rest.slice(1).join(' ') : null;
    agent.call(sessionName(), argv, { check: false });
    step = { action: 'dialog', response, ...(promptText !== null ? { prompt_text: promptText } : {}) };
  } else if (TARGETED.has(command)) {
    [step, earlyChange, recognized] = await targetedStep(rec, command, rest, argv);
  } else if (command === 'eval') {
    throw new RecordError('录制不支持直接 eval；请使用 browser get text/value/attr/html <目标>、browser probe <短语> 或 browser links');
  } else {
    return [null, null, null];
  }
  return [step, earlyChange, recognized];
}

function currentDoc(rec) {
  const tab = identity(rec).tab;
  if (!rec.context?.length) return { url: activeTabUrl(rec) || '', is_main_frame: true, scope: 'document', tab };
  return AttachedPage.open(sessionName(), rec, async (attached) => {
    const doc = await attached.evaluate((root) => {
      const d = root.ownerDocument || root;
      return { url: d.URL, title: d.title, is_main_frame: d.defaultView === d.defaultView?.top, scope: root.nodeType === 11 ? 'shadow' : 'document' };
    });
    return { ...doc, tab };
  });
}

async function captureScreenshot(rec, args) {
  const captureElement = async (selector, filePath, settings, nativeCapture = null) => {
    try {
      return await AttachedPage.open(sessionName(), rec, async (attached) => {
        const spec = await parseSpec(rec, selector, true);
        let locator = spec.locator;
        if (!locator) {
          const found = await attached.target(spec);
          if (!found?.locators?.length) throw new screenshots.ScreenshotError('screenshot_target_not_found', '当前上下文中找不到截图目标');
          locator = found.locators[0];
        }
        const node = await attached.element(locator, null, { unique: true });
        try {
          const preMeta = await node.evaluate((el) => {
            const doc = el.ownerDocument;
            const win = doc?.defaultView;
            return {
              tag: (el.tagName || '').toLowerCase(), viewport_h: win?.innerHeight || 1080,
              doc: { url: doc?.URL || '', is_main_frame: win === win?.top, scope: el.getRootNode()?.nodeType === 11 ? 'shadow' : 'document' },
            };
          });
          const preBox = await node.boundingBox();
          if (!preBox) throw new screenshots.ScreenshotError('screenshot_target_changed', '截图目标已变化，请重新定位');
          if (preMeta.tag === 'body' || preMeta.tag === 'html') {
            throw new screenshots.ScreenshotError(
              'screenshot_whole_page_selector',
              '元素截图目标不能是 body 或 html；请传入具体图表或区域选择器（可参考 probe 返回的 diagram_selectors），截取当前视口请省略选择器，整页长图请传 --full',
              { tag: preMeta.tag, element_box: preBox, doc: preMeta.doc },
            );
          }
          const maxWrapperHeight = Math.max((preMeta.viewport_h || 1080) * 3, 3240);
          if (!MEDIA_OR_STRUCTURED_TAGS.has(preMeta.tag) && preBox.height > maxWrapperHeight) {
            throw new screenshots.ScreenshotError(
              'screenshot_container_oversized',
              `元素截图目标 <${preMeta.tag}> 高度过大（${Math.round(preBox.width)}x${Math.round(preBox.height)}），疑似误截整篇文章容器；请改用具体图表或局部区块选择器（可参考 probe 返回的 diagram_selectors）`,
              { tag: preMeta.tag, element_box: preBox, max_height: maxWrapperHeight, doc: preMeta.doc },
            );
          }
          let reply;
          let pixelRatio = 1;
          if (nativeCapture === null) {
            await node.screenshot({ path: filePath, scale: 'css', ...settings });
            reply = { path: filePath };
          } else {
            reply = nativeCapture();
            if (!reply || typeof reply !== 'object' || reply.changed === false) return reply;
            pixelRatio = await node.evaluate((el) => el.ownerDocument.defaultView.devicePixelRatio);
          }
          const meta = await node.evaluate((el) => {
            const doc = el.ownerDocument;
            const win = doc.defaultView;
            const rect = el.getBoundingClientRect();
            let [left, top, right, bottom] = [rect.left, rect.top, rect.right, rect.bottom];
            let clipped = false;
            let ancestor = null;
            let cur = el.parentElement || el.getRootNode?.()?.host || null;
            while (cur && cur.nodeType === 1 && cur !== doc.documentElement && cur !== doc.body) {
              const style = win.getComputedStyle(cur);
              const cx = ['hidden', 'scroll', 'auto', 'clip'].includes(style.overflowX || style.overflow || 'visible');
              const cy = ['hidden', 'scroll', 'auto', 'clip'].includes(style.overflowY || style.overflow || 'visible');
              if (cx || cy) {
                const cr = cur.getBoundingClientRect();
                const [nl, nr] = cx ? [Math.max(left, cr.left), Math.min(right, cr.left + (cur.clientWidth || cr.width))] : [left, right];
                const [nt, nb] = cy ? [Math.max(top, cr.top), Math.min(bottom, cr.top + (cur.clientHeight || cr.height))] : [top, bottom];
                if ((nr - nl) < (right - left) - 1 || (nb - nt) < (bottom - top) - 1) {
                  clipped = true;
                  if (!ancestor) ancestor = cur.id ? '#' + cur.id : cur.tagName.toLowerCase();
                }
                [left, right, top, bottom] = [nl, nr, nt, nb];
              }
              cur = cur.parentElement || cur.getRootNode?.()?.host || null;
            }
            return {
              doc: { url: doc.URL, is_main_frame: win === win.top, scope: el.getRootNode()?.nodeType === 11 ? 'shadow' : 'document' },
              scroll_clip: {
                clipped, ancestor,
                clipped_box: { width: Math.max(0, Math.round((right - left) * 100) / 100), height: Math.max(0, Math.round((bottom - top) * 100) / 100) },
              },
            };
          });
          const box = await node.boundingBox();
          if (!box) throw new screenshots.ScreenshotError('screenshot_target_changed', '截图目标已变化，请重新定位');
          return { ...reply, element_box: box, pixel_ratio: pixelRatio, scroll_clip: meta.scroll_clip, doc: { ...meta.doc, tab: identity(rec).tab } };
        } finally { await node.dispose(); }
      });
    } catch (error) {
      if (error instanceof screenshots.ScreenshotError) throw error;
      if (error instanceof ElementLookupError) throw new screenshots.ScreenshotError(`screenshot_${error.reason}`, error.message);
      if (error instanceof ui.StepError && rec.context?.length) {
        throw new screenshots.ScreenshotError(
          'context_stale',
          `${error.message}；当前定位上下文可能已失效，请运行 browser context top 或 browser context parent 后重新 browser snapshot`,
          { recovery: 'browser context top', alternative: 'browser context parent' },
        );
      }
      throw new screenshots.ScreenshotError('screenshot_element_error', '无法在当前文档截取元素，请重新核对定位', {
        reason: String(error?.message ?? error).split(/\r?\n/)[0],
      });
    }
  };
  const proof = await screenshots.capture(sessionName(), args, {
    element: captureElement, scoped: Boolean(rec.context?.length),
    pageDoc: { url: activeTabUrl(rec) || '', is_main_frame: true, scope: 'document', tab: identity(rec).tab },
  });
  if (proof && typeof proof === 'object' && proof.sha256) {
    const prevSha = rec.last_screenshot?.sha256 || null;
    const duplicateOfPrevious = Boolean(prevSha && prevSha === proof.sha256);
    const frameUrl = rec.context?.length ? (proof.doc?.url || '') : '';
    rec.last_screenshot = {
      sha256: proof.sha256,
      url: activeTabUrl(rec) || proof.doc?.url || '',
      frame_url: frameUrl,
    };
    saveRec(rec);
    return {
      ...proof,
      duplicate_of_previous: duplicateOfPrevious,
      ...(duplicateOfPrevious ? { warning: 'duplicate_screenshot', warning_hint: '本次截图与上一次截图 SHA-256 完全一致，请确认页面/iframe 是否已刷新或切换成功' } : {}),
    };
  }
  return proof;
}

function linkInventory(rec, args, entry) {
  const offset = args.length ? (/^\d+$/.test(args[0]) ? Number.parseInt(args[0], 10) : -1) : 0;
  if (args.length > 1 || offset < 0 || offset > 0x7fffffff) throw new RecordError('用法：browser links --inventory [非负偏移量]');
  return AttachedPage.open(sessionName(), rec, (attached) => attached.evaluate((root, [entryUrl, startOffset]) => {
    const doc = root.ownerDocument || root;
    const win = doc.defaultView;
    const esc = (s) => (win?.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
    const page = new URL(doc.URL);
    const baseUrlObj = entryUrl ? new URL(entryUrl) : page;
    const isSameOriginOrHttps = (cand, base) => cand.origin === base.origin
      || (base.protocol === 'http:' && !base.port && cand.protocol === 'https:' && !cand.port && cand.hostname === base.hostname);
    const eligible = [];
    const excluded = { not_actionable: 0, non_navigation: 0, same_document: 0, outside_origin: 0 };
    for (const link of root.querySelectorAll('a[href]')) {
      const style = win.getComputedStyle(link);
      if (!link.getClientRects().length || style.visibility !== 'visible'
        || style.pointerEvents === 'none' || link.closest('[inert],[aria-disabled="true"]')
        || link.checkVisibility?.({ opacityProperty: true }) === false) {
        excluded.not_actionable += 1;
        continue;
      }
      if (!link.getAttribute('href').trim() || link.hasAttribute('download') || !['http:', 'https:'].includes(link.protocol)) {
        excluded.non_navigation += 1;
        continue;
      }
      if (!isSameOriginOrHttps(link, baseUrlObj)) excluded.outside_origin += 1;
      else if (link.origin === page.origin && link.pathname === page.pathname && link.search === page.search) excluded.same_document += 1;
      else eligible.push({ link, url: link.href });
    }
    const targetFn = (link) => {
      const selector = 'a[href="' + esc(link.getAttribute('href')) + '"]';
      if (root.querySelectorAll(selector).length === 1) return 'css=' + selector;
      const path = [];
      for (let el = link; el?.parentNode?.children; el = el.parentElement) {
        const index = Array.prototype.indexOf.call(el.parentNode.children, el) + 1;
        path.unshift((el === link ? selector : esc(el.localName)) + ':nth-child(' + index + ')');
      }
      return 'css=' + path.join(' > ');
    };
    const links = eligible.slice(startOffset, startOffset + 40).map(({ link, url }) => ({
      // biome-ignore lint/performance/useDomNodeTextContent: rendered visible link label required
      text: (link.innerText.trim() || link.getAttribute('aria-label') || link.title || '').trim().slice(0, 160),
      url, target: targetFn(link),
    }));
    const visibleLinks = eligible.length + excluded.non_navigation + excluded.same_document + excluded.outside_origin;
    return {
      document_url: doc.URL, visible_links: visibleLinks, total: eligible.length, excluded,
      offset: startOffset, links, unique_targets: new Set(eligible.map((item) => item.url)).size,
      next_offset: startOffset + links.length < eligible.length ? startOffset + links.length : null,
    };
  }, [entry, offset]));
}

async function recordingLinks(rec, terms, { baseUrl = '' } = {}) {
  if (terms[0] === '--inventory') return linkInventory(rec, terms.slice(1), rec.approved_entry || baseUrl);
  if (!terms.length) throw new RecordError('links 需要关键词，例如 browser links 订单；清点入口用 browser links --inventory');
  const evaluated = await AttachedPage.open(sessionName(), rec, (attached) => attached.evaluate((root, words) => {
    const doc = root.ownerDocument || root;
    const win = doc.defaultView;
    const esc = (s) => (win?.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
    const links = Array.from(root.querySelectorAll('a[href]')).flatMap((a) => {
      // biome-ignore lint/performance/useDomNodeTextContent: rendered visible link label required
      const label = (a.innerText || a.getAttribute('aria-label') || a.title || '').trim();
      if (!label || !a.getClientRects().length) return [];
      const hay = (label + ' ' + a.pathname + ' ' + (a.search || '')).toLowerCase();
      const hits = words.filter((word) => hay.includes(word.toLowerCase())).length;
      if (!hits) return [];
      const sec = a.closest('section,nav,aside,div')?.querySelector('h1,h2,h3,h4,.title')?.textContent?.trim().slice(0, 60) || '';
      return [{ text: label.slice(0, 160), url: a.href, section: sec, hits, target: 'css=a[href=' + JSON.stringify(a.getAttribute('href')) + ']' }];
    });
    const searchCandidates = root.querySelectorAll(
      'input[type="search"], [role="searchbox"], input[name="s"], input[name*="search" i], '
      + 'input[name*="keyword" i], input[name*="query" i], input[id*="search" i], '
      + 'input[placeholder*="搜索"], input[placeholder*="查找"], input[placeholder*="search" i]',
    );
    let searchInput = '';
    for (const el of searchCandidates) {
      if (!el.getClientRects().length || el.disabled || el.readOnly) continue;
      if (el.id && root.querySelectorAll('#' + esc(el.id)).length === 1) searchInput = 'css=#' + esc(el.id);
      else if (el.getAttribute('name')) searchInput = 'css=' + el.localName + '[name=' + JSON.stringify(el.getAttribute('name')) + ']';
      else if (el.getAttribute('placeholder')) searchInput = 'css=' + el.localName + '[placeholder=' + JSON.stringify(el.getAttribute('placeholder')) + ']';
      else if (el.getAttribute('type') === 'search') searchInput = 'css=input[type="search"]';
      else searchInput = 'css=[role="searchbox"]';
      break;
    }
    return { links, searchInput, docUrl: doc.URL || '' };
  }, terms));
  const rawLinks = Array.isArray(evaluated) ? evaluated : (evaluated?.links ?? []);
  const searchInput = Array.isArray(evaluated) ? '' : String(evaluated?.searchInput || '');
  const curUrl = (!Array.isArray(evaluated) && evaluated?.docUrl) || activeTabUrl(rec) || new PageProbe().url();
  const entry = rec.approved_entry;
  const visited = new Set((rec.visited_urls ?? []).map((u) => normUrl(u)));
  const filtered = rawLinks
    .filter((link) => /^https?:\/\//i.test(link.url) && (!entry || sameOriginOrHttpsUpgrade(link.url, entry)))
    .map((link) => ({ ...link, visited: visited.has(normUrl(link.url)) }));
  filtered.sort((a, b) => Number(a.visited) - Number(b.visited) || (b.hits ?? 1) - (a.hits ?? 1) || a.text.length - b.text.length);
  const capped = filtered.slice(0, 40).map(({ hits: _hits, ...rest }) => rest);
  const unvisitedCount = capped.filter((item) => !item.visited).length;
  const visitedCount = capped.length - unvisitedCount;
  if (unvisitedCount >= 2 || (capped.length >= 2 && unvisitedCount >= 1)) recordCandidateHub(rec, curUrl, capped);
  const backtrack = unvisitedCount === 0 ? nearestBacktrackHub(rec, curUrl) : null;
  let hint = '';
  if (unvisitedCount === 0) {
    if (!capped.length) {
      if (searchInput) {
        hint = `当前页未找到匹配链接；检测到站内搜索框（${searchInput}），请优先执行 qa act --fill '${searchInput}' --value '<核心词>' 再 qa act --press Enter 搜索`;
        if (backtrack) hint += `，或执行 qa act --open ${backtrack.url} 返回上一候选页`;
      } else if (backtrack) {
        hint = `当前页未找到匹配链接；可执行 qa act --open ${backtrack.url} 返回上一候选页尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}），或精简核心词重试`;
      } else {
        const backEntry = entry && normUrl(curUrl) !== normUrl(entry) ? `，或执行 browser open ${entry} 返回授权入口` : '';
        hint = `当前页未找到匹配链接；请用精简核心词重试或运行 browser snapshot 查找站内搜索框${backEntry}`;
      }
    } else if (backtrack) {
      hint = `当前页匹配链接均已访问，可执行 qa act --open ${backtrack.url} 返回上一候选页继续尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}）`;
    } else if (searchInput) {
      hint = `当前页匹配链接均已访问；可使用站内搜索框（${searchInput}）搜索核心词${entry ? `，或执行 browser open ${entry} 返回授权入口尝试其他栏目` : ''}`;
    } else if (entry) {
      hint = `当前页匹配链接均已访问，建议执行 browser open ${entry} 返回授权入口尝试其他栏目`;
    }
  }
  return {
    links: capped, unvisited_count: unvisitedCount, visited_count: visitedCount,
    ...(searchInput ? { search_input: searchInput } : {}),
    ...(backtrack ? { backtrack_url: backtrack.url, remaining_candidates: backtrack.remaining.map((c) => c.text) } : {}),
    ...(hint ? { hint } : {}),
  };
}

async function probePage(rec, terms) {
  if (!terms.length) throw new RecordError('probe 需要至少一个目标短语，例如 browser probe 标题 流程图');
  const preUrl = normUrl(activeTabUrl(rec) || new PageProbe().url());
  const preScopeKey = rec.context?.length ? `${preUrl}#${JSON.stringify(rec.context)}` : preUrl;
  const priorUnmet = Array.isArray(rec.unmet_probes?.[preScopeKey]) ? rec.unmet_probes[preScopeKey] : [];
  let info;
  try {
    info = await AttachedPage.open(sessionName(), rec, (attached) => attached.evaluate((root, [phrases, priorList]) => {
      const doc = root.ownerDocument || root;
      const win = doc.defaultView;
      const esc = (s) => (win?.CSS?.escape ? win.CSS.escape(s) : String(s).replace(/([^\w-])/g, '\\$1'));
      const body = root.nodeType === 9
        ? (// biome-ignore lint/performance/useDomNodeTextContent: rendered visible text excludes script/style/hidden nodes
          root.body?.innerText || '')
        : Array.from(root.children, (el) => (
          // biome-ignore lint/performance/useDomNodeTextContent: rendered visible text excludes script/style/hidden nodes
          el.innerText || el.textContent || ''
        )).join('\n');
      const lower = body.toLowerCase();
      const hits = phrases.filter((t) => lower.includes(t.toLowerCase()));
      const directMisses = phrases.filter((t) => !lower.includes(t.toLowerCase()));
      const stillUnmetPrior = (priorList || []).filter((t) => !lower.includes(String(t).toLowerCase()));
      const diagrams = [];
      const seenSel = new Set();
      const buildSelector = (el) => {
        const parts = [];
        for (let item = el; item && item !== root; item = item.parentElement) {
          const id = item.id && '#' + esc(item.id);
          if (id && root.querySelectorAll(id).length === 1) { parts.unshift(id); break; }
          const siblings = Array.from(item.parentNode.children).filter((c) => c.tagName === item.tagName);
          parts.unshift(esc(item.localName) + ':nth-of-type(' + (siblings.indexOf(item) + 1) + ')');
        }
        return parts.join(' > ');
      };
      const pushDiagram = (node, headingText) => {
        const rect = node.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 40) return;
        const sel = buildSelector(node);
        if (seenSel.has(sel)) return;
        seenSel.add(sel);
        const preview = (node.getAttribute('alt') || node.getAttribute('title') || node.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120);
        diagrams.push({
          selector: sel, tag: node.tagName.toLowerCase(), heading: headingText.slice(0, 80),
          width: Math.round(rect.width), height: Math.round(rect.height), text_preview: preview,
        });
      };
      const diagramHintRe = /流程|架构|示意|原理|结构|图|diagram|flow|architecture/i;
      for (const h of root.querySelectorAll('h1,h2,h3,h4,p,strong')) {
        const headingText = (h.textContent || '').trim();
        const lowerH = headingText.toLowerCase();
        if (!headingText || (!phrases.some((t) => lowerH.includes(t.toLowerCase())) && !diagramHintRe.test(headingText))) continue;
        let sib = h.nextElementSibling;
        for (let i = 0; i < 5 && sib && diagrams.length < 5; i += 1, sib = sib.nextElementSibling) {
          const candidates = ['svg', 'pre', 'img', 'canvas'].includes(sib.tagName.toLowerCase()) ? [sib] : Array.from(sib.querySelectorAll('svg,img,pre,canvas'));
          for (const node of candidates) { pushDiagram(node, headingText); if (diagrams.length >= 5) break; }
        }
        if (diagrams.length >= 5) break;
      }
      const heading = root.querySelector('main h1, article h1, #content h1') || root.querySelector('h1');
      const h1 = (heading?.textContent || '').trim().slice(0, 160);
      if (hits.length > 0 && diagrams.length === 0) {
        for (const node of (root.querySelector('article, main, #content') || root).querySelectorAll('svg,img,pre,canvas')) {
          pushDiagram(node, h1);
          if (diagrams.length >= 5) break;
        }
      }
      return {
        title: (doc.title || '').trim(), h1,
        doc: { url: doc.URL, is_main_frame: win === win?.top, scope: root.nodeType === 11 ? 'shadow' : 'document' },
        hits, direct_misses: directMisses, prior_misses: stillUnmetPrior, diagrams, diagram_selectors: diagrams.map((d) => d.selector),
      };
    }, [terms, priorUnmet]));
  } catch (error) {
    if (error instanceof ui.StepError) {
      throw new RecordError(
        `${error.message}；当前定位上下文可能已失效，请运行 browser context top 或 browser context parent 后重新 browser snapshot`,
        { code: 'context_stale', details: { recovery: 'browser context top', alternative: 'browser context parent' } },
      );
    }
    throw error;
  }
  if (info.doc && typeof info.doc === 'object') info.doc.tab = identity(rec).tab;
  const entry = rec.approved_entry;
  const curUrl = normUrl(info.doc?.url || activeTabUrl(rec) || new PageProbe().url());
  const scopeKey = rec.context?.length ? `${curUrl}#${JSON.stringify(rec.context)}` : curUrl;
  const effectiveMisses = [...(info.direct_misses ?? [])];
  const priorMisses = curUrl === preUrl ? (info.prior_misses ?? []) : [];
  for (const missed of priorMisses) {
    if (!effectiveMisses.some((item) => item.toLowerCase() === String(missed).toLowerCase())) effectiveMisses.push(missed);
  }
  Reflect.deleteProperty(info, 'direct_misses');
  if (!priorMisses.length) Reflect.deleteProperty(info, 'prior_misses');
  info.misses = effectiveMisses;
  info.matched = effectiveMisses.length === 0;
  if (!rec.unmet_probes || typeof rec.unmet_probes !== 'object') rec.unmet_probes = {};
  if (effectiveMisses.length > 0) rec.unmet_probes[scopeKey] = effectiveMisses;
  else Reflect.deleteProperty(rec.unmet_probes, scopeKey);
  rec.last_probe = { url: curUrl, matched: Boolean(info.matched), misses: [...effectiveMisses] };
  saveRec(rec);
  const backtrack = !info.matched ? nearestBacktrackHub(rec, curUrl) : null;
  if (backtrack) {
    info.backtrack_url = backtrack.url;
    info.remaining_candidates = backtrack.remaining.map((c) => c.text);
  }
  if (info.matched) {
    info.hint = '已命中全部目标短语，可执行 check contains body <短语> 与 browser screenshot <图表选择器> 完成正式校验';
  } else {
    const recovery = backtrack
      ? `请执行 qa act --open ${backtrack.url} 返回上一候选页继续尝试未访问入口（${backtrack.remaining.map((c) => c.text).join('、')}）`
      : `请换候选链接${entry ? `或 browser open ${entry} 返回入口` : ''}`;
    info.hint = priorMisses.length > 0 && (effectiveMisses.length === priorMisses.length)
      ? `本页仍未命中此前核对的原目标短语 ${JSON.stringify(priorMisses)}，已拦截在本页直接 check；禁止改写原验收词在近似页通过，${recovery}`
      : `本页未命中 ${JSON.stringify(info.misses)}，已拦截在本页直接 check；禁止改写原验收预期，${recovery}`;
  }
  return info;
}

async function runRecordedCommand(rec, args, config, { batch = false, includeSnap = false, snapOpts = null, started = 0 } = {}) {
  const [command, ...rest] = args;
  if (DENIED.has(command) || args.some((a) => DENIED_FLAGS.has(a.split('=', 1)[0]))) {
    throw new RecordError(`录制中不能使用 ${command}：安装、升级、远程浏览器、网络与登录态由 autoskill 统一管理`);
  }
  if (rec.approved_entry && command !== 'open') checkPageScope(rec, activeTabUrl(rec) || new PageProbe().url());
  if (!batch && command === 'links') return after(rec, await recordingLinks(rec, rest, { baseUrl: config.base_url ?? '' }));
  if (!batch && command === 'probe') return after(rec, await probePage(rec, rest));
  if (!batch && command === 'discover') return after(rec, await AttachedPage.open(sessionName(), rec, (attached) => discoverPageControls(attached)));
  if (command === 'diag') {
    let recent = 20;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = String(rest[i]);
      if (tok === '--recent') {
        if (i + 1 >= rest.length || !/^[1-9]\d*$/.test(String(rest[i + 1]))) {
          throw new RecordError('browser diag --recent 需要正整数，例如 browser diag --recent 20');
        }
        recent = Number.parseInt(String(rest[++i]), 10);
      } else if (tok.startsWith('--recent=')) {
        const val = tok.slice('--recent='.length);
        if (!/^[1-9]\d*$/.test(val)) throw new RecordError('browser diag --recent 需要正整数');
        recent = Number.parseInt(val, 10);
      } else if (/^[1-9]\d*$/.test(tok)) {
        recent = Number.parseInt(tok, 10);
      } else {
        throw new RecordError(`未知 diag 参数 ${tok}；用法：autoskill browser diag [--recent <N>]`);
      }
    }
    const diag = agent.call(sessionName(), ['diag', String(recent)]);
    return batch ? { diag } : after(rec, { diag });
  }
  if (command === 'tab') return await tabCommand(rec, rest);
  if (command === 'frame' || command === 'shadow' || command === 'context') return await contextCommand(rec, command, rest);
  if (command === 'snapshot') {
    const tree = await snapshot(rec, rest);
    const snapMeta = _lastSnapshotMeta.get(rec) ?? {};
    if (batch) return { snapshot: tree, ...snapMeta };
    saveRec(rec);
    return after(rec, { snapshot: tree, ...snapMeta, doc: await currentDoc(rec) });
  }
  if (!batch && command === 'describe') {
    if (!rest.length) throw new RecordError('describe 需要目标，例如 @e5');
    const found = await resolveTarget(rec, rest[0], true);
    return {
      element: found.tag, role: found.role, name: found.name,
      locators: found.locators.map((loc) => ir.describe_locator(loc)), locator_definitions: found.locators,
      context: rec.context ?? [], doc: await currentDoc(rec),
      use_as_target: found.locators.filter((loc) => !loc.xpath_anchor && !loc.nth).map((loc) => asTarget(loc.anchor ?? loc)),
    };
  }
  if (!batch && command === 'get' && rec.context?.length && rest.length === 1 && (rest[0] === 'url' || rest[0] === 'title')) {
    const doc = await currentDoc(rec);
    return after(rec, { result: { [rest[0]]: doc[rest[0]], doc } });
  }
  if (turnCommand(args)) {
    const { step, turn, data } = await recordTurn(args, rec, fn => AttachedPage.open(sessionName(), rec, fn));
    rec.steps.push(step);
    rec.turn = turn;
    saveRec(rec);
    if (data.passed === false) throw new RecordError('本轮回复不符合预期', { code: 'assertion_failed' });
    return batch ? { result: data } : after(rec, { result: data });
  }
  if (['get', 'is', 'wait', 'screenshot', 'scroll', 'scrollintoview'].includes(command)) {
    const isTargeted = (['get', 'is'].includes(command) && rest.length && !['url', 'title', 'cdp-url'].includes(rest[0]))
      || command === 'scrollintoview' || (command === 'wait' && rest.length && !/^\d+$/.test(rest[0]));
    if (isTargeted && (rec.context?.length || rest.some((t) => richTarget(t)))) {
      let res = await scopedRead(rec, command, rest);
      if (!batch && command === 'get' && res && typeof res === 'object') res = { ...res, doc: await currentDoc(rec) };
      return batch ? { result: res } : after(rec, { result: res });
    }
    let result = command === 'screenshot' ? await captureScreenshot(rec, rest) : agent.call(sessionName(), args);
    if (command === 'wait' && rest.length && /^\d+$/.test(rest[0])) result = { waited_ms: Number.parseInt(rest[0], 10) };
    else if (!batch && command === 'get' && result && typeof result === 'object') result = { ...result, doc: await currentDoc(rec) };
    return batch ? { result } : after(rec, { result });
  }

  const [step, earlyChange, recognized] = await browserAction(rec, command, rest, args, config);
  if (step === null) {
    const result = agent.call(sessionName(), args);
    const curUrl = activeTabUrl(rec) || new PageProbe().url();
    if (rec.approved_entry && curUrl) checkPageScope(rec, curUrl);
    if (curUrl) recordVisitedUrl(rec, curUrl);
    if (batch) return { ok: true, passthrough: true, command, result };
    saveRec(rec);
    return after(rec, { ok: true, passthrough: true, command, result }, { url: curUrl || null });
  }
  let change = await observeTabs(rec, ['click', 'dblclick', 'press'].includes(command) ? 0.35 : 0);
  if (earlyChange) {
    change = {
      opened: [...earlyChange.opened, ...(change?.opened ?? [])],
      closed: [...earlyChange.closed, ...(change?.closed ?? [])],
      active: (change ?? earlyChange).active,
    };
  }
  if (change) {
    step.tabs = change;
    if (change.opened?.length) await waitReady(Number(config.page_load_seconds ?? 90));
  }
  if (batch) {
    const curUrl = activeTabUrl(rec) || new PageProbe().url();
    if (rec.approved_entry) checkPageScope(rec, curUrl);
    recordVisitedUrl(rec, curUrl);
    const result = recordStep(rec, step);
    if (command === 'captcha') result.recognized = recognized;
    else if ((command === 'click' || command === 'dblclick') && recognized) result.state_diff = recognized;
    return result;
  }
  const result = recordStep(rec, step);
  if (command === 'captcha') result.recognized = recognized;
  else if ((command === 'click' || command === 'dblclick') && recognized) result.state_diff = recognized;
  if (includeSnap) result.snapshot = await snapshot(rec, snapOpts ?? true);
  saveRec(rec);
  runtimeLog.info('recorder', 'record.step', { project_id: rec.project_id, ms: runtimeLog.elapsedMs(started), meta: { op: command, step: result.recorded } });
  return after(rec, result, { url: activeTabUrl(rec) || null });
}

export async function browser(argv, { includeSnapshot = true, snapshotOptions = null } = {}) {
  const started = performance.now();
  const rec = current();
  const args = Array.isArray(argv) ? [...argv] : [];
  let includeSnap = includeSnapshot;
  let snapOpts = snapshotOptions;
  while (args.length && args[0].startsWith('-')) {
    if (args[0] === '--no-snapshot') { includeSnap = false; args.shift(); }
    else if (args[0] === '--delta') { snapOpts = { interactive: true, delta: true }; args.shift(); }
    else break;
  }
  if (!args.length) throw new RecordError('缺少浏览器命令，例如：autoskill browser click @e3');
  const config = projects.config(rec.project_id);
  await syncTabs(rec);
  return await runRecordedCommand(rec, args, config, { batch: false, includeSnap, snapOpts, started });
}

export async function assertionLocators(rec, kind, tgt, { browserSession = null, useAsync = false, located = null } = {}) {
  const callOpts = { browserSession, useAsync };
  const parsed = await parseSpec(rec, tgt, true, { fetchBox: false, ...callOpts });
  const specified = parsed.locator;
  const explicit = !tgt.startsWith('@') ? specified : null;
  if (kind === 'count' || kind === 'min_count' || kind === 'table_sum_equals' || (kind === 'hidden' && specified)) {
    if (specified && located && parsed.framePath?.length) located.context = parsed.framePath;
    if (specified) return [specified];
    if (tgt.startsWith('@') && parsed.ref?.role) {
      return [{ by: 'role', role: parsed.ref.role, ...(parsed.ref.name ? { name: parsed.ref.name } : {}) }];
    }
    return [{ by: 'css', value: tgt }];
  }
  let found;
  try {
    const target = await resolveTarget(rec, tgt, true, callOpts);
    found = target.locators;
    if (located && target.context?.length) located.context = target.context;
    if (rec?.deep) return found;
  } catch (error) {
    if (kind === 'hidden' && tgt.startsWith('@') && parsed.ref?.role) {
      return [{ by: 'role', role: parsed.ref.role, ...(parsed.ref.name ? { name: parsed.ref.name } : {}) }];
    }
    if (!(error instanceof RecordError) || !explicit) throw error;
    found = [explicit];
  }
  if (!(explicit && explicit.by === 'text')) {
    const nonText = found.filter((loc) => loc.by !== 'text');
    if (nonText.length) found = nonText;
  }
  if (explicit && ['css', 'xpath'].includes(explicit.by) && found.every((loc) => JSON.stringify(loc) !== JSON.stringify(explicit))) {
    found = [explicit, ...found];
  }
  return found;
}

function checkLive(rec, step, timeout, { browserSession = null, useAsync = false } = {}) {
  const sess = browserSession || sessionName();
  if (rec.context?.length) {
    return AttachedPage.open(sess, rec, (attached) => ui.check(new PageProbe(rec, attached, { browserSession: sess, useAsync }), step, timeout), { useAsync });
  }
  return ui.check(new PageProbe(rec, null, { browserSession: sess, useAsync }), step, timeout);
}

export async function evaluateAssertion(rec, kind, tgt, expected, attribute = null, {
  browserSession = null, useAsync = false, timeoutSeconds = null, stableForSeconds = 0,
  mode = 'eventually', transitionFrom = null, defaultTimeout = 5,
  pagination = null, variablesTargets = null, variables = null, valueKind = null, tolerance = null,
} = {}) {
  if (rec?.builtins && typeof rec.builtins === 'object') {
    ir.set_variables(rec.builtins);
  }
  if (!Object.hasOwn(ir.ASSERTIONS, kind)) throw new RecordError(`断言类型只能是：${Object.keys(ir.ASSERTIONS).join(' ')}`);
  const [needsTarget, required] = ir.ASSERTIONS[kind];
  const optionalTargetKinds = new Set(['appears', 'disappears', 'persisted', 'transition', 'task_completed']);
  let [actualTarget, actualExpected] = [tgt, expected];
  if (!needsTarget && !optionalTargetKinds.has(kind) && (actualExpected === null || actualExpected === undefined)) {
    [actualExpected, actualTarget] = [actualTarget, null];
  }
  const step = { assertion: kind };
  if (needsTarget || (optionalTargetKinds.has(kind) && actualTarget)) {
    if (!actualTarget) throw new RecordError(`${kind} 断言需要目标，例如 @e5、testid=toast 或 CSS 选择器`);
    const hasNonAscii = [...actualTarget].some((ch) => ch.codePointAt(0) > 127);
    if (!actualTarget.startsWith('@') && !actualTarget.includes('=')
      && (hasNonAscii || (actualTarget.includes(' ') && !/[#.>[\]:]/.test(actualTarget)))) {
      throw new RecordError(`目标 '${actualTarget}' 不是有效元素选择器；核对页面正文请用 autoskill check contains body ${actualTarget}`);
    }
    const located = {};
    step.locators = await assertionLocators(rec, kind, actualTarget, { browserSession, useAsync, located });
    if (located.context?.length) step.context = located.context;
    else if (rec.context?.length) step.context = structuredClone(rec.context);
  }
  if (required.includes('expected')) {
    if (actualExpected === null || actualExpected === undefined) {
      throw new RecordError(`${kind} 断言需要期望值（browser batch 中使用 expected 字段；若仅判断元素出现请改用 visible）`);
    }
    const expectedStr = String(actualExpected);
    step.expected = ['count', 'min_count'].includes(kind) && /^\d+$/.test(expectedStr) ? Number.parseInt(expectedStr, 10) : actualExpected;
  } else if (kind === 'table_sum_equals') {
    if (actualExpected === null || actualExpected === undefined || (typeof actualExpected === 'string' && !actualExpected.trim())) {
      throw new RecordError('table_sum_equals 断言需要汇总元素选择器（例如 #total 或 testid=summary）');
    }
    step.summary_target = actualExpected;
    const resolvedKind = valueKind || (['currency', 'percentage', 'integer'].includes(String(attribute || '')) ? String(attribute) : null);
    if (resolvedKind) step.value_kind = resolvedKind;
    if (pagination && typeof pagination === 'object') step.pagination = pagination;
    if (tolerance !== null && tolerance !== undefined) step.tolerance = tolerance;
  } else if (kind === 'formula_equals') {
    if (actualExpected === null || actualExpected === undefined || (typeof actualExpected === 'string' && !actualExpected.trim())) {
      throw new RecordError('formula_equals 断言需要计算公式（例如 paid_amount / order_count）');
    }
    step.expression = String(actualExpected);
    const resolvedKind = valueKind || (['currency', 'percentage', 'integer'].includes(String(attribute || '')) ? String(attribute) : null);
    if (resolvedKind) step.value_kind = resolvedKind;
    if (variablesTargets && typeof variablesTargets === 'object') step.variables_targets = variablesTargets;
    if (variables && typeof variables === 'object') step.variables = variables;
    if (tolerance !== null && tolerance !== undefined) step.tolerance = tolerance;
  } else if (kind === 'delta') {
    if (actualExpected === null || actualExpected === undefined || !/^[+-]?\d+$/.test(String(actualExpected).trim())) {
      throw new RecordError('delta 断言需要整数变化量，例如 -1 或 +1');
    }
    step.expected = Number.parseInt(String(actualExpected).trim(), 10);
  } else if (['changed', 'persisted', 'appears', 'disappears', 'reply_completed', 'task_completed'].includes(kind)
    && actualExpected !== null && actualExpected !== undefined) {
    step.expected = actualExpected;
  } else if (kind === 'checked' && actualExpected !== null && actualExpected !== undefined) {
    step.expected = typeof actualExpected === 'boolean' ? actualExpected : !['false', '0', 'no'].includes(String(actualExpected).toLowerCase());
  }
  if (kind === 'attribute') {
    if (!attribute) throw new RecordError('attribute 断言需要 --attribute 属性名');
    step.attribute = attribute;
  }
  if (timeoutSeconds !== null && timeoutSeconds !== undefined) step.timeout_seconds = timeoutSeconds;
  if (stableForSeconds) step.stable_for_seconds = stableForSeconds;
  if (mode !== 'eventually') step.mode = mode;
  if (transitionFrom !== null && transitionFrom !== undefined) step.transition_from = transitionFrom;
  step.oracle = { source: 'explicit', declared_at: database.now() };
  ir.validate({ start_url: '/', actions: [], assertions: [step] });
  const outcome = await checkLive(rec, step, defaultTimeout, { browserSession, useAsync });
  step.recording_result = { ...outcome, observed_at: database.now() };
  return { step, outcome };
}

async function checkWithRec(rec, kind, tgt, expected, attribute = null, opts = {}) {
  const defaultTimeout = Number(projects.config(rec.project_id).timeout_seconds ?? 20);
  const { step, outcome } = await evaluateAssertion(rec, kind, tgt, expected, attribute, { ...opts, defaultTimeout });
  const recorded = recordStep(rec, step);
  return { ...recorded, ...outcome, status: outcome.passed ? 'Pass' : 'Fail', note: '已保存期望和现场结果；回放仍使用声明的期望' };
}

export function assertCheckAllowed(rec, curUrl) {
  if (rec.approved_entry) checkPageScope(rec, curUrl);
  const lastProbe = rec.last_probe;
  if (lastProbe && typeof lastProbe === 'object' && !lastProbe.matched && lastProbe.url === normUrl(curUrl)) {
    const back = rec.approved_entry ? ` 或 browser open ${rec.approved_entry} 返回授权入口` : '';
    throw new RecordError(`当前页经 probe 核对未命中 ${JSON.stringify(lastProbe.misses)}，请换候选链接${back}，不要在未命中页面写入正式断言`);
  }
}

export async function check(kind, tgt, expected, attribute = null, opts = {}) {
  const started = performance.now();
  const rec = current();
  await syncTabs(rec);
  assertCheckAllowed(rec, activeTabUrl(rec) || new PageProbe().url());
  const outcome = await checkWithRec(rec, kind, tgt, expected, attribute, opts);
  runtimeLog.emit(outcome.passed ? 'info' : 'warn', 'recorder', 'record.check', {
    project_id: rec.project_id, ms: runtimeLog.elapsedMs(started), status: outcome.status,
    meta: { kind, step: rec.steps?.length ?? 0 },
  });
  return outcome;
}

function batchBrowserArgv(item) {
  if (Object.hasOwn(item, 'browser')) {
    const argv = item.browser;
    if (!Array.isArray(argv) || !argv.length || !argv.every((p) => typeof p === 'string')) {
      throw new RecordError('batch 中 browser 字段必须是非空字符串数组');
    }
    return argv;
  }
  if (typeof item.action !== 'string' || !item.action.trim()) throw new RecordError('batch 每项必须包含 action、browser 或 check');
  const argv = [item.action.trim()];
  for (const key of ['target', 'value']) {
    if (Object.hasOwn(item, key) && item[key] !== null && item[key] !== undefined) argv.push(String(item[key]));
  }
  if (Array.isArray(item.args)) for (const part of item.args) argv.push(String(part));
  return argv;
}

export async function browserBatch(steps, { includeSnapshot = true, delta = false } = {}) {
  const started = performance.now();
  if (!Array.isArray(steps) || !steps.length) {
    throw new RecordError('browser batch 需要非空 JSON 步骤数组；最小合法样例：[{"action":"fill","target":"@e2","value":"..."},{"check":"visible","target":"testid=ok"}]');
  }
  const rec = current();
  const config = projects.config(rec.project_id);
  await syncTabs(rec);
  const completed = [];
  let [failedIndex, failureError, failureCode, failureDetails, exitCode] = [null, null, null, null, 0];
  let [lastSnapshotTree, lastWasSnapshot] = [null, false];

  for (let index = 0; index < steps.length; index += 1) {
    const item = steps[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      [failedIndex, failureError, exitCode] = [index, `第 ${index + 1} 项必须是 JSON 对象`, 2];
      break;
    }
    try {
      if (Object.hasOwn(item, 'check')) {
        lastWasSnapshot = false;
        assertCheckAllowed(rec, activeTabUrl(rec) || new PageProbe().url());
        const rawExpected = item.expected ?? item.summary_target ?? item.expression ?? null;
        const outcome = await checkWithRec(
          rec, String(item.check),
          item.target === null || item.target === undefined ? null : String(item.target),
          rawExpected,
          item.attribute === null || item.attribute === undefined ? null : String(item.attribute),
          {
            timeoutSeconds: item.timeout_seconds ?? item.timeout,
            stableForSeconds: Number(item.stable_for_seconds ?? item.stable_for ?? 0) || 0,
            mode: String(item.mode || 'eventually'),
            transitionFrom: item.transition_from ?? item.from_json ?? null,
            pagination: item.pagination ?? null,
            variablesTargets: item.variables_targets ?? null,
            variables: item.variables ?? null,
            valueKind: item.value_kind ?? null,
            tolerance: item.tolerance ?? null,
          },
        );
        const { note: _omitted, ...compactOutcome } = outcome;
        completed.push({ index, kind: 'check', ...compactOutcome });
        if (outcome.passed === false) { [failedIndex, exitCode] = [index, 1]; break; }
      } else {
        const argv = batchBrowserArgv(item);
        const outcome = await runRecordedCommand(rec, argv, config, { batch: true });
        lastWasSnapshot = argv[0] === 'snapshot' && Object.hasOwn(outcome, 'snapshot');
        if (lastWasSnapshot) lastSnapshotTree = outcome.snapshot;
        completed.push({ index, kind: 'browser', ...outcome });
      }
    } catch (error) {
      if (!(error instanceof RecordError || error instanceof agent.AgentError || error?.name === 'ValueError')) throw error;
      [failedIndex, failureError, failureCode, exitCode] = [index, error.message, error.code ?? null, 2];
      failureDetails = error.details && Object.keys(error.details).length ? error.details : null;
      break;
    }
  }

  let tree = null;
  if (exitCode === 0 && lastWasSnapshot) {
    tree = lastSnapshotTree;
    const lastEntry = completed.at(-1);
    if (lastEntry) completed[completed.length - 1] = { index: lastEntry.index, kind: 'browser', snapshot_returned: true };
  } else if (includeSnapshot && (exitCode === 0 || failureCode !== 'browser_session_lost')) {
    try { tree = await snapshot(rec, delta ? { interactive: true, delta: true } : true); }
    catch (error) { if (exitCode === 0) throw error; }
  }
  for (let i = 0; i < completed.length; i += 1) {
    const entry = completed[i];
    if (entry && typeof entry.snapshot === 'string') {
      const { snapshot: _omittedSnapshot, ...restEntry } = entry;
      completed[i] = { ...restEntry, snapshot_returned: true, omitted: true };
    }
  }
  saveRec(rec);
  const payload = {
    batch: true, total: steps.length, completed_count: completed.length, completed, passed: exitCode === 0,
    ...(includeSnapshot || tree !== null ? { snapshot: tree } : {}),
  };
  if (failedIndex !== null) payload.failed_index = failedIndex;
  if (failureError !== null) payload.error = failureError;
  if (failureCode !== null) payload.error_code = failureCode;
  if (failureDetails !== null) payload.error_details = failureDetails;
  runtimeLog.emit(exitCode === 0 ? 'info' : 'warn', 'recorder', 'record.batch', {
    project_id: rec.project_id, ms: runtimeLog.elapsedMs(started),
    status: exitCode === 0 ? 'ok' : 'fail', err: failureError,
    meta: { total: steps.length, done: completed.length },
  });
  return exitCode === 2
    ? [{ ...payload, url: activeTabUrl(rec) || 'about:blank', ...identity(rec) }, exitCode]
    : [after(rec, payload, { url: activeTabUrl(rec) || null }), exitCode];
}

function stepPassed(step) {
  if (!step.assertion) return null;
  if (step.recording_result && typeof step.recording_result === 'object' && Object.hasOwn(step.recording_result, 'passed')) {
    return Boolean(step.recording_result.passed);
  }
  return Object.hasOwn(step, 'passed') ? Boolean(step.passed) : true;
}

function fillTargetSignature(step) {
  if (step?.action !== 'fill') return null;
  const ctx = JSON.stringify(step.context ?? []);
  if (Array.isArray(step.locators) && step.locators.length > 0) return `loc:${ctx}:${JSON.stringify(step.locators)}`;
  if (!Array.isArray(step.locators) || step.locators.length === 0) {
    if (typeof step.selector === 'string' && step.selector.trim()) return `sel:${ctx}:${step.selector.trim()}`;
    if (typeof step.target === 'string' && step.target.trim()) return `tgt:${ctx}:${step.target.trim()}`;
  }
  return null;
}

export function compactReplaySteps(rec) {
  let steps = [...(rec.steps ?? [])];
  if (!steps.length) return steps;
  const startRel = normUrl(rec.start_url ?? '');
  const approved = normUrl(rec.approved_entry ?? '');
  const writeActions = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'captcha', 'upload', 'dialog']);
  let [lastResetIdx, seenPassingCheck, seenWriteAction] = [-1, false, false];
  steps.forEach((step, idx) => {
    if (stepPassed(step) === true) seenPassingCheck = true;
    if (writeActions.has(step.action)) seenWriteAction = true;
    if (!seenPassingCheck && !seenWriteAction && (step.action === 'goto' || step.action === 'open')) {
      const tgt = normUrl(step.url ?? '');
      if (tgt && (tgt === startRel || tgt === approved)) lastResetIdx = idx;
    }
  });
  if (lastResetIdx >= 0 && lastResetIdx + 1 < steps.length) steps = steps.slice(lastResetIdx + 1);
  if (steps.some((step) => stepPassed(step) === true)) steps = steps.filter((step) => stepPassed(step) !== false);
  const compacted = [];
  for (const step of steps) {
    const prev = compacted.at(-1);
    if (prev) {
      const prevFill = fillTargetSignature(prev);
      if (prevFill !== null && prevFill === fillTargetSignature(step)) { compacted[compacted.length - 1] = step; continue; }
      if ((prev.action === 'goto' || prev.action === 'open') && (step.action === 'goto' || step.action === 'open') && !prev.tabs && !step.tabs) {
        const prevUrl = normUrl(prev.url ?? '');
        if (prevUrl && prevUrl === normUrl(step.url ?? '')) { compacted[compacted.length - 1] = step; continue; }
      }
    }
    compacted.push(step);
  }
  return compacted;
}

export function buildPlanCaseDocument(projectId, sheet, row, plan, planExec, root = paths.workspace()) {
  const document = {};
  for (const key of ['preconditions', 'steps', 'expected', 'module', 'priority', 'author', 'remarks', 'prefix', 'requirement_ids']) {
    if (row[key]) document[key] = row[key];
  }
  document.description = row.description || row.title;
  if (row.business_path || row.biz_path) document.business_path = row.business_path || row.biz_path;
  else if (row.module) document.business_path = [projects.meta(projectId, root).name, row.module];
  document.source = {
    kind: 'case_plan', file: sheet.excel, case_id: row.id, task_id: sheet.task_id || sheet.draft_task_id,
    business_row_hash: plan._source_hash(row), design_hash: planExec._design_hash(row),
    ...(Object.hasOwn(sheet, 'design_version') ? { design_version: sheet.design_version } : {}),
    hash_scope: '功能字段、业务层级和来源引用；不含 design_sha256 自身',
    ...(row.source ? { upstream: row.source } : {}),
  };
  document.source.design_sha256 = executionInputs.contentHash(document);
  return document;
}

function rejectPostHocDesignFlag(input) {
  if (input == null) return;
  try {
    assertNoPostHocDesign({ createDesignOnStop: true });
  } catch {
    // Emit unified Chinese RecordError containing "禁止" and "--design".
  }
  throw new RecordError('禁止在结束录制时通过 --design 事后补写用例设计，请先冻结设计并在 record start --plan <编号> 绑定');
}

async function planDesign(rec, planCase, { planMod = null, planExecMod = null } = {}) {
  if (!planCase) return null;
  Reflect.deleteProperty(rec, 'test_case_document');
  Reflect.deleteProperty(rec, 'planned_covers');
  try {
    const plan = planMod ?? await import('../plan.mjs');
    const planExec = planExecMod ?? await import('../plan-execution.mjs');
    const sheet = Object.hasOwn(rec, 'plan_at_start') ? rec.plan_at_start : plan.show({ recording: true });
    if (!sheet) throw new Error('开始录制时还没有设计表，未将后来创建的表绑定到这次录制');
    if (sheet.project && sheet.project !== rec.project_id) throw new Error('用例设计表属于其他项目，未将其功能描述套用到本次录制');
    const row = sheet.cases.find((item) => item.id === planCase);
    if (!row) throw new Error('设计表中未找到所选用例，录制仍在进行，请检查编号');
    if (rec.row_design_hash && typeof planExec._design_hash === 'function') {
      const currentHash = planExec._design_hash(row);
      if (currentHash !== rec.row_design_hash) {
        throw new Error('已绑定的用例设计在录制期间发生变更（design_hash 不一致），请重新绑定冻结设计');
      }
    }
    rec.test_case_document = buildPlanCaseDocument(rec.project_id, sheet, row, plan, planExec);
    if (Array.isArray(row.covers) && row.covers.length) {
      rec.planned_covers = [...row.covers];
    }
    return null;
  } catch (error) {
    return `功能设计未能关联：${error.message}`;
  }
}

function requireDesign(rec, title, module, planCase, input) {
  rejectPostHocDesignFlag(input);
  if (!planCase) {
    if (rec.as_login || rec.explore || !rec.plan_at_start) {
      rec.test_case_document = {
        module: module || (rec.as_login ? '登录' : (rec.explore ? '探索' : '默认')),
        description: title,
        preconditions: rec.as_login ? '访客未登录目标系统' : (rec.used_login ? '测试账号已登录目标系统' : '页面可正常访问'),
        steps: [rec.as_login ? '输入登录凭据并完成登录进入系统首页' : (rec.explore ? '在授权范围内完成页面探索检查' : '执行目标模块页面交互并核对业务状态')],
        expected: rec.as_login ? '登录成功并进入已登录页面' : (rec.explore ? '页面状态与探索预期一致' : '目标页面交互正常且业务预期核对通过'),
      };
    } else {
      throw new RecordError('正式业务录制必须先完成用例设计并在 record start --plan <编号> 绑定已冻结的设计，禁止跳过设计直接录制');
    }
  }
  const doc = rec.test_case_document;
  const missing = missingFunctionalFields({ ...doc, extensions: { test_case_document: doc } });
  if (missing.length) {
    throw new RecordError(`缺少 ${missing.join('、')}，录制仍在进行。请先在设计表中补全 module、preconditions、steps、expected 后再绑定执行`);
  }
  const steps = extractSteps(doc.steps);
  const [actions] = compiler.splitSteps(compactReplaySteps(rec));
  const automation = { start_url: rec.start_url, actions };
  if (technicalSteps({ extensions: { automation } }, steps)) throw new RecordError('请用业务语言描述操作步骤');
  if (!planCase) doc.source = { kind: rec.as_login ? 'login_precondition' : 'exploration', design_sha256: executionInputs.contentHash(doc) };
}

function buildCandidateQueueOptions(rec, replayHeaded, effectivePlanCase, planFolderPath, runner, plan, { deferPlanSync = false } = {}) {
  const isHeaded = replayHeaded !== null && replayHeaded !== undefined
    ? Boolean(replayHeaded)
    : (rec.headed ?? headed());
  return {
    headed: isHeaded,
    planCase: effectivePlanCase,
    planPath: planFolderPath,
    sessionId: rec.session_id || taskContext.sessionId(),
    runner,
    planMod: plan,
    ...(deferPlanSync ? { deferPlanSync: true } : {}),
  };
}

function resolveStopPlanBinding(rec, planCase) {
  const prebound = rec.plan_case_id || rec.planned_case || rec.workflow_binding?.plan_case_id || null;
  if (!rec.as_login && !rec.explore && planCase && !prebound) {
    throw new RecordError('禁止在录制结束时才首次选择用例编号，请在 record start 时通过 --plan <用例编号> 绑定已冻结的设计');
  }
  if (prebound) {
    if (planCase && planCase !== prebound) throw new RecordError('结束录制时的用例编号与开始录制时不同');
    return prebound;
  }
  return planCase;
}

export async function stop(title, optionsOrModule = {}, maybeCategory = '', maybePlanCase = null) {
  const opts = optionsOrModule !== null && typeof optionsOrModule === 'object'
    ? optionsOrModule
    : { module: String(optionsOrModule || ''), category: String(maybeCategory || ''), planCase: maybePlanCase ?? null };
  const {
    module = '', category = '', planCase = null, replayHeaded = null,
    planMod = null, planExecMod = null, runnerMod = null, taskReportsMod = null,
    deferReport = false, defer_report = false, deferVerify = false, defer_verify = false,
  } = opts;
  const deferReports = Boolean(deferReport || defer_report || deferVerify || defer_verify || process.env.AUTOSKILL_DEFER_REPORTS === '1');
  const deferVerification = Boolean(deferVerify || defer_verify);
  const started = performance.now();
  const rec = current();
  rejectPostHocDesignFlag(opts.design);
  const effectivePlanCase = resolveStopPlanBinding(rec, planCase);
  if (!(title || '').trim()) throw new RecordError('请用 --title 给这条用例起一个说明业务含义的名字');
  if (!rec.steps.length) throw new RecordError('还没有记录任何步骤；先用 autoskill browser 操作页面，或运行 autoskill record cancel 放弃');
  const hasAssertion = rec.steps.some((step) => step.assertion || (step.expect && typeof step.expect === 'object'));
  if (!hasAssertion) throw new RecordError('请先用 check 核对业务预期，纯导航不能入库。录制仍在进行');
  const designNote = await planDesign(rec, effectivePlanCase, { planMod, planExecMod });
  if (designNote) throw new RecordError(designNote);
  requireDesign(rec, title.trim(), module, effectivePlanCase, opts.design);
  const stateFile = join(recordingDir(), 'recording-state.json');
  let [state, captures] = [null, null];

  try {
    if (rec.as_login) {
      const current = pageState().url;
      const base = new URL(projects.config(rec.project_id).base_url);
      const landed = URL.canParse(current) ? new URL(current) : null;
      const startObj = new URL(rec.start_url, base);
      const landedRoute = landed ? `${landed.pathname}${landed.hash}` : '';
      const startRoute = `${startObj.pathname}${startObj.hash}`;
      if (landed && sameOriginOrHttpsUpgrade(current, base.href) && !landed.pathname.startsWith('//')) {
        if (landed.origin !== base.origin) {
          rec.login_landing_path = `${landed.origin}${landedRoute}`;
        } else if (landedRoute !== startRoute) {
          rec.login_landing_path = landedRoute;
        }
      }
    }
    rec.network_evidence = await capture.stop(rec.network_capture);
    saveRec(rec);
    if (agent.call(sessionName(), ['state', 'save', stateFile], { check: false }) !== null && existsSync(stateFile)) {
      state = JSON.parse(readFileSync(stateFile, 'utf-8'));
    }
    if (rec.as_login) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    captures = networkEvidence.capture(rec.project_id, rec, null, { sourceHar: null });
  } finally {
    if (rec.as_login) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    unlinkIfPresent(stateFile);
  }

  const plan = planMod ?? await import('../plan.mjs');
  const runner = runnerMod ?? await import('../runner.mjs');
  const taskReports = taskReportsMod ?? await import('../task-reports.mjs');
  let planFolderPath = null;
  const summary = withProjectLock(rec.project_id, () => {
    const compactedRec = { ...rec, steps: compactReplaySteps(rec), raw_steps: rec.steps };
    const replaySource = networkEvidence.compilerSource(null, rec.network_evidence);
    const { observed_api, ...built } = compiler.build(rec.project_id, compactedRec, replaySource, state, title.trim(), module, category);
    candidatePublication.stage(rec.project_id, built.candidates, built.candidate_auth, { ...built.candidate_source, observed_api }, { candidateId: built.candidate_id });
    if (deferReports) {
      built.test_report = { deferred: true };
    } else {
      built.test_report = (taskReports.forRecording ?? taskReports.for_recording)(rec.project_id, compactedRec, built.candidates);
    }
    if (effectivePlanCase) {
      planFolderPath = dirname(runner.planFolder(rec.test_case_document.source.file));
      built.plan = (plan.bindExecution ?? plan.bind_execution)(effectivePlanCase, rec.project_id, built.candidates[0], null, {
        folder: planFolderPath, candidateId: built.candidate_id, sync: false,
      });
    }
    return built;
  });

  if (rec.network_evidence?.error) {
    const retained = retainRecording(rec);
    summary.network_capture = { available: rec.network_evidence.available ?? false, error: rec.network_evidence.error, retained_recording: retained };
    summary.notes = [...(summary.notes ?? []), `${rec.network_evidence.error}；原录制保留在 ${retained}`];
  } else {
    capture.discard(rec.network_capture, recordingDir());
  }
  unlinkIfPresent(recFile());
  summary.project = rec.project_id;
  summary.network_capture = { ...captures, ...(summary.network_capture ?? {}) };
  if (deferVerification) {
    summary.deferred_verify = true;
    summary.run_ids = [];
  } else {
    const queued = await candidatePublication.queue(
      summary.candidate_id,
      buildCandidateQueueOptions(rec, replayHeaded, effectivePlanCase, planFolderPath, runner, plan, { deferPlanSync: deferReports }),
    );
    Object.assign(summary, queued);
    if (!deferReports && planFolderPath !== null && !(summary.run_ids?.length)) summary.plan.sync = plan.sync({ quiet: true, folder: planFolderPath });
  }
  runtimeLog.info('recorder', 'record.stop', {
    project_id: rec.project_id, ms: runtimeLog.elapsedMs(started),
    meta: { total_ms: runtimeLog.sinceIsoMs(rec.started_at), steps: rec.steps.length, run_ids: summary.run_ids ?? [] },
  });
  const { candidate_auth: _ca, candidate_source: _cs, ...publicSummary } = summary;
  return publicSummary;
}
