import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import * as candidatePublication from '../candidate-publication.mts';
import * as caseSubmission from '../case-submission.mts';
import { CRUD_LABELS, CRUD_OPS, crudCoverage, synthesizePlaybooks, untestedControls } from '../control-playbooks.mts';
import * as pageScope from '../page-scope.mts';
import { buildDiscoveryScript, compactDiscoverItem, compactPlaybookEntry, fitAssembledDiscoveryPayload, MARK_CLICKABLES_JS } from '../recorder/dom-discover.mts';
import * as hostBindings from '../host-bindings.mts';
import * as hostContextMod from '../host-context.mts';
import * as planMod from '../plan.mts';
import * as database from '../database.mts';
import * as executionInputs from '../execution-inputs.mts';
import { isFile, readJson, writeJson } from '../files.mts';
import * as observedTestIds from '../observed-testids.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as agent from '../recorder/agent.mts';
import * as ir from '../replay/ir.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as taskReports from '../task-reports.mts';
import * as testScope from '../test-scope.mts';
import {
  PATH_INPUT_ACTIONS,
  PATH_NAV_ACTIONS,
  asRecord,
  chainStageAutomation,
  errMessage,
  evalResult,
  resolveBoundTaskSession,
  toAgentSelector,
  type CaseLike,
  type JsonRecord,
} from './app-common.mts';

export interface BrowserModeRecord {
  pid?: number;
  headed?: boolean;
  insecure_tls?: boolean;
  viewport_1080?: boolean;
  [k: string]: unknown;
}

export interface ProjectListItem {
  id: string;
  base_url?: string;
  start_url?: string;
  allowed_origins?: string[];
  [k: string]: unknown;
}

export interface DiscoveredPlaybook {
  id?: string;
  [k: string]: unknown;
}

export interface PlaybookAuditLike {
  ok?: boolean;
  warnings?: string[];
  [k: string]: unknown;
}

export interface StepStatusLike {
  unplanned_route?: string;
  [k: string]: unknown;
}

export interface DiscoveryControl {
  role?: string;
  label?: string;
  selector?: string;
  source?: string;
  [k: string]: unknown;
}

export interface GapRow {
  page: string;
  total: number;
  missing: string[];
  [k: string]: unknown;
}

export interface ChecklistItemLike {
  n?: number;
  title?: string;
  done?: string;
  run_ids?: string[];
  [k: string]: unknown;
}

export interface ChecklistLike {
  project_id?: string;
  task_id?: string;
  source?: string;
  items: ChecklistItemLike[];
  [k: string]: unknown;
}

export interface DraftStateLike {
  project_id?: string;
  host_session_id?: string;
  task_session_id?: string;
  agent_id?: string;
  unreported?: number;
  last_url?: string;
  start_url?: string;
  steps?: unknown[];
  path?: { case_id?: string; route?: string; frame_key?: string };
  [k: string]: unknown;
}

export function rawBrowserLaunch(headed: boolean | null | undefined, insecureTls = false): JsonRecord {
  return { ...agent.launchArgs([], null, insecureTls), headed: headed ?? browserConfig.headed() };
}

export const browserModeFile = (browserSession: string): string => join(paths.browserControl(), `${browserSession}.mode.json`);

export function readBrowserMode(browserSession: string): BrowserModeRecord | null {
  try {
    const data: unknown = JSON.parse(readFileSync(browserModeFile(browserSession), 'utf8'));
    return asRecord(data) ? (data as BrowserModeRecord) : null;
  } catch {
    return null;
  }
}

export function clearBrowserMode(browserSession: string): void {
  _discoveredPlaybooksCache.delete(browserSession);
  try { unlinkSync(browserModeFile(browserSession)); } catch { /* Ignore missing file. */ }
}

export function writeBrowserMode(
  browserSession: string,
  pid: number | null | undefined,
  headed: boolean | null | undefined,
  insecureTls: boolean | null | undefined,
  viewport1080 = false,
): void {
  if (pid === null || pid === undefined) {
    clearBrowserMode(browserSession);
    return;
  }
  try {
    mkdirSync(paths.browserControl(), { recursive: true });
    writeFileSync(
      browserModeFile(browserSession),
      JSON.stringify({ pid, headed: Boolean(headed), insecure_tls: Boolean(insecureTls), viewport_1080: Boolean(viewport1080) }),
      'utf8',
    );
  } catch {
    // Ignore mode persistence errors.
  }
}

export const RAW_LAUNCH_COMMANDS = new Set(['open', 'navigate', 'goto', 'tab']);
export const rawBrowserQueues = new Map<string, Promise<void>>();

export async function withRawBrowserQueue<T>(browserSession: string, work: () => Promise<T>): Promise<T> {
  const prev = rawBrowserQueues.get(browserSession) || Promise.resolve();
  let release: () => void = () => {};
  const next = new Promise<void>((res) => { release = res; });
  const tail = prev.catch(() => { /* ignore previous error */ }).then(() => next);
  rawBrowserQueues.set(browserSession, tail);
  await prev.catch(() => { /* ignore previous error */ });
  try {
    return await work();
  } finally {
    release();
    if (rawBrowserQueues.get(browserSession) === tail) rawBrowserQueues.delete(browserSession);
  }
}

export function needsBrowserRestart(
  existingPid: number | null | undefined,
  mode: BrowserModeRecord | null | undefined,
  insecureTls: boolean | null | undefined,
): boolean {
  if (!existingPid) return false;
  if (!mode || mode.pid !== existingPid) return Boolean(insecureTls);
  return Boolean(insecureTls && !mode.insecure_tls);
}

export function projectWantsInsecureTls(args: string[], projectId: string): boolean {
  const cmd = args[0] ?? '';
  const arg1 = args[1] ?? '';
  if (projectId) {
    const config = projects.config(projectId);
    const target = ['open', 'navigate', 'goto'].includes(cmd) && args.length > 1 ? arg1 : null;
    return Boolean(ir.ignore_https_errors(projects.with_environment(config, projects.environment_of(config)), target));
  }
  if (!['open', 'navigate', 'goto'].includes(cmd) || args.length < 2) return false;
  if (!/^https?:\/\//i.test(arg1)) return false;
  const origin = ir.origin_of(arg1);
  for (const project of projects.listProjects() as ProjectListItem[]) {
    const allowed = [project.base_url, ...(project.allowed_origins || [])];
    if (allowed.includes(origin)) return Boolean(ir.ignore_https_errors(projects.config(project.id), arg1));
  }
  return Boolean(ir.ignore_https_errors({}, arg1));
}

export const MAX_DATA_CHAIN_STAGES = 8;
// A weak model may think for minutes between calls; ten minutes closed the window mid-task and dropped the login.
export const BROWSER_IDLE_TTL_MS = 1_800_000;
export const MAX_BROWSER_ENV_FAILURES = 3;
export const _browserIdleTimers = new Map<string, NodeJS.Timeout>();

// Read per call so a harness can shorten the idle window without rebuilding the app.
export function browserIdleTtlMs(): number {
  const override = Number(process.env.AUTOSKILL_BROWSER_IDLE_TTL_MS);
  return Number.isFinite(override) && override >= 100 ? override : BROWSER_IDLE_TTL_MS;
}

export const _abandonTimers = new Map<string, NodeJS.Timeout>();
// Closing an idle browser only frees it; the session counts as abandoned after a further silence of the same length.
export const abandonGraceMs = (): number => Math.min(600_000, Math.max(10_000, browserIdleTtlMs()));

export function cancelAbandonTimer(browserSession: string): void {
  const prev = _abandonTimers.get(browserSession);
  if (!prev) return;
  clearTimeout(prev);
  _abandonTimers.delete(browserSession);
}

export function scheduleAbandonedFinish(browserSession: string): void {
  cancelAbandonTimer(browserSession);
  const timer = setTimeout(() => {
    _abandonTimers.delete(browserSession);
    void finishAbandonedSession(browserSession);
  }, abandonGraceMs());
  timer.unref?.();
  _abandonTimers.set(browserSession, timer);
}

export function touchBrowserIdleTimer(browserSession: string): void {
  cancelAbandonTimer(browserSession);
  const prev = _browserIdleTimers.get(browserSession);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    _browserIdleTimers.delete(browserSession);
    // Queue the close so it never races a command that arrived just before the timer fired.
    withRawBrowserQueue(browserSession, async () => {
      if (_browserIdleTimers.has(browserSession) || agent.controllerPid(browserSession) === null) return;
      await agent.callAsync(browserSession, ['close'], { check: false, timeout: 10 });
      clearBrowserMode(browserSession);
      // Not awaited here: verification must never hold up a call that comes back to this session.
      scheduleAbandonedFinish(browserSession);
    }).catch(() => { /* ignore idle close failure */ });
  }, browserIdleTtlMs());
  timer.unref?.();
  _browserIdleTimers.set(browserSession, timer);
}

export function cancelBrowserIdleTimer(browserSession: string): void {
  cancelAbandonTimer(browserSession);
  const prev = _browserIdleTimers.get(browserSession);
  if (prev) {
    clearTimeout(prev);
    _browserIdleTimers.delete(browserSession);
  }
}

export function resolveOrAutoBindProject({
  projectId = '',
  hostSessionId = '',
  taskSessionId = '',
  browserSession = '',
  targetUrl: rawTargetUrl = '',
  dshHost = false,
}: {
  projectId?: string;
  hostSessionId?: string;
  taskSessionId?: string;
  browserSession?: string;
  targetUrl?: string;
  dshHost?: boolean;
} = {}): string {
  const targetUrl = browserConfig.fromBrowserLoopbackUrl(String(rawTargetUrl || '').trim());
  const rawPid = String(projectId || '').trim();
  const isExplicitSlug = Boolean(rawPid && !/^(?:dsh-|session-|task-)/i.test(rawPid));
  const normSlug = rawPid.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  let requestedSlug = isExplicitSlug && /^[a-z0-9][a-z0-9-]{1,39}$/.test(normSlug) ? normSlug : '';
  const hasHttpUrl = /^https?:\/\//i.test(targetUrl);
  const targetSite = hasHttpUrl ? projects.siteOf(targetUrl) : '';
  const existingList = projects.listProjects() as ProjectListItem[];
  const exists = (id: string) => Boolean(id && existingList.some((p) => p.id === id));
  const siteMatches = (candId: string): boolean => {
    if (!targetSite) return true;
    try {
      const curInfo = projects.getProject(candId) as ProjectListItem | null;
      const curCfg = projects.config(candId) as { allowed_origins?: string[] } | null;
      const known = [curInfo?.base_url, curInfo?.start_url, ...(curCfg?.allowed_origins ?? [])]
        .map((u) => projects.siteOf(u))
        .filter(Boolean);
      return known.length === 0 || known.includes(targetSite);
    } catch { return true; }
  };
  let pid = exists(rawPid) ? rawPid : (requestedSlug && exists(requestedSlug) ? requestedSlug : '');
  if (pid && hasHttpUrl && !siteMatches(pid)) {
    pid = '';
    requestedSlug = '';
  }
  if (!pid && hasHttpUrl) {
    const matched = projects.sameSite(targetUrl) as string | { id?: string } | null;
    const matchedId = typeof matched === 'string' ? matched : String(matched?.id || '');
    if (matchedId && exists(matchedId)) {
      pid = matchedId;
    } else {
      try {
        const u = new URL(targetUrl);
        const hostSlug = u.hostname.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'web-app';
        const baseSlug = (requestedSlug || `proj-${hostSlug}${u.port ? `-${u.port}` : ''}`).slice(0, 40);
        const createFn = projects.createProject as (name: string, url: string, desc: string, id: string | null) => { id: string };
        pid = createFn(`自动项目 (${u.host})`, u.origin, '', exists(baseSlug) ? null : baseSlug).id;
      } catch { /* ignore */ }
    }
  }
  if (!pid && hostSessionId && (!isExplicitSlug || hasHttpUrl)) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId) as {
        selection?: { binding_id?: string };
        bindings?: { items?: Array<{ id?: string; project_id?: string }> };
      };
      const selId = listed.selection?.binding_id;
      const bound = (listed.bindings?.items || []).find((b) => b.id === selId) || listed.bindings?.items?.[0];
      if (bound?.project_id && exists(bound.project_id) && siteMatches(bound.project_id)) pid = bound.project_id;
    } catch { /* ignore */ }
  }
  if (!pid && existingList.length === 1 && !isExplicitSlug && existingList[0] && siteMatches(existingList[0].id)) {
    pid = existingList[0].id;
  }
  // Real DSH session ids look like `session-<uuid>`; trust the host header, not the id prefix.
  if (pid && hostSessionId && (dshHost || hostSessionId.startsWith('dsh'))) {
    try {
      const listed = hostBindings.listBindings('dsh', hostSessionId) as {
        selection?: { binding_id?: string; revision?: number };
        bindings?: { items?: Array<{ id?: string; project_id?: string }> };
      };
      const selId = listed.selection?.binding_id;
      const currentBound = (listed.bindings?.items || []).find((b) => b.id === selId);
      if (!currentBound || currentBound.project_id !== pid) {
        const effectiveTaskSess = taskSessionId || browserSession || `task-${pid}`;
        const up = hostBindings.upsert({
          host: 'dsh',
          host_session_id: hostSessionId,
          idempotency_key: `autobind-${hostSessionId}-${pid}`,
          expected_revision: 0,
          task_session_id: effectiveTaskSess,
          project_id: pid,
          label: `Auto-bound ${pid}`,
        }) as { binding: { id: string }; selection: { revision?: number } };
        const freshSel = (hostBindings.listBindings('dsh', hostSessionId) as { selection?: { revision?: number } }).selection;
        const rev = Number(freshSel?.revision ?? up.selection.revision ?? 0);
        hostBindings.select({
          host: 'dsh',
          host_session_id: hostSessionId,
          idempotency_key: `autoselect-${hostSessionId}-${up.binding.id}-${rev}`,
          binding_id: up.binding.id,
          expected_revision: rev,
        });
      }
    } catch { /* non-fatal auto-bind */ }
  }
  return pid;
}

export function buildUnplannedRouteHint(routePath: string): string {
  return `检测到进入新子页(${routePath})：请先调 ["discover"] 或 inventory.scan 扫全本页控件并补录 entry_ledger，再调 autoskill_task(operation="design.append") 追加本页特征/场景/用例并重冻（design.review freeze:true），最后执行并验真闭环；严禁直接退回列表或跳过冻结。`;
}

export const _discoveredPlaybooksCache = new Map<string, Map<string, DiscoveredPlaybook[]>>();

export function rememberDiscoveredPlaybooks(browserSession: string, routePath: string, playbooks: unknown): void {
  if (!browserSession || !Array.isArray(playbooks) || !playbooks.length) return;
  if (_discoveredPlaybooksCache.size >= 128 && !_discoveredPlaybooksCache.has(browserSession)) {
    const oldest = _discoveredPlaybooksCache.keys().next().value;
    if (oldest !== undefined) _discoveredPlaybooksCache.delete(oldest);
  }
  const byRoute = _discoveredPlaybooksCache.get(browserSession) || new Map<string, DiscoveredPlaybook[]>();
  const key = routePath || '/';
  if (byRoute.size >= 32 && !byRoute.has(key)) {
    const oldestRoute = byRoute.keys().next().value;
    if (oldestRoute !== undefined) byRoute.delete(oldestRoute);
  }
  const existing = byRoute.get(key) || [];
  const merged = new Map<string, DiscoveredPlaybook>();
  for (const pb of [...existing, ...(playbooks as DiscoveredPlaybook[])]) {
    if (pb?.id) merged.set(pb.id, pb);
  }
  byRoute.set(key, [...merged.values()]);
  _discoveredPlaybooksCache.set(browserSession, byRoute);
}

export function attachPlaybookHintToStepStatus(
  stepStatus: StepStatusLike | null | undefined,
  playbookAudit: PlaybookAuditLike | null | undefined,
): StepStatusLike | null | undefined {
  if (!stepStatus || !playbookAudit || playbookAudit.ok || stepStatus.unplanned_route) return stepStatus;
  const warnings = Array.isArray(playbookAudit.warnings) ? playbookAudit.warnings.slice(0, 2) : [];
  if (!warnings.length) return stepStatus;
  return {
    ...stepStatus,
    playbook_warnings: warnings,
    required_next: `剧本深度提醒(${warnings.join('；')})；若属本页可测范围请补测这些维度，每条断言后 case.submit`,
  };
}

export function getDiscoveredPlaybooks(browserSession: string, allowedRoutes: string[] | null = null): DiscoveredPlaybook[] {
  const byRoute = browserSession ? _discoveredPlaybooksCache.get(browserSession) : null;
  if (!byRoute) return [];
  const routeSet = Array.isArray(allowedRoutes) && allowedRoutes.length > 0
    ? new Set(allowedRoutes.map((r) => planMod.normalizeRoutePath(r) || '/'))
    : null;
  const merged = new Map<string, DiscoveredPlaybook>();
  for (const [routeKey, list] of byRoute.entries()) {
    if (routeSet && !routeSet.has(routeKey)) continue;
    for (const pb of list) {
      if (pb?.id && !merged.has(pb.id)) merged.set(pb.id, pb);
    }
  }
  return [...merged.values()];
}

const DISCOVERY_TRUNCATION_HINT_BYTES = 15_900;

export function parseDiscoveryEvalResult(out: unknown): JsonRecord {
  const raw = evalResult(out);
  if (asRecord(raw)) return raw;
  if (typeof raw === 'string') {
    const rawLength = raw.length;
    if (!raw.trim()) {
      const reason = 'empty_eval_result';
      console.warn(`[discover] parseDiscoveryEvalResult failed: ${reason} (raw_length=${rawLength})`);
      return {
        discovery_parse_error: true,
        parse_error_reason: reason,
        raw_length: rawLength,
        truncated_hint: rawLength >= DISCOVERY_TRUNCATION_HINT_BYTES,
      };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (asRecord(parsed)) return parsed;
      const reason = `non_object_json:${Array.isArray(parsed) ? 'array' : typeof parsed}`;
      console.warn(`[discover] parseDiscoveryEvalResult failed: ${reason} (raw_length=${rawLength})`);
      return {
        discovery_parse_error: true,
        parse_error_reason: reason,
        raw_length: rawLength,
        truncated_hint: rawLength >= DISCOVERY_TRUNCATION_HINT_BYTES,
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const reason = `json_parse_error:${msg}`;
      const truncatedHint = rawLength >= DISCOVERY_TRUNCATION_HINT_BYTES;
      console.warn(
        `[discover] parseDiscoveryEvalResult failed: ${reason} (raw_length=${rawLength}, truncated_hint=${truncatedHint})`,
      );
      return {
        discovery_parse_error: true,
        parse_error_reason: reason,
        raw_length: rawLength,
        truncated_hint: truncatedHint,
      };
    }
  }
  const reason = `unexpected_eval_type:${raw === null ? 'null' : typeof raw}`;
  console.warn(`[discover] parseDiscoveryEvalResult failed: ${reason}`);
  return {
    discovery_parse_error: true,
    parse_error_reason: reason,
    raw_length: 0,
    truncated_hint: false,
  };
}

export async function rawBrowserDiscover(
  browserSession: string,
  timeout = 20,
  { projectId = '', ...draftMeta }: { projectId?: string; [k: string]: unknown } = {},
): Promise<JsonRecord> {
  await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: MARK_CLICKABLES_JS, check: false, timeout: 5 }).catch(() => { /* marking is best effort */ });
  const scriptFnSrc = buildDiscoveryScript().toString();
  const evalJs = `JSON.stringify((${scriptFnSrc})(document))`;
  const baseOut = await agent.callAsync(browserSession, ['eval', '--stdin'], {
    stdinText: evalJs,
    check: true,
    timeout: Math.min(timeout, 20),
  });
  const base = parseDiscoveryEvalResult(baseOut);
  const parseErrorFields: JsonRecord = base.discovery_parse_error === true
    ? {
      discovery_parse_error: true,
      parse_error_reason: base.parse_error_reason,
      raw_length: base.raw_length,
      truncated_hint: base.truncated_hint,
    }
    : {};
  const visibleControls = Array.isArray(base.visible_controls) ? (base.visible_controls as DiscoveryControl[]) : [];
  const baseKeys = new Set(visibleControls.map((c) => `${String(c.role ?? '')}|${String(c.label ?? '')}|${String(c.selector ?? '')}`));
  const hoverRevealed: JsonRecord[] = [];
  const hoverContainers = Array.isArray(base.hover_containers) ? (base.hover_containers as DiscoveryControl[]) : [];
  for (const box of hoverContainers.slice(0, 3)) {
    if (!box?.selector || hoverRevealed.length >= 20) break;
    try {
      await agent.callAsync(browserSession, ['hover', toAgentSelector(box.selector)], { check: false, timeout: 5 });
      await new Promise<void>((r) => setTimeout(r, 180));
      const afterOut = await agent.callAsync(browserSession, ['eval', '--stdin'], { stdinText: evalJs, check: false, timeout: 8 });
      const after = parseDiscoveryEvalResult(afterOut);
      const afterControls = Array.isArray(after.visible_controls) ? (after.visible_controls as DiscoveryControl[]) : [];
      for (const ctrl of afterControls) {
        const key = `${String(ctrl.role ?? '')}|${String(ctrl.label ?? '')}|${String(ctrl.selector ?? '')}`;
        if (!baseKeys.has(key)) {
          baseKeys.add(key);
          const slimCtrl = compactDiscoverItem({ container: box.label || box.selector, container_selector: box.selector, ...ctrl });
          hoverRevealed.push(
            slimCtrl && typeof slimCtrl === 'object' && !Array.isArray(slimCtrl)
              ? (slimCtrl as JsonRecord)
              : { container: box.label || box.selector, container_selector: box.selector },
          );
          if (hoverRevealed.length >= 20) break;
        }
      }
    } catch { /* non-fatal hover diff */ }
  }
  const hoverCandidates = Array.isArray(base.hover_candidates) ? base.hover_candidates : [];
  const fileInputs = Array.isArray(base.file_inputs) ? base.file_inputs : [];
  const tabsAndMenus = Array.isArray(base.tabs_and_menus) ? base.tabs_and_menus : [];
  const dialogs = Array.isArray(base.dialogs) ? base.dialogs : [];
  const iframes = Array.isArray(base.iframes) ? base.iframes : [];
  const closedShadowHosts = Array.isArray(base.closed_shadow_hosts) ? base.closed_shadow_hosts.slice(0, 20) : [];
  const closedShadowCount = typeof base.closed_shadow_count === 'number' ? base.closed_shadow_count : closedShadowHosts.length;
  const assembled = {
    url: browserConfig.fromBrowserLoopbackUrl(String(base.url || '').trim()),
    visible_controls: visibleControls,
    hover_revealed: hoverRevealed,
    hover_candidates: hoverCandidates,
    file_inputs: fileInputs,
    tabs_and_menus: tabsAndMenus,
    dialogs,
    iframes,
    ...(closedShadowHosts.length > 0 ? { closed_shadow_hosts: closedShadowHosts } : {}),
  };
  if (assembled.url) {
    browserDraft.updateSnapshot(browserSession, { url: assembled.url, projectId, ...draftMeta });
  }
  const requiredPlaybooks = synthesizePlaybooks(assembled) as unknown[];
  const routePath = planMod.normalizeRoutePath(assembled.url) || '/';
  rememberDiscoveredPlaybooks(browserSession, routePath, requiredPlaybooks);
  return fitAssembledDiscoveryPayload({
    ...assembled,
    ...parseErrorFields,
    summary: {
      visible_count: assembled.visible_controls.length,
      global_nav_count: Number(base.global_nav_count ?? 0),
      custom_clickable_count: assembled.visible_controls.filter((c) => c.source === 'custom_clickable' || c.source === 'sibling_menu_item').length,
      hover_revealed_count: hoverRevealed.length,
      hover_hint_count: assembled.hover_candidates.length,
      file_input_count: assembled.file_inputs.length,
      tabs_and_menus_count: assembled.tabs_and_menus.length,
      dialog_count: assembled.dialogs.length,
      iframe_count: assembled.iframes.length,
      shadow_roots: Number(base.shadow_roots ?? 0),
      closed_shadow_count: closedShadowCount,
      playbook_count: requiredPlaybooks.length,
    },
    required_playbooks: requiredPlaybooks.map((pb) => compactPlaybookEntry(pb)),
  }, 15_000);
}

// Per-module CRUD coverage over everything recorded for the project (published + live candidates), with display labels.
export function projectCrud(projectId: string): {
  modules: Array<{ module: string; tested: string[]; missing: string[] }>;
  gaps: Array<{ module: string; tested: string[]; missing: string[] }>;
} {
  const modules = (projectId
    ? crudCoverage([...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)])
    : []) as Array<{ module: string; tested: string[]; missing: string[] }>;
  const labelsMap = CRUD_LABELS as Record<string, string>;
  const label = (ops: string[]) => ops.map((op) => labelsMap[op] ?? op);
  const rows = modules.map((row) => ({ module: row.module, tested: label(row.tested), missing: label(row.missing) }));
  const gaps = rows.length ? rows.filter((row) => row.missing.length) : [{ module: '全部模块', tested: [], missing: label([...CRUD_OPS]) }];
  return { modules: rows, gaps };
}

export const CRUD_ENTRY_RE = /^(?:新增|新建|创建|添加)/;

/** The CRUD reminder speaks only for a project that manages records: a case already marked CRUD, or an add button on the page under test. */
export function crudApplies(projectId: string, activePage = ''): boolean {
  if (!projectId) return false;
  try {
    const recorded = [...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)] as Array<{ extensions?: { crud?: { ops?: unknown[] } } }>;
    if (recorded.some((item) => item?.extensions?.crud?.ops?.length)) return true;
    if (!activePage) return false;
    const controls = observedTestIds.loadObservedControls(projectId).controls as Record<string, unknown> | undefined;
    const list = controls?.[activePage];
    return Array.isArray(list) && list.some((ctrl) => asRecord(ctrl) && ctrl.role === 'button' && CRUD_ENTRY_RE.test(String(ctrl.name ?? '').trim()));
  } catch {
    return false;
  }
}

/** What the visited pages offer that no saved case has operated yet, the page the browser is on first. */
export function projectPageGaps(projectId: string, session = '', currentUrl = ''): GapRow[] {
  if (!projectId) return [];
  try {
    const loadFn = observedTestIds.loadObservedControls as (pid: string, opts?: JsonRecord) => { controls: unknown };
    const observed = loadFn(projectId, session ? { session } : {});
    const here = currentUrl ? observedTestIds.routeKey(currentUrl) : '';
    const rows = untestedControls(
      observed.controls,
      [...projects.cases(projectId), ...candidatePublication.projectCandidateCases(projectId)],
      { activePage: here },
    ) as GapRow[];
    return rows.sort((a, b) => Number(b.page === here) - Number(a.page === here));
  } catch {
    return [];
  }
}

export const pageGapText = (rows: GapRow[]): string => rows.map((row) => `${row.page} 还有 ${row.total} 项没测：${row.missing.join('、')}${row.total > row.missing.length ? ' 等' : ''}`).join('；');

/** The registered checklist with what is still open, or null when the task has none. Only the next item carries its steps. */
export function projectScope(projectId: string, next = 3): JsonRecord | null {
  try {
    const progress = projectId
      ? (testScope.scopeProgress(testScope.readScope(projectId), { next }) as { remaining: ChecklistItemLike[]; [k: string]: unknown } | null)
      : null;
    return progress && { ...progress, remaining: progress.remaining.map((item, index) => (index ? { n: item.n, title: item.title } : item)) };
  } catch {
    return null;
  }
}

/** Library cases plus candidates still worth counting: waiting for or blocked from replay, or recorded as product defects. Cases that failed replay are ours to fix, not saved work. */
export function savedCases(projectId: string): CaseLike[] {
  const saved: CaseLike[] = [...(projects.cases(projectId) as CaseLike[])];
  const listUnpublishedFn = candidatePublication.listUnpublished as (opts: JsonRecord) => Array<{
    candidate_id: string;
    case_id: string;
    candidate_status?: string;
  }>;
  for (const row of listUnpublishedFn({ projectIds: [projectId] })) {
    let caseObj: CaseLike | null = null;
    try {
      caseObj = (candidatePublication.getCandidateCase(row.candidate_id, row.case_id) as { case_obj?: CaseLike }).case_obj ?? null;
    } catch { continue; }
    if (!caseObj) continue;
    const recRes = asRecord(caseObj.extensions?.recording_result) ? caseObj.extensions.recording_result : null;
    const defect = recRes?.status === 'Fail';
    if (row.candidate_status === 'pending' || row.candidate_status === 'blocked' || defect) saved.push(caseObj);
  }
  return saved.filter((item) => Boolean(item?.title));
}

/** Saved cases that test the product rather than signing in. */
export function businessCaseCount(projectId: string): number {
  if (!projectId) return 0;
  const auth = projects.auth(projectId) as { ui_case?: string } | null;
  const staged = candidatePublication.findStagedLogin(projectId, 'ui') as { case_id?: string } | null;
  const loginIds = new Set([auth?.ui_case, staged?.case_id].filter((x): x is string => Boolean(x)));
  return savedCases(projectId).filter((item) => !loginIds.has(String(item.id ?? '')) && !item.as_login).length;
}

export function extractFrameHintKey(step: unknown): string {
  if (!asRecord(step)) return '';
  if (typeof step.frame_url === 'string' && step.frame_url.trim()) {
    return observedTestIds.routeKey(step.frame_url.trim());
  }
  const locs = Array.isArray(step.locators) ? step.locators : [];
  for (const loc of locs) {
    if (!asRecord(loc)) continue;
    if (typeof loc.frame_url === 'string' && loc.frame_url.trim()) {
      return observedTestIds.routeKey(loc.frame_url.trim());
    }
    const val = String(loc.value || '');
    const m = val.match(/(?:@src|\[src[*^$]?)\s*(?:=|,)\s*['"]([^'"]+)['"]/i);
    if (m?.[1]) return observedTestIds.routeKey(m[1].trim());
  }
  const first = locs[0];
  return asRecord(first) && first.value ? String(first.value) : '';
}

export function caseFrameKeys(item: unknown): string[] {
  const keys: string[] = [];
  const push = (k: string) => { if (k && !keys.includes(k)) keys.push(k); };
  const obj = asRecord(item) ? item : null;
  for (const step of Array.isArray(obj?.actions) ? obj.actions : []) {
    if (!asRecord(step)) continue;
    if (step.action === 'frame_enter') push(extractFrameHintKey(step));
    if (Array.isArray(step.context)) {
      for (const seg of step.context) {
        if (asRecord(seg) && seg.kind === 'frame') push(extractFrameHintKey(seg));
      }
    }
  }
  for (const step of Array.isArray(obj?.assertions) ? obj.assertions : []) {
    if (!asRecord(step)) continue;
    if (Array.isArray(step.context)) {
      for (const seg of step.context) {
        if (asRecord(seg) && seg.kind === 'frame') push(extractFrameHintKey(seg));
      }
    }
  }
  return keys;
}

/** Frame keys one recorded step carries: the frame it enters, or the frames its target sits in. */
export function stepFrameKeys(step: unknown): string[] {
  const keys: string[] = [];
  if (!asRecord(step)) return keys;
  if (step.action === 'frame_enter') keys.push(extractFrameHintKey(step));
  for (const seg of Array.isArray(step.context) ? step.context : []) {
    if (asRecord(seg) && seg.kind === 'frame') keys.push(extractFrameHintKey(seg));
  }
  return keys.filter(Boolean);
}

/** Whether the steps open the sub-frame themselves: a click comes before the first step that touches it. */
export function navigatesIntoFrame(actions: unknown, frameKey: string): boolean {
  const list = (Array.isArray(actions) ? actions : []).filter(asRecord);
  const at = list.findIndex((step) => stepFrameKeys(step).includes(frameKey));
  return list.slice(0, at === -1 ? list.length : at).some((step) => PATH_NAV_ACTIONS.has(String(step.action ?? '')));
}

/** Every action a saved case replays from its start page, stage by stage, without the checks. */
export function replayedActions(payload: unknown): JsonRecord[] {
  const obj = asRecord(payload) ? payload : {};
  const auto = asRecord(obj.automation) ? obj.automation : null;
  const stages = Array.isArray(auto?.setup_cases) ? auto.setup_cases : [];
  const out: JsonRecord[] = [];
  // The first setup flow opens its own page; preserve that navigation when flattening its actions.
  const firstStage = asRecord(stages[0]) ? stages[0] : null;
  const firstAuto = asRecord(firstStage?.automation) ? firstStage.automation : null;
  const setupStart = typeof firstAuto?.start_url === 'string' ? firstAuto.start_url : '';
  if (setupStart && setupStart !== obj.start_url) out.push({ action: 'goto', url: setupStart });
  const flows = [
    ...stages.map((stage) => {
      const s = asRecord(stage) ? stage : null;
      const a = asRecord(s?.automation) ? s.automation : null;
      return a?.actions;
    }),
    obj.actions,
  ];
  for (const flow of flows) {
    const steps = (Array.isArray(flow) ? flow : []).filter((step): step is JsonRecord => asRecord(step) && !Object.hasOwn(step, 'assertion'));
    if (!steps.length) continue;
    // Replay leaves every frame between two flows, so each flow starts in the top document.
    if (out.some((step) => step.action === 'frame_enter')) out.push({ action: 'frame_exit', to: 'top' });
    out.push(...steps);
  }
  return structuredClone(out);
}

/**
 * The steps of the case saved last that opened a sub-frame. A case recorded right after it starts inside that frame while
 * the URL stays the same, so nothing but those steps leads there: its replay has to repeat them first.
 */
export function frameLeadIn(actions: unknown, frameKey: string): JsonRecord[] {
  const list = (Array.isArray(actions) ? actions : []).filter(asRecord);
  const at = frameKey ? list.findIndex((step) => step.action === 'frame_enter' && extractFrameHintKey(step) === frameKey) : -1;
  if (at <= 0) return [];
  const lead = list.slice(0, at);
  while (lead.length && ['frame_enter', 'frame_exit'].includes(String(lead.at(-1)?.action ?? ''))) {
    lead.pop();
  }
  if (!lead.some((step) => PATH_NAV_ACTIONS.has(String(step.action ?? '')))) return [];
  // Values minted per run belong to the data chain, not to the way into a page.
  if (JSON.stringify(lead).includes('{{')) return [];
  if (lead.some((step) => step.action === 'frame_enter')) lead.push({ action: 'frame_exit', to: 'top' });
  return structuredClone(lead);
}

/** A case that only navigates (clicks, no input) to another route or sub-frame/multi-tab shell page: later cases replay it as their path. */
export function isPathCase(
  item: unknown,
  startUrl: string,
  landedUrl: string,
  activePath: { via_frame?: boolean; frame_key?: string } | null = null,
): boolean {
  const obj = asRecord(item) ? item : null;
  if (!startUrl || !landedUrl || obj?.as_login) return false;
  const actions = Array.isArray(obj?.actions) ? obj.actions.filter(asRecord) : [];
  if (!actions.some((step) => PATH_NAV_ACTIONS.has(String(step.action ?? '')))) return false;
  if (actions.some((step) => PATH_INPUT_ACTIONS.has(String(step.action ?? '')))) return false;
  if (observedTestIds.routeKey(landedUrl) !== observedTestIds.routeKey(startUrl)) return true;
  const title = String(obj?.title || '').trim();
  const isNavTitle = /^(?:进入|打开|切换|访问)/.test(title);
  const frameKeys = caseFrameKeys(item);
  if (!frameKeys.length) return isNavTitle;
  const targetFrameKey = frameKeys.at(-1) ?? '';
  // Clicks inside a sub-frame that was already open lead nowhere new: only a title that says so makes them a path.
  if (!navigatesIntoFrame(actions, targetFrameKey)) return isNavTitle;
  if (!activePath?.via_frame) return true;
  if (activePath.frame_key && activePath.frame_key !== targetFrameKey) return true;
  return isNavTitle;
}

export function navigationPathsFile(projectId: string): string {
  return join(projects.projectPath(projectId), 'analysis', 'navigation-paths.json');
}

export function readRawNavigationPaths(projectId: string): JsonRecord[] {
  if (!projectId) return [];
  const file = navigationPathsFile(projectId);
  if (!isFile(file)) return [];
  try {
    const data: unknown = readJson(file);
    return asRecord(data) && Array.isArray(data.paths) ? data.paths.filter(asRecord) : [];
  } catch {
    return [];
  }
}

export function saveProjectNavigationPath(projectId: string, entry: unknown): void {
  if (!projectId || !asRecord(entry) || !entry.case_id || !entry.route) return;
  try {
    const file = navigationPathsFile(projectId);
    const existing = readRawNavigationPaths(projectId);
    const viaFrame = Boolean(entry.via_frame);
    const frameKey = viaFrame ? String(entry.frame_key || '').trim() : '';
    const dedupKey = `${String(entry.route)}::${viaFrame ? `frame:${frameKey}` : 'route'}`;
    const record: JsonRecord = {
      case_id: String(entry.case_id),
      title: String(entry.title || '').slice(0, 80),
      start_route: String(entry.start_route || ''),
      route: String(entry.route),
      via_frame: viaFrame,
      frame_key: frameKey,
      prerequisites: Array.isArray(entry.prerequisites) ? structuredClone(entry.prerequisites) : [],
      updated_at: database.now(),
    };
    const filtered = existing.filter((it) => {
      const itVia = Boolean(it.via_frame);
      const itFk = itVia ? String(it.frame_key || '').trim() : '';
      const k = `${String(it.route ?? '')}::${itVia ? `frame:${itFk}` : 'route'}`;
      return k !== dedupKey && it.case_id !== record.case_id;
    });
    filtered.push(record);
    writeJson(file, { version: 1, project_id: projectId, paths: filtered.slice(-64) });
  } catch { /* navigation path persistence is best-effort */ }
}

export function listProjectNavigationPaths(projectId: string): JsonRecord[] {
  if (!projectId) return [];
  const raw = readRawNavigationPaths(projectId);
  if (!raw.length) return [];
  const activeIds = new Set((projects.cases(projectId) as CaseLike[]).map((c) => c.id));
  return raw
    .filter((it) => activeIds.has(String(it.case_id ?? '')))
    .map((it) => ({
      case_id: it.case_id,
      ...(it.title ? { title: it.title } : {}),
      ...(it.start_route ? { start_route: it.start_route } : {}),
      route: it.route,
      ...(it.via_frame ? { via_frame: true, ...(it.frame_key ? { frame_key: it.frame_key } : {}) } : {}),
    }));
}

export function findHistoricalNavigationPath(
  projectId: string,
  targetRoute: string,
  { viaFrame = false, frameKey = '' }: { viaFrame?: boolean; frameKey?: string } = {},
): JsonRecord | null {
  if (!projectId || !targetRoute) return null;
  const raw = readRawNavigationPaths(projectId);
  if (!raw.length) return null;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const it = raw[i];
    if (!it) continue;
    if (it.route !== targetRoute || Boolean(it.via_frame) !== Boolean(viaFrame)) continue;
    if (viaFrame && frameKey && it.frame_key && it.frame_key !== frameKey) continue;
    const saved = projects.findCase(projectId, String(it.case_id ?? '')) as CaseLike | null;
    if (!saved) continue;
    const stageAutomation = chainStageAutomation(saved, false);
    if (!stageAutomation) continue;
    const savedAuto = saved.extensions?.automation;
    return {
      case_id: saved.id,
      revision: saved.revision,
      content_hash: executionInputs.contentHash(saved),
      automation: stageAutomation,
      route: it.route,
      prerequisites: Array.isArray(savedAuto?.setup_cases)
        ? structuredClone(savedAuto.setup_cases)
        : (Array.isArray(it.prerequisites) ? structuredClone(it.prerequisites) : []),
      ...(viaFrame ? { via_frame: true, frame_key: it.frame_key || frameKey || '' } : {}),
    };
  }
  return null;
}

export function scopeKey(projectId: string, hostId: string, taskId: string): string {
  const session = taskId || (hostId ? resolveBoundTaskSession(hostId) : '');
  return testScope.taskKey(projectId, hostId, session);
}

export function checklistIds(checklist: ChecklistLike | null | undefined): Set<string> | null {
  return checklist
    ? new Set(checklist.items.map((row) => row.done).filter((x): x is string => Boolean(x)))
    : null;
}

export function verificationIds(
  verification: { run_ids?: string[] } | null | undefined,
  checklist: ChecklistLike | null | undefined,
  hostSessionId: string,
  agentId = '',
): string[] {
  const recorded: string[] = checklist?.items.flatMap((row) => row.run_ids ?? []) ?? [];
  // Checklist ticks predate explicit regression runs. Keep the same host and task boundary.
  if (hostSessionId && checklist?.task_id && checklist.items.some((item) => item.done)) {
    const doneIds = checklistIds(checklist);
    const trimmedAgent = agentId.trim();
    const scope = trimmedAgent && trimmedAgent !== 'main'
      ? JSON.stringify(['dsh', hostSessionId, trimmedAgent])
      : JSON.stringify(['dsh', hostSessionId]);
    const params = [
      scope,
      checklist.project_id ?? '',
      checklist.task_id,
      JSON.stringify(doneIds ? [...doneIds] : []),
    ];
    const replays = database.withConnection((conn: { prepare(sql: string): { all(...args: unknown[]): unknown[] } }) =>
      conn.prepare(
        `SELECT r.id FROM execution_requests e JOIN runs r ON r.id = e.run_id
         WHERE e.scope = ? AND r.project_id = ? AND r.session_id = ? AND r.family = 'replay'
           AND r.status IN ('Pass','Fail','Blocked') AND r.delete_requested = 0
           AND EXISTS (SELECT 1 FROM results x WHERE x.run_id = r.id AND x.prerequisite = 0
             AND x.case_id IN (SELECT value FROM json_each(?)))`,
      ).all(...params),
    ) as Array<{ id?: string }>;
    for (const row of replays) {
      if (row.id) recorded.push(row.id);
    }
  }
  return [...new Set([...(verification?.run_ids ?? []), ...recorded])];
}

export const scopeLine = (item: ChecklistItemLike): string => `${String(item.n ?? '')}. ${String(item.title ?? '')}`;
export const _finishing = new Set<string>();

/**
 * A session that stops before report.build (the model was interrupted, the host was closed) leaves its saved cases unverified.
 * Once its browser has idled out and no call has come back within the grace period, verify them and write the report,
 * so what was saved reaches the case library anyway.
 */
export async function finishAbandonedSession(browserSession: string): Promise<void> {
  let projectId = '';
  try {
    const left = browserDraft.readDraft(browserSession) as unknown as DraftStateLike | null;
    projectId = String(left?.project_id || '');
    // Cases replayed at save time are already in the library; what such a session still owes is the report.
    const owed = (left?.unreported ?? 0) > 0 || (projectId && candidatePublication.listPendingStaged(projectId).length > 0);
    if (!projectId || !left || _finishing.has(projectId) || !owed) return;
    _finishing.add(projectId);
    const checklist = testScope.readScope(scopeKey(projectId, left.host_session_id ?? '', left.task_session_id ?? '')) as ChecklistLike | null;
    const verifyFn = caseSubmission.verifyPending as (pid: string, opts: JsonRecord) => Promise<{ run_ids?: string[]; published_ids?: string[] } | null>;
    const verification = await verifyFn(projectId, { caseIds: checklistIds(checklist), headed: null, waitSeconds: 300, allowInProcessFallback: true });
    const forProjectFn = taskReports.forProject as (pid: string, opts: JsonRecord) => Promise<unknown>;
    await forProjectFn(projectId, {
      requirement: null,
      deliveryDir: null,
      verificationRunIds: verificationIds(verification, checklist, left.host_session_id ?? '', left.agent_id ?? ''),
      checklist,
      coverageReason: '会话在出报告前中断：系统已自动验证已保存的用例；没测到的部分下次打开同一网址接着测',
      blocker: null,
    });
    browserDraft.markReported(browserSession);
    runtimeLog.info('server', 'session.auto_finished', { project_id: projectId, meta: { published: verification?.published_ids?.length ?? 0 } });
  } catch (error: unknown) {
    runtimeLog.warn('server', 'session.auto_finish_failed', { project_id: projectId, err: errMessage(error).slice(0, 200) });
  } finally {
    _finishing.delete(projectId);
  }
}

export const _crudBounced = new Set<string>();
export const _zeroBounced = new Set<string>();

export async function computeDshStepStatus(
  hostSessionId: string,
  projectId: string,
  browserSession: string,
  agentId = '',
): Promise<JsonRecord | null> {
  if (!hostSessionId) return null;
  try {
    const ctx = (await hostContextMod.read('dsh', hostSessionId, { agentId })) as {
      summary?: JsonRecord;
      binding?: { project_id?: string; task_session_id?: string };
    } | null;
    const sum = ctx?.summary || {};
    const effectiveProjectId = projectId || ctx?.binding?.project_id || '';
    const taskSessionId = ctx?.binding?.task_session_id || '';
    const designCases = Number(sum.design_cases ?? 0);
    const stagedCases = Number(sum.staged_cases ?? 0);
    let unplannedRoute = '';
    let activeDraft = (browserSession ? browserDraft.readDraft(browserSession) : null) as DraftStateLike | null;
    if (!activeDraft || (!activeDraft.last_url && !activeDraft.start_url)) {
      const findDraftFn = browserDraft.findDraftForHostSession as (hostSid: string, opts: JsonRecord) => DraftStateLike | null;
      activeDraft = findDraftFn(hostSessionId, {
        taskSessionId,
        projectId: effectiveProjectId,
        ...(agentId ? { agentId, agent_id: agentId } : {}),
      }) || activeDraft;
    }
    if (effectiveProjectId && designCases > 0) {
      const currentUrl = activeDraft?.last_url || activeDraft?.start_url || '';
      const currentPathname = planMod.normalizeRoutePath(currentUrl);
      if (currentPathname) {
        const plannedRoutesFn = planMod.plannedRoutes as (pid: string, opts?: JsonRecord) => string[];
        const recordPlannedRouteFn = planMod.recordPlannedRoute as (pid: string, route: string, opts?: JsonRecord) => void;
        const planned = plannedRoutesFn(effectiveProjectId, { session: taskSessionId });
        if (planned.length === 0) {
          recordPlannedRouteFn(effectiveProjectId, currentPathname, { session: taskSessionId });
        } else if (!planned.includes(currentPathname) && pageScope.isVerticalSubRoute(planned[0], currentUrl)) {
          unplannedRoute = currentPathname;
        }
      }
    }
    const lastStep = Array.isArray(activeDraft?.steps) ? activeDraft.steps.at(-1) : undefined;
    const draftHasAssertion = Boolean(
      !unplannedRoute
      && Array.isArray(activeDraft?.steps)
      && activeDraft.steps.length >= 2
      && asRecord(lastStep)
      && Object.hasOwn(lastStep, 'assertion'),
    );
    const lastStepRecResult = asRecord(lastStep) && asRecord(lastStep.recording_result) ? lastStep.recording_result : null;
    const assertFailed = draftHasAssertion && lastStepRecResult?.passed === false;
    const requiredNext = designCases > 0
      ? '当前单条用例已完成断言：严格遵循“执行一条用例就保存一次”，禁止继续操作下一条！请立即调 autoskill_task(operation="case.submit", request_id="...", payload={title:"...", plan:"TC-..."}) 冷启验真保存到用例库（确认 published_ids 非空、用例库条数增加后再测下一条）'
      : '当前单条用例已完成断言：请立即调 autoskill_task(operation="case.submit", request_id="...", payload={title:"...", steps:["1. ..."], expected:["1. ..."]}) 保存本条用例后再测下一条';
    const scope = projectScope(scopeKey(effectiveProjectId, hostSessionId, taskSessionId));
    const toFiniteCount = (value: unknown): number => {
      const n = Number(value ?? 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const publishedCases = toFiniteCount(sum.published_cases);
    const scopeDone = toFiniteCount(scope?.done);
    const verifiedCount = toFiniteCount(sum.verified ?? scope?.verified);
    let sqliteDesignCases = 0;
    if (designCases === 0 && effectiveProjectId) {
      try {
        const dpRow = database.one(
          "SELECT state_json FROM task_lifecycles WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1",
          [effectiveProjectId],
        ) as { state_json?: unknown } | null;
        if (typeof dpRow?.state_json === 'string' && dpRow.state_json.trim()) {
          const parsed: unknown = JSON.parse(dpRow.state_json);
          const parsedRec = asRecord(parsed) ? parsed : null;
          const designRec = parsedRec && asRecord(parsedRec.design) ? parsedRec.design : null;
          const cases = designRec?.cases;
          if (Array.isArray(cases)) sqliteDesignCases = cases.length;
        }
      } catch { /* ignore */ }
    }
    const effectiveDesignCases = toFiniteCount(designCases) || sqliteDesignCases;
    const effectiveExecutedCases = Math.max(toFiniteCount(sum.executed_cases), verifiedCount, scopeDone);
    const unscannedEntries = toFiniteCount(sum.unscanned_entries);
    const frontierRemaining = toFiniteCount(sum.frontier_remaining);
    const unverifiedFrozenCases = toFiniteCount(sum.unverified_frozen_cases);
    const baseGate = typeof sum.gate === 'string' && sum.gate ? sum.gate : 'READ_ONLY';
    // Cases verified at save time leave nothing staged, yet the session still owes the report that delivers them.
    const reportDue = effectiveDesignCases === 0 && baseGate !== 'BLOCKED' ? Number(activeDraft?.unreported ?? 0) : 0;
    const activeRoute = activeDraft?.last_url ? observedTestIds.routeKey(activeDraft.last_url) : '';
    const draftSteps = Array.isArray(activeDraft?.steps) ? activeDraft.steps.filter(asRecord) : [];
    // Navigated to another page (or sub-frame tab) by clicks only, and no saved path leads there yet.
    const draftFrameKeys = caseFrameKeys({ actions: draftSteps });
    const activeFrameKey = draftFrameKeys.at(-1) || '';
    const pathHint = Boolean(
      activeRoute && activeDraft?.start_url
      && draftSteps.some((step) => PATH_NAV_ACTIONS.has(String(step.action ?? '')))
      && !draftSteps.some((step) => PATH_INPUT_ACTIONS.has(String(step.action ?? '')))
      && (
        (activeRoute !== observedTestIds.routeKey(activeDraft.start_url) && activeDraft.path?.route !== activeRoute)
        || (activeRoute === observedTestIds.routeKey(activeDraft.start_url) && activeFrameKey && activeDraft.path?.frame_key !== activeFrameKey
          && navigatesIntoFrame(draftSteps, activeFrameKey))
      ),
    );
    // A check already passed and more was done after it: that earlier case is still unsaved.
    const firstPass = draftSteps.findIndex((step) => {
      const rr = asRecord(step.recording_result) ? step.recording_result : null;
      return Object.hasOwn(step, 'assertion') && rr?.passed === true;
    });
    const unsavedAfterPass = firstPass >= 0 && draftSteps.slice(firstPass + 1).some((step) => ['click', 'fill', 'press', 'select'].includes(String(step.action ?? '')));
    return {
      project_id: effectiveProjectId,
      design_cases: effectiveDesignCases,
      executed_cases: effectiveExecutedCases,
      published_cases: publishedCases,
      staged_cases: stagedCases,
      // A registered checklist is the scope of the task; without one the pages themselves say what is left.
      ...(scope ? { scope } : {}),
      ...(!scope && effectiveProjectId && (stagedCases > 0 || publishedCases > 0) ? {
        crud_gaps: crudApplies(effectiveProjectId, activeRoute) ? projectCrud(effectiveProjectId).gaps.slice(0, 3) : [],
        page_gaps: projectPageGaps(
          effectiveProjectId,
          resolveBoundTaskSession(hostSessionId, taskSessionId, browserSession || '', effectiveProjectId),
          activeDraft?.last_url || activeDraft?.start_url || '',
        ).slice(0, 2),
      } : {}),
      ...(effectiveProjectId ? { business_cases: businessCaseCount(effectiveProjectId) } : {}),
      ...(activeDraft?.path ? { path: { case_id: activeDraft.path.case_id, route: activeDraft.path.route } } : {}),
      ...(pathHint ? { path_hint: true } : {}),
      ...(unsavedAfterPass ? { unsaved_after_pass: true } : {}),
      unverified_writes: Number(sum.unverified_writes ?? 0),
      unscanned_entries: unscannedEntries,
      frontier_remaining: frontierRemaining,
      unverified_frozen_cases: unverifiedFrozenCases,
      gate: reportDue > 0 && baseGate !== 'PENDING_VERIFY' ? 'PENDING_REPORT' : baseGate,
      can_stop: Boolean(
        sum.can_stop
        && !unplannedRoute
        && reportDue === 0
        && unscannedEntries === 0
        && frontierRemaining === 0
        && unverifiedFrozenCases === 0
      ),
      ...(reportDue > 0 ? { report_due: reportDue } : {}),
      browser_open: browserSession ? agent.controllerPid(browserSession) !== null : false,
      ...(draftHasAssertion && !assertFailed ? { required_next: requiredNext } : {}),
      ...(assertFailed ? { assert_failed: true } : {}),
      ...(unplannedRoute
        ? {
          unplanned_route: unplannedRoute,
          unplanned_route_scope: 'vertical_subpage_only',
          unplanned_route_hint: buildUnplannedRouteHint(unplannedRoute),
        }
        : {}),
    };
  } catch {
    return null;
  }
}
