// Page readiness, tab synchronization, snapshot argument parsing, delta ref merging, and observed control ingestion.
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import { sleepMs } from '../core/async.mts';
import * as inventoryCollector from '../inventory/collector.mts';
import * as observedTestIds from '../observed-testids.mts';
import * as projects from '../projects.mts';
import { Tabs } from '../replay/tabs.mts';
import * as agent from './agent.mts';
import { AttachedPage } from './context.mts';
import { MARK_CLICKABLES_JS } from './dom-discover.mts';
import { filterSnapshotLines } from './page-actions.mts';
import {
  INTERACTIVE_QUIET_SETTLE_MS,
  MAX_WAIT_READY_SECONDS,
  PAGE_STATE_JS,
  RecordError,
  activeTabUrl,
  callBrowser,
  isRecord,
  recordStep,
  relative,
  saveRec,
  sessionName,
  setLastSnapshotMeta,
  type BrowserReply,
  type JsonRecord,
  type PageStateResult,
  type ParsedSnapshotArgs,
  type ProjectConfig,
  type RecordingState,
  type RefEntry,
  type SnapshotMeta,
  type TabChange,
} from './session-state.mts';

export async function observeTabs(
  rec: RecordingState,
  settle = 0,
  { useAsync = true }: { useAsync?: boolean } = {},
): Promise<TabChange | null> {
  const deadline = performance.now() + settle * 1000;
  let tabs: Array<{ tabId: string; active?: boolean; url?: string; title?: string }> = [];
  let live: string[] = [];
  let active = '';
  let opened: string[] = [];
  let closed: string[] = [];
  let oldActive = '';
  while (true) {
    const reply = await callBrowser(sessionName(), ['tab', 'list'], {}, { useAsync });
    tabs = reply?.tabs ?? [];
    if (!tabs.length) throw new RecordError('所有标签页都已关闭；请取消录制后重新开始');
    live = tabs.map((tab) => tab.tabId);
    active = tabs.find((tab) => tab.active)?.tabId ?? live[0] ?? '';
    if (!Object.hasOwn(rec, 'tab_map')) {
      rec.tab_map = Object.fromEntries(live.map((nat, i) => [nat, `t${i + 1}`]));
      rec.live_tabs = live;
      rec.active_tab = active;
      rec.next_tab = live.length + 1;
    }
    const oldLive = rec.live_tabs ?? [];
    oldActive = rec.active_tab ?? '';
    opened = live.filter((t) => !oldLive.includes(t));
    closed = oldLive.filter((t) => !live.includes(t));
    if (opened.length || closed.length || active !== oldActive || performance.now() >= deadline) break;
    await sleepMs(250);
  }
  const ids = rec.tab_map ?? {};
  rec.tab_map = ids;
  let nextTab = rec.next_tab ?? 1;
  for (const nat of opened) {
    ids[nat] = `t${nextTab}`;
    nextTab += 1;
  }
  rec.next_tab = nextTab;
  const base = (projects.config(rec.project_id) as ProjectConfig).base_url;
  const change: TabChange = {
    opened: tabs
      .filter((t) => opened.includes(t.tabId))
      .map((t) => ({
        id: ids[t.tabId] ?? t.tabId,
        url: relative(String(Tabs.destination(browserConfig.fromBrowserLoopbackUrl(t.url || ''))), base),
      })),
    closed: closed.map((t) => ids[t] ?? t),
    active: ids[active] ?? active,
  };
  rec.live_tabs = live;
  rec.active_tab = active;
  rec.tab_info = tabs.map((t) => ({
    id: ids[t.tabId] ?? t.tabId,
    active: t.tabId === active,
    url: String(browserConfig.fromBrowserLoopbackUrl(t.url ?? '')),
    title: t.title ?? '',
  }));
  if (active !== oldActive) {
    rec.context = [];
    rec.refs = {};
    Reflect.deleteProperty(rec, 'exposed_refs');
    Reflect.deleteProperty(rec, 'last_probe');
  }
  return opened.length || closed.length || active !== oldActive ? change : null;
}

function isBlankTabReset(change: TabChange): boolean {
  const opened = change.opened ?? [];
  return Boolean(opened.length) && opened.every((item) => item.url === '' || item.url === 'about:blank');
}

export async function syncTabs(rec: RecordingState): Promise<void> {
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

export async function dispatch(
  rec: RecordingState,
  argv: string[],
  { captureMeta = null }: { captureMeta?: JsonRecord | null } = {},
): Promise<TabChange | null> {
  const active = rec.active_tab && rec.tab_map ? rec.tab_map[rec.active_tab] : undefined;
  try {
    const reply = agent.call(sessionName(), argv) as BrowserReply | null;
    if (captureMeta && reply && typeof reply === 'object' && reply.state_diff) {
      captureMeta.state_diff = reply.state_diff;
    }
  } catch (err: unknown) {
    if (!(err instanceof agent.AgentError)) throw err;
    const change = await observeTabs(rec);
    if (!active || !change?.closed.includes(active)) throw err;
    return change;
  }
  return null;
}

export function pageState(): PageStateResult {
  let info: JsonRecord = {};
  const raw = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: PAGE_STATE_JS, check: false, timeout: 15 }) as BrowserReply | null)?.result;
  try {
    const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : {};
    info = isRecord(parsed) ? parsed : {};
  } catch {
    info = {};
  }
  const infoUrl = typeof info.url === 'string' ? info.url : '';
  const fallbackUrl = (agent.call(sessionName(), ['get', 'url'], { check: false, timeout: 15 }) as BrowserReply | null)?.url ?? '';
  const rawUrl = infoUrl || fallbackUrl;
  const url = String(browserConfig.fromBrowserLoopbackUrl(rawUrl));
  const state = typeof info.state === 'string' ? info.state : '';
  return { url, state: /^https?:\/\//i.test(url) ? state : '', password: Boolean(info.password) };
}

export interface WaitReadyOptions {
  getState?: () => PageStateResult | Promise<PageStateResult>;
  sleep?: (ms: number) => Promise<void>;
  interactiveSettleMs?: number;
  maxSeconds?: number;
}

export async function waitReady(
  budget: number,
  problem = '',
  {
    getState = pageState,
    sleep = sleepMs,
    interactiveSettleMs = INTERACTIVE_QUIET_SETTLE_MS,
    maxSeconds = MAX_WAIT_READY_SECONDS,
  }: WaitReadyOptions = {},
): Promise<PageStateResult> {
  const started = performance.now();
  const rawBudget = Number(budget);
  const effectiveBudget = Math.max(0.5, Math.min(Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : maxSeconds, maxSeconds));
  let interactiveSince: number | null = null;
  let page: PageStateResult;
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

export async function openUrl(url: string, budget: number): Promise<PageStateResult> {
  const started = performance.now();
  let problem = '';
  for (const _attempt of [1, 2]) {
    try {
      agent.call(sessionName(), ['open', url], { timeout: 90 });
      problem = '';
    } catch (error: unknown) {
      if (!(error instanceof agent.AgentError)) throw error;
      if (error.message.startsWith('主文档 HTTP ')) throw new RecordError(error.message);
      problem = error.message;
    }
    const landed = String((agent.call(sessionName(), ['get', 'url'], { check: false, timeout: 30 }) as BrowserReply | null)?.url ?? '');
    if (problem || /^https?:\/\//i.test(landed) || landed.startsWith('chrome-error:')) break;
  }
  const page = await waitReady(Math.max(5.0, budget - (performance.now() - started) / 1000), problem);
  page.seconds = Math.round(((performance.now() - started) / 1000) * 10) / 10;
  return page;
}

function parseSnapshotPositiveInt(raw: unknown, label: string, noun = '深度'): number {
  const text = String(raw ?? '').trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed <= 0) {
    throw new RecordError(`snapshot ${label} 需要正整数${noun}`);
  }
  return parsed;
}

function parseSnapshotNonNegInt(raw: unknown, label: string): number {
  const text = String(raw ?? '').trim();
  const parsed = Number.parseInt(text, 10);
  if (!/^(?:0|[1-9]\d*)$/.test(text) || !Number.isInteger(parsed) || parsed < 0) {
    throw new RecordError(`snapshot ${label} 需要非负整数`);
  }
  return parsed;
}

function parseSnapshotSelector(raw: unknown, label: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空 CSS 选择器`);
  return trimmed;
}

function parseSnapshotGrep(raw: unknown, label = '--grep'): string {
  if (raw === undefined || raw === null || typeof raw === 'boolean') {
    throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) throw new RecordError(`snapshot ${label} 需要非空匹配关键词`);
  return trimmed;
}

export interface SnapshotArgsObject {
  interactive?: boolean;
  compact?: boolean;
  urls?: boolean;
  delta?: boolean;
  full?: boolean;
  partial?: boolean;
  depth?: number | string | null;
  selector?: string | null;
  grep?: string | boolean | null;
  context?: number | string | null;
  offset?: number | string | null;
  limit?: number | string | null;
}

export function parseSnapshotArgs(input: boolean | readonly unknown[] | SnapshotArgsObject = true): ParsedSnapshotArgs {
  let spec: SnapshotArgsObject = {};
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
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    spec = { ...(input as SnapshotArgsObject) };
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
  const depth = typeof spec.depth === 'number' ? spec.depth : null;
  const selector = typeof spec.selector === 'string' ? spec.selector : null;
  const grep = typeof spec.grep === 'string' ? spec.grep : null;
  const context = typeof spec.context === 'number' ? spec.context : 0;
  const offset = typeof spec.offset === 'number' ? spec.offset : null;
  const limit = typeof spec.limit === 'number' ? spec.limit : null;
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

function normalizeIncomingRefs(refs: unknown): Record<string, RefEntry> {
  if (!isRecord(refs)) return {};
  const normalized: Record<string, RefEntry> = {};
  for (const [key, val] of Object.entries(refs)) {
    normalized[String(key).replace(/^@/, '')] = val as RefEntry;
  }
  return normalized;
}

export function mergeDeltaRefs(
  rec: RecordingState,
  data: BrowserReply | JsonRecord | null | undefined,
  parsed: Partial<ParsedSnapshotArgs> = {},
): Record<string, RefEntry> {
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
  const merged: Record<string, RefEntry> = { ...(rec.refs ?? {}) };
  const removed = Array.isArray(data?.removedRefs)
    ? data.removedRefs
    : (Array.isArray(data?.removed_refs) ? data.removed_refs : []);
  for (const key of removed) Reflect.deleteProperty(merged, String(key).replace(/^@/, ''));
  Object.assign(merged, incoming);
  rec.refs = merged;
  return rec.refs;
}

function extractSnapshotSliceMeta(source: unknown): SnapshotMeta {
  if (!isRecord(source) || source.partial !== true) return {};
  const out: SnapshotMeta = { partial: true, full: false };
  for (const key of ['total_lines', 'matched_count', 'grep', 'offset', 'limit', 'has_more', 'next_offset']) {
    if (Object.hasOwn(source, key)) out[key] = source[key];
  }
  return out;
}

function snapshotTreeText(data: BrowserReply): string {
  if (typeof data.snapshot === 'string') return data.snapshot;
  if (data.unchanged === true) return '(unchanged)';
  if (data.delta !== undefined) return typeof data.delta === 'string' ? data.delta : JSON.stringify(data.delta);
  if (data.treeChange !== undefined) return typeof data.treeChange === 'string' ? data.treeChange : JSON.stringify(data.treeChange);
  return '';
}

function finishSnapshot(rec: RecordingState, data: BrowserReply, parsed: ParsedSnapshotArgs, silent: boolean): void {
  if (parsed.partial && !data.partial && typeof data.snapshot === 'string') {
    Object.assign(data, filterSnapshotLines(data.snapshot, parsed as unknown as Parameters<typeof filterSnapshotLines>[1]));
  }
  mergeDeltaRefs(rec, data, parsed);
  browserDraft.syncExposedRefs(rec, data, parsed as unknown as Record<string, unknown>, { silent, url: (typeof data.origin === 'string' ? data.origin : '') || activeTabUrl(rec) || '' });
  setLastSnapshotMeta(rec, extractSnapshotSliceMeta(data));
}

function finishObservedTestIds(rec: RecordingState, pageUrl: string, raw: unknown): void {
  let globalNavNames: Set<string> = new Set();
  try {
    const parsed = observedTestIds.parseObservedEvalResult(raw) as { globalNavNames: Set<string>; testids: unknown[] };
    globalNavNames = parsed.globalNavNames;
    if (parsed.testids.length) observedTestIds.recordObservedTestIds(rec.project_id, pageUrl, parsed.testids);
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  const taggedRefs = observedTestIds.tagGlobalNavRefs(rec.refs, globalNavNames) as Record<string, RefEntry> | null | undefined;
  observedTestIds.recordObservedControls(rec.project_id, pageUrl, taggedRefs);
  try {
    const controls = Object.values(taggedRefs ?? {})
      .filter((item): item is RefEntry => Boolean(item) && typeof item === 'object')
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

function collectObservedTestIds(rec: RecordingState): void {
  if (!rec?.project_id) return;
  const pageUrl = activeTabUrl(rec) || '/';
  let raw: unknown;
  try {
    raw = (agent.call(sessionName(), ['eval', '--stdin'], { stdinText: observedTestIds.COLLECT_TESTIDS_JS, check: false, timeout: 2 }) as BrowserReply | null)?.result;
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  finishObservedTestIds(rec, pageUrl, raw);
}

async function collectObservedTestIdsAsync(rec: RecordingState): Promise<void> {
  if (!rec?.project_id) return;
  const pageUrl = activeTabUrl(rec) || '/';
  let raw: unknown;
  try {
    raw = (await callBrowser(sessionName(), ['eval', '--stdin'], { stdinText: observedTestIds.COLLECT_TESTIDS_JS, check: false, timeout: 2 }, { useAsync: true }))?.result;
  } catch { /* Passive testid collection must never interrupt snapshot. */ }
  finishObservedTestIds(rec, pageUrl, raw);
}

export function snapshot(
  rec: RecordingState,
  options: boolean | readonly unknown[] | SnapshotArgsObject = true,
  { silent = false, useAsync = true }: { silent?: boolean; useAsync?: boolean } = {},
): string | Promise<string> {
  const parsed = parseSnapshotArgs(options);
  const sess = sessionName();
  if (rec.context?.length) {
    return AttachedPage.open(
      sess,
      rec,
      async (attached) => {
        const [tree, refs, meta] = await attached.snapshot(parsed);
        const snapPayload: BrowserReply = { refs: refs as Record<string, RefEntry>, snapshot: tree, ...(meta ?? {}) };
        mergeDeltaRefs(rec, snapPayload, parsed);
        browserDraft.syncExposedRefs(rec, snapPayload, parsed as unknown as Record<string, unknown>, { silent, url: activeTabUrl(rec) || '' });
        setLastSnapshotMeta(rec, extractSnapshotSliceMeta(meta as SnapshotMeta | null | undefined));
        if (rec?.project_id) observedTestIds.recordObservedControls(rec.project_id, activeTabUrl(rec) || '/', rec.refs);
        return tree;
      },
      { useAsync },
    ) as Promise<string>;
  }
  if (useAsync && typeof agent.callAsync === 'function') {
    return (async (): Promise<string> => {
      try {
        await callBrowser(sess, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 }, { useAsync: true });
      } catch { /* marking is best-effort */ }
      const data = (await callBrowser(sess, parsed.argv, {}, { useAsync: true })) ?? {};
      finishSnapshot(rec, data, parsed, silent);
      await collectObservedTestIdsAsync(rec);
      return snapshotTreeText(data);
    })();
  }
  try {
    agent.call(sess, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 });
  } catch { /* marking is best-effort */ }
  const data = (agent.call(sess, parsed.argv) as BrowserReply | null) ?? {};
  finishSnapshot(rec, data, parsed, silent);
  collectObservedTestIds(rec);
  return snapshotTreeText(data);
}

export async function settledSnapshot(rec: RecordingState): Promise<string> {
  let tree = await snapshot(rec);
  const deadline = performance.now() + 4500;
  while (!Object.keys(rec.refs ?? {}).length && performance.now() < deadline) {
    await sleepMs(350);
    tree = await snapshot(rec);
  }
  return tree;
}
