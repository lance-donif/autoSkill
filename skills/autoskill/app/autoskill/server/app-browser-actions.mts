import { textOrEmpty } from '../core/text.mts';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import * as browserConfig from '../browser-config.mts';
import * as browserDraft from '../browser-draft.mts';
import * as caseSubmission from '../case-submission.mts';
import { AT_REF_RE, BARE_REF_RE, isNestedRef, splitChainedShadowTarget } from '../core/target-semantics.mts';
import { asRecord, errMessage, type JsonRecord, type LocatorLike } from './app-common.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import * as observedTestIds from '../observed-testids.mts';
import * as projects from '../projects.mts';
import * as agent from '../recorder/agent.mts';
import { recordTurn, turnCommand } from '../recorder/turn.mts';
import { AttachedPage } from '../recorder/context.mts';
import { compactDiscoverPayload } from '../recorder/dom-discover.mts';
export { compactDiscoverPayload };
import * as screenshots from '../recorder/screenshots.mts';
import { createRecordingBuiltins, DOM_JS, evaluateAssertion, plainSecretRef, RecordError, resolveTarget, secretValue, sessionName as sessionNameFallback } from '../recorder/session.mts';
import * as ir from '../replay/ir.mts';
import { HttpException, JSONResponse, Response, extractRequestIdentity } from './http.mts';
import * as jev from '../jev.mts';
import { navigationCommands } from '../recorder/navigation.mts';
import * as jevExplore from '../jev-explore.mts';
import { actInFrame, appendNestedFrames, clearedBlockingDialog, countVisibleSnapshotRefs, drainPageFeed, fallbackDomToggleClick, hitCss, leaveGuardedPage, locatorCss, normalizeSnapshotText, observePageChange, pageLevelContains, parseRawSnapshotQuery, pointInFrame, probeCoveredTarget, rawBrowserAuthTransfer, rawBrowserCaptcha, readOpenLayer, sameSnapshotViewUrl, settleNativeDialogs, sliceSnapshotInMemory, snapshotShortHash } from './app-browser-page.mts';
import { MAX_BROWSER_ENV_FAILURES, RAW_LAUNCH_COMMANDS, cancelAbandonTimer, cancelBrowserIdleTimer, clearBrowserMode, computeDshStepStatus, findHistoricalNavigationPath, listProjectNavigationPaths, needsBrowserRestart, projectWantsInsecureTls, rawBrowserDiscover, rawBrowserLaunch, readBrowserMode, resolveOrAutoBindProject, savedCases, touchBrowserIdleTimer, withRawBrowserQueue, writeBrowserMode } from './app-browser-state.mts';
import { MODAL_DISMISS_TEXT_RE, NOTICE_RESET_OPS, PAGE_CHANGE_OPS, PAGE_VIEW_INVALIDATING_OPS, RAW_ALLOWED_COMMANDS, RAW_DENIED, RAW_DENIED_FLAGS, RAW_FIXED_THREE_ARG_OPS, RAW_INTERACTIVE_OPS, RAW_TARGETED_NO_VAL, RAW_TARGETED_WITH_VAL, REF_VALIDATED_WRITE_OPS, autoDistillDiagFindings, browserErrorResponse, buildSavedPrefixes, callKnowledgeSync, executeCaseSubmitHandler, extractRecentNavFromDraft, extractRulesByKind, originOfParts, pageViewBudget, pageViews, parseDiagRecentArg, pause, recentFrameContext, recentNotices, replayRetries, resolveBoundTaskSession, setBoundedMap, setPageView, toAgentSelector } from './app-common.mts';

interface ActionHttpRequest {
  headers: { get(name: string): string | null };
  _res?: { destroyed?: boolean } | null;
}

interface AgentErrorWithMeta extends agent.AgentError {
  autoskillHint?: string;
  autoskillCode?: string;
  autoskillDiagnostics?: JsonRecord;
}

interface DraftMeta extends JsonRecord {
  hostSessionId: string;
  taskSessionId: string;
  projectId: string;
  agentId?: string;
  agent_id?: string;
  bindingId?: string;
  binding_id?: string;
}

interface SubBrowserResult {
  ok: boolean;
  code?: string;
  error?: string;
  raw?: unknown;
  data?: unknown;
  details?: JsonRecord;
}

interface PreparedAction {
  execArgs: string[];
  draftArgs: string[];
  found: { name?: string; mark?: string; locators?: LocatorLike[]; context?: Array<{ kind?: string; frame_url?: string; locators?: Array<{ value?: unknown }> }> } | null;
  foundDest: { locators?: LocatorLike[] } | null;
  framePoint: string;
  frameAct: boolean;
  recordedValue: unknown;
  focusHint: unknown;
  preStartUrl: string;
  tokenValues: JsonRecord | null;
  secretsList: unknown[];
}

function asErrCode(err: unknown): string | undefined {
  return asRecord(err) && typeof err.code === 'string' ? err.code : undefined;
}

function asErrDetails(err: unknown): JsonRecord | undefined {
  return asRecord(err) && asRecord(err.details) ? err.details : undefined;
}

function errText(err: unknown): string {
  return errMessage(err);
}

const isRecord = asRecord;
const EP_BVA_METADATA_FIELDS = [
  'ep_bva_keys', 'ep_bva_slots', 'covered_slots', 'control_id', 'slot_kind', 'slot_sample', 'ep_bva_bindings', 'covered_ep_bva',
] as const;

export function rawScreenshotArgs(args: string[]): string[] {
  if (args[0] !== 'screenshot') return args;
  if (args.length > 2 && args.slice(1, 3).every((item: string) => /^-?\d+(?:\.\d+)?$/.test(item))) {
    throw new Error('screenshot 不接受坐标裁剪；看页面用 ["snapshot"]，验证码用 ["captcha", "auto", "<输入框@ref>"]，截图留证用 ["screenshot", "<路径>"]');
  }
  const [opts, pos] = screenshots.arguments(args.slice(1));
  const [sel] = screenshots.target(pos);
  if (sel && opts.some((o) => o === '--full' || o === '-f')) throw new Error('整页截图不能同时指定元素选择器');
  if (sel && opts.includes('--annotate')) throw new Error('元素截图不支持同时使用 --annotate；标注截图请省略元素选择器');
  if (sel?.startsWith('css=')) {
    const stripped = sel.slice(4).trim();
    if (!stripped) throw new Error('截图需要非空元素选择器');
    if (pos.length === 1 && screenshots.target([stripped])[0] === null) {
      throw new Error('此选择器类似文件名，请显式提供截图输出路径');
    }
    const idx = args.indexOf(sel);
    return [...args.slice(0, idx), stripped, ...args.slice(idx + 1)];
  }
  return args;
}

export function parseBrowserRawRequest(body: unknown, request: ActionHttpRequest): [string[], string, string | null, boolean | null, boolean, string | null, number] {
  const isTrusted = request.headers.get('x-autoskill-bridge') === '1' || request.headers.get('x-autoskill-host') === 'dsh';
  if (!isTrusted || request.headers.get('origin')) {
    throw new HttpException(403, '只接受本地受信任宿主或命令行的请求');
  }
  if (!isRecord(body)) throw new Error('请求体必须是 JSON 对象');
  const rawArgs = body.args;
  if (!Array.isArray(rawArgs) || !rawArgs.length || !rawArgs.every((a): a is string => typeof a === 'string') || !rawArgs[0]) {
    throw new Error('args 必须是非空字符串数组');
  }
  let args: string[] = rawArgs;
  args = rawScreenshotArgs(args);
  const rawInsecure = body.insecure_tls ?? false;
  if (typeof rawInsecure !== 'boolean') throw new Error('insecure_tls 必须是布尔值');
  let insecureTls = rawInsecure;
  if (args.includes('--ignore-https-errors')) {
    insecureTls = true;
    args = args.filter((a: string) => a !== '--ignore-https-errors');
    if (!args.length || !args[0]) throw new Error('args 必须是非空字符串数组');
  }
  if (RAW_DENIED.has(args[0] ?? '') || args.some((a: string) => RAW_DENIED_FLAGS.has(a.split('=', 1)[0] ?? ''))) {
    throw new RecordError(`不允许通过 raw 接口执行 ${args[0]} 或受限参数`, { code: 'validation_error' });
  }
  if (!RAW_ALLOWED_COMMANDS.has(args[0] ?? '')) {
    throw new RecordError(`不支持的浏览器命令：${args[0]}`, { code: 'validation_error' });
  }
  if (isInlineAssertCommand(args)) {
    parseInlineAssertArgs(args);
  } else {
    validateInteractiveActionArgs(args);
  }
  const rawSession = body.session;
  let browserSession;
  if (rawSession === null || rawSession === undefined) browserSession = sessionNameFallback();
  else if (typeof rawSession === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rawSession)) browserSession = rawSession;
  else {
    throw new Error('session 名称无效');
  }
  const stdinText = body.stdin ?? null;
  if (stdinText !== null && typeof stdinText !== 'string') throw new Error('stdin 必须是字符串');
  if (args[0] === 'eval' && args.length === 1 && typeof stdinText === 'string' && stdinText.trim()) {
    args = ['eval', '--stdin'];
  }
  const headed = body.headed ?? null;
  if (headed !== null && typeof headed !== 'boolean') throw new Error('headed 必须是布尔值');
  const rawProjectId = body.project_id ?? null;
  if (rawProjectId !== null && (typeof rawProjectId !== 'string' || !rawProjectId.trim())) {
    throw new Error('project_id 必须是非空字符串');
  }
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : null;
  const rawTimeout = body.timeout ?? 60.0;
  if (typeof rawTimeout === 'boolean' || typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
    throw new Error('timeout 必须是正数');
  }
  return [args, browserSession, stdinText, headed, insecureTls, projectId, Math.min(120.0, rawTimeout)];
}

export async function validateRawScreenshotTarget(browserSession: string, args: string[], { launch, timeout }: { launch: JsonRecord | null; timeout: number }): Promise<void> {
  if (args[0] !== 'screenshot') return;
  const [, positional] = screenshots.arguments(args.slice(1));
  const [selector] = screenshots.target(positional);
  if (!selector || selector.startsWith('@')) return;
  const match: unknown = await agent.callAsync(browserSession, ['get', 'count', selector], { ...(launch ? { launch } : {}), timeout } as unknown as Parameters<typeof agent.callAsync>[2]);
  const count = isRecord(match) ? match.count : null;
  if (count === 0) throw new agent.AgentError('截图目标不存在，请重新定位');
  if (count !== 1) throw new agent.AgentError('截图目标需唯一匹配，请缩小选择范围');
}

export async function readCurrentBrowserUrl(browserSession: string): Promise<string> {
  try {
    const cur: unknown = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 5 });
    const raw = isRecord(cur) ? cur.url : cur;
    const url = typeof raw === 'string' ? raw.trim() : '';
    return url && url !== 'about:blank' && !url.startsWith('chrome-error:') ? url : '';
  } catch {
    return '';
  }
}

export async function collectRawObserved(browserSession: string, projectId: string | null | undefined, result: unknown, draftMeta: Partial<DraftMeta> = {}): Promise<void> {
  if (!projectId || !isRecord(result)) return;
  try {
    let pageUrl = typeof result.url === 'string' && result.url ? result.url : '';
    if (!pageUrl) pageUrl = (await readCurrentBrowserUrl(browserSession)) || '/';
    const obsSession = resolveBoundTaskSession(
      draftMeta?.hostSessionId || '',
      draftMeta?.taskSessionId || '',
      browserSession,
      projectId,
    );
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], {
      stdinText: observedTestIds.COLLECT_TESTIDS_JS,
      check: false,
      timeout: 2,
    }).catch(() => null);
    const { testids, globalNavNames, sameOriginLinks } = observedTestIds.parseObservedEvalResult(asRecord(out) ? out.result : undefined);
    if (sameOriginLinks.length) {
      const cleanSelf = /^https?:\/\//i.test(pageUrl) ? [pageUrl] : [];
      inventoryMod.recordDiscoveredEntries(projectId, [...cleanSelf, ...sameOriginLinks] as unknown as never[]);
    }
    if (isRecord(result.refs)) {
      const taggedRefs = observedTestIds.tagGlobalNavRefs(result.refs, globalNavNames);
      observedTestIds.recordObservedControls(projectId, pageUrl, taggedRefs, (obsSession ? { session: obsSession } : {}) as unknown as { session?: null });
    }
    if (testids.length) {
      observedTestIds.recordObservedTestIds(projectId, pageUrl, testids, (obsSession ? { session: obsSession } : {}) as unknown as { session?: null });
    }
  } catch {
    // Passive DOM control/testid collection must never fail browser raw commands.
  }
}

export function handleDraftCommand(browserSession: string, args: string[]): JsonRecord {
  const sub = String(args[1] || 'show').trim().toLowerCase();
  if (sub === 'clear' || sub === 'reset') {
    browserDraft.clearDraft(browserSession, { keepContext: true });
    return { ok: true, data: { cleared: true, session: browserSession }, draft_steps: 0 };
  }
  if (sub === 'show') {
    const draft = browserDraft.readDraft(browserSession);
    return {
      ok: true,
      data: {
        session: browserSession,
        start_url: draft.start_url,
        last_url: draft.last_url,
        project_id: draft.project_id,
        actions: draft.actions,
        step_count: draft.step_count,
      },
      ...(draft.step_count > 0 ? { draft_steps: draft.step_count } : {}),
    };
  }
  throw new Error('draft 命令仅支持 ["draft", "clear"] 或 ["draft", "show"]');
}

export function isCheckboxTargetToken(token: unknown): boolean {
  const trimmed = textOrEmpty(token).trim();
  if (!trimmed) return true;
  return (
    AT_REF_RE.test(trimmed) || BARE_REF_RE.test(trimmed)
    || /^(?:css|xpath|text|testid|label|placeholder|id|role)=/i.test(trimmed)
    || /^[#.[]/.test(trimmed)
  );
}

export function isInlineAssertCommand(args: string[]): boolean {
  if (args[0] === 'assert') return true;
  if (args[0] !== 'check') return false;
  if (Object.hasOwn(ir.ASSERTIONS, args[1] ?? '')) return true;
  if (args.length < 2 || isCheckboxTargetToken(args[1])) return false;
  return args.length !== 2;
}

export function assertValidRawTarget(op: string, rawTarget: unknown): string {
  const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (!trimmed) {
    throw new RecordError(`${op} 命令的目标不能为空；请传入快照中的 @编号 或选择器`, { code: 'validation_error' });
  }
  if (BARE_REF_RE.test(trimmed)) {
    throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`, { code: 'validation_error' });
  }
  return trimmed;
}

export function validateInteractiveActionArgs(args: string[]): void {
  const op = args[0] ?? '';
  if (
    op === 'inspect_dialog'
    || op === 'inspect_dialogs'
    || op === 'inspect_tab'
    || op === 'inspect_tabs'
    || op === 'inspect_menu'
    || op === 'inspect_menus'
  ) {
    if (args.length > 2) {
      throw new RecordError(
        `${op} 命令最多接受一个目标选择器参数（收到 ${JSON.stringify(args.slice(1))}）`,
        { code: 'validation_error' },
      );
    }
    if (args.length === 2 && !(args[1] ?? '').trim()) {
      throw new RecordError(`${op} 命令的可选选择器参数不能为空`, { code: 'validation_error' });
    }
    return;
  }
  if (RAW_TARGETED_NO_VAL.has(op)) {
    if (args.length < 2) throw new RecordError(`${op} 命令需要目标选择器或 @编号`, { code: 'validation_error' });
    assertValidRawTarget(op, args[1]);
    if (args.length > 2) {
      throw new RecordError(
        `${op} 命令不支持额外参数（收到 ${JSON.stringify(args.slice(2))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (RAW_FIXED_THREE_ARG_OPS.has(op)) {
    if (args.length < 3) throw new RecordError(`${op} 命令需要目标与输入内容`, { code: 'validation_error' });
    assertValidRawTarget(op, args[1]);
    if (args.length > 3) {
      throw new RecordError(
        `${op} 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'select' || op === 'upload') {
    if (args.length < 3) {
      throw new RecordError(
        op === 'upload' ? 'upload 命令需要目标与文件路径' : 'select 命令需要目标与选项值',
        { code: 'validation_error' },
      );
    }
    assertValidRawTarget(op, args[1]);
    return;
  }
  if (op === 'drag') {
    if (args.length < 3) throw new RecordError('drag 命令需要源目标与终点目标', { code: 'validation_error' });
    assertValidRawTarget('drag', args[1]);
    assertValidRawTarget('drag', args[2]);
    if (args.length > 3) {
      throw new RecordError(
        `drag 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'press') {
    if (args.length < 2) throw new RecordError('press 命令需要按键名，例如 Enter', { code: 'validation_error' });
    if (args.length > 3) {
      throw new RecordError(
        `press 命令不支持额外参数（收到 ${JSON.stringify(args.slice(3))}），超时请通过顶层 timeout 字段设置`,
        { code: 'validation_error' },
      );
    }
    if (args.length === 3) {
      assertValidRawTarget('press', args[1]);
      if (!(args[2] ?? '').trim()) throw new RecordError('press 命令需要非空按键名，例如 Enter', { code: 'validation_error' });
      return;
    }
    const key = (args[1] ?? '').trim();
    if (!key) throw new RecordError('press 命令需要非空按键名，例如 Enter', { code: 'validation_error' });
    if (key.startsWith('@') || BARE_REF_RE.test(key)) {
      throw new RecordError(
        'press 命令缺少按键名，格式为 ["press", "Enter"] 或 ["press", "@e12", "Enter"]',
        { code: 'validation_error' },
      );
    }
    return;
  }
  if (op === 'dialog') {
    const response = String(args[1] || '').toLowerCase();
    if (!['accept', 'dismiss', 'status'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字]、dismiss 或 status', { code: 'validation_error' });
    }
    return;
  }
  if (op === 'wait' && args.length >= 2 && args[1] !== 'ai' && !['--load', '--url', '--text'].includes(args[1] ?? '') && !/^\d+$/.test(args[1] ?? '')) {
    assertValidRawTarget('wait', args[1]);
    return;
  }
  if ((op === 'get' || op === 'is') && args.length >= 3 && !['url', 'title', 'cdp-url'].includes(args[1] ?? '')) {
    const trimmed = (args[2] ?? '').trim();
    if (trimmed && BARE_REF_RE.test(trimmed)) {
      throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${trimmed}" 改为 "@${trimmed}"`, { code: 'validation_error' });
    }
  }
}

export function parsePositiveSeconds(raw: unknown, flagName: string, allowZero = false): number {
  const trimmed = textOrEmpty(raw).trim();
  const num = Number(trimmed);
  const valid = trimmed.length > 0 && Number.isFinite(num) && (allowZero ? num >= 0 : num > 0);
  if (!valid) throw new RecordError(`${flagName} 参数必须是${allowZero ? '非负' : '大于 0 的'}秒数`);
  return num;
}

export function parseInlineAssertArgs(args: string[]) {
  const kind = String(args[1] || '').trim();
  const rest = args.slice(2);
  let attribute: string | null = null;
  let optTimeout: number | null = null;
  let optStable: number | null = null;
  let optMode: string | null = null;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i] ?? '';
    if (tok === '--attribute' || tok === '--attr') {
      if (i + 1 >= rest.length) throw new RecordError('--attribute 需要提供属性名');
      attribute = rest[++i] ?? null;
    } else if (tok.startsWith('--attribute=')) {
      attribute = tok.slice('--attribute='.length);
    } else if (tok === '--timeout') {
      optTimeout = parsePositiveSeconds(rest[++i], '--timeout', false);
    } else if (tok.startsWith('--timeout=')) {
      optTimeout = parsePositiveSeconds(tok.slice('--timeout='.length), '--timeout', false);
    } else if (tok === '--stable-for') {
      optStable = parsePositiveSeconds(rest[++i], '--stable-for', true);
    } else if (tok.startsWith('--stable-for=')) {
      optStable = parsePositiveSeconds(tok.slice('--stable-for='.length), '--stable-for', true);
    } else if (tok === '--mode') {
      if (i + 1 >= rest.length) throw new RecordError('--mode 需要提供断言模式');
      optMode = rest[++i] ?? null;
    } else if (tok.startsWith('--mode=')) {
      optMode = tok.slice('--mode='.length);
    } else {
      positional.push(tok);
    }
  }
  let tgt: string | null = positional[0] ?? null;
  let expected: string | null = positional.length > 1 ? (positional[1] ?? null) : null;
  if (kind === 'attribute' && attribute === null && positional.length >= 3) {
    tgt = positional[0] ?? null;
    attribute = positional[1] ?? null;
    expected = positional[2] ?? null;
  }
  const assertDef = Object.hasOwn(ir.ASSERTIONS, kind) ? (ir.ASSERTIONS as Record<string, unknown[]>)[kind] : null;
  const optionalTargetKinds = new Set(['appears', 'disappears', 'persisted', 'transition', 'task_completed']);
  if (assertDef && typeof tgt === 'string' && BARE_REF_RE.test(tgt.trim())) {
    const [needsTarget] = assertDef;
    if (needsTarget || (optionalTargetKinds.has(kind) && tgt.trim())) {
      const bare = tgt.trim();
      throw new RecordError(`元素引用不能省略 @ 前缀：请将 "${bare}" 改为 "@${bare}"`, { code: 'validation_error' });
    }
  }
  return { kind, attribute, tgt, expected, optTimeout, optStable, optMode };
}

// Live values of the builtin tokens a text uses, so recorded literals can be stored back as tokens.
export function builtinTokenValues(text: unknown, builtins: unknown): JsonRecord | null {
  if (!builtins || typeof text !== 'string' || !text.includes('{{')) return null;
  ir.set_variables(builtins);
  const found: JsonRecord = {};
  for (const match of text.matchAll(ir.VARIABLE)) {
    const live = ir.expand(match[0]);
    if (live !== match[0]) found[match[0]] = live;
  }
  return Object.keys(found).length ? found : null;
}

export async function executeRawInlineAssertion(browserSession: string, args: string[], timeout: number, draftMeta: DraftMeta, { recordFailure = false }: { recordFailure?: boolean } = {}): Promise<JsonRecord | JSONResponse> {
  let parsed;
  try {
    parsed = parseInlineAssertArgs(args);
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse(
        { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
        { status_code: 400 },
      );
    }
    throw error;
  }
  let { kind, attribute, tgt, expected, optTimeout, optStable, optMode } = parsed;
  const draft = browserDraft.readDraft(browserSession);
  // A whole iframe has no text of its own: look for the text inside it, which records the frame context and replays through frame_enter.
  let iframeNote = '';
  const refId = typeof tgt === 'string' ? tgt.trim().replace(/^@/, '') : '';
  if (kind === 'contains' && /^e\d+$/.test(refId) && typeof expected === 'string' && expected
    && textOrEmpty(draft.refs?.[refId]?.role).toLowerCase() === 'iframe') {
    iframeNote = `@${refId} 是整块 iframe，已改为在其中查找文字「${expected}」`;
    kind = 'visible';
    tgt = `text=${expected}`;
    expected = null;
  }
  const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
  let projTimeout = 20;
  if (draftMeta.projectId) {
    try { projTimeout = Number(projects.config(draftMeta.projectId).timeout_seconds ?? 20); } catch { projTimeout = 20; }
  }
  const assertTimeout = Math.max(0.2, Math.min(timeout, projTimeout, 5));

  let step;
  let outcome;
  const chainedAssert = typeof tgt === 'string' ? splitChainedShadowTarget(tgt) : null;
  const assertBaseCtx = {
    project_id: draftMeta.projectId || draft.project_id || 'default',
    refs: draft.refs,
    context: draft.context,
    builtins: browserDraft.ensureBuiltins(browserSession, createRecordingBuiltins),
    deep: true,
  };
  const assertCtx = chainedAssert
    ? {
        ...assertBaseCtx,
        context: [
          ...(Array.isArray(draft.context) ? draft.context : []),
          ...chainedAssert.hostSelectors.map((css) => ({ kind: 'shadow', locators: [{ by: 'css', value: css }] })),
        ],
      }
    : assertBaseCtx;
  const assertTarget = chainedAssert ? chainedAssert.leafToken : tgt;
  try {
    ({ step, outcome } = await evaluateAssertion(
      assertCtx as unknown as Parameters<typeof evaluateAssertion>[0],
      kind,
      assertTarget,
      expected,
      attribute,
      {
        browserSession,
        useAsync: true,
        defaultTimeout: optTimeout ?? assertTimeout,
        ...(optTimeout !== null ? { timeoutSeconds: optTimeout } : {}),
        ...(optStable !== null ? { stableForSeconds: optStable } : {}),
        ...(optMode ? { mode: optMode } : {}),
      },
    ));
  } catch (error) {
    if (error instanceof RecordError) {
      return new JSONResponse(
        { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
        { status_code: 400 },
      );
    }
    if (error instanceof agent.AgentError) return browserErrorResponse(error);
    throw error;
  }

  if (outcome.passed) {
    const cleanStep = {
      ...step,
      oracle: { source: 'explicit' },
      recording_result: { passed: true, actual: outcome.actual },
    };
    const updated = browserDraft.appendStep(browserSession, cleanStep, {
      startUrl: preStartUrl,
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins) as unknown as null,
      ...draftMeta,
    });
    const gateInfo = browserDraft.gateOfDraft(updated);
    const activeFrame = updated.active_frames?.at(-1) || step?.context?.findLast?.((seg) => seg?.kind === 'frame') || null;
    const recentFrame = recentFrameContext.get(browserSession) || null;
    const effectivePid = draftMeta.projectId || updated.project_id || '';
    if (effectivePid && (activeFrame || recentFrame)) {
      const curRoute = observedTestIds.routeKey(updated.last_url || updated.start_url || '');
      const firstLoc = asRecord(activeFrame?.locators?.[0]) ? (activeFrame?.locators?.[0] as Record<string, unknown>) : null;
      const frameSelector = String(firstLoc?.value || recentFrame?.frameSelector || '').trim();
      const frameUrlPattern = String(activeFrame?.frame_url || recentFrame?.frameUrlPattern || '').trim();
      const { prefixActions, menuPath } = extractRecentNavFromDraft(updated as unknown as JsonRecord);
      const anchorText = typeof expected === 'string' && expected.trim() ? [expected.trim().slice(0, 60)] : [];
      callKnowledgeSync('distillFrameMap', effectivePid, {
        route: curRoute,
        menuPath: menuPath.length ? menuPath : (recentFrame?.menuPath || []),
        frameSelector,
        frameUrlPattern,
        verifiedAnchors: anchorText,
      }, null);
      const navActions = prefixActions.length ? prefixActions : (recentFrame?.prefixActions || []);
      if (Array.isArray(navActions) && navActions.length) {
        callKnowledgeSync('distillNavPrefix', effectivePid, {
          route: curRoute,
          module: '',
          prefixActions: navActions,
          frameSelector,
          entryUrl: recentFrame?.entryUrl || updated.start_url || '',
        }, null);
      }
    }
    return {
      ok: true,
      data: { passed: true, actual: outcome.actual },
      draft_steps: updated.steps.length,
      ...(iframeNote ? { note: iframeNote } : {}),
      ...(gateInfo.can_stop === false || gateInfo.gate === 'BLOCKED' ? { gate: gateInfo.gate, can_stop: gateInfo.can_stop } : {}),
    };
  }

  const lenient = recordFailure && kind === 'contains' ? await pageLevelContains(browserSession, outcome) : null;
  if (lenient && !lenient.failed) {
    const { context: _frame, ...unscoped } = step;
    const updated = browserDraft.appendStep(browserSession, {
      ...unscoped,
      locators: [{ by: 'css', value: 'body' }],
      oracle: { source: 'explicit' },
      recording_result: { passed: true, actual: lenient.actual },
    }, {
      startUrl: preStartUrl,
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins) as unknown as null,
      ...draftMeta,
    });
    return { ok: true, data: { passed: true, actual: lenient.actual, note: lenient.note }, draft_steps: updated.steps.length };
  }
  let errMsg = `断言未通过（${ir.describe(step)}）：实际为 ${JSON.stringify(outcome.actual)}，期望 ${JSON.stringify(outcome.expected)}`;
  let draftSteps = draft.steps.length;
  // The model found a defect: keep the expectation so the case can be submitted as a failing one and reach the bug list.
  if (recordFailure && (draft.steps.length > 0 || Boolean(draft.design_id))) {
    const updated = browserDraft.appendStep(browserSession, {
      ...step,
      oracle: { source: 'explicit' },
      recording_result: { passed: false, actual: outcome.actual },
    }, {
      isWrite: false,
      tokenValues: builtinTokenValues(typeof expected === 'string' ? expected : '', browserDraft.readDraft(browserSession).builtins) as unknown as null,
      ...draftMeta,
    });
    draftSteps = updated.steps.length;
    errMsg += lenient?.elsewhere
      ? `。页面上别处有「${outcome.expected}」：用 ["snapshot"] 找到那个元素的 @编号 重新断言（会替换本条）。`
      : '。先用 ["snapshot"] 看页面实际显示了什么，按原需求校正定位后重新断言（会替换本条）；确认是产品缺陷（页面行为确实不符合需求）时，调 case.submit 并在 payload 里加 "bug":"实际现象"，本条会进入 Bug 清单。';
  }
  const failRoute = observedTestIds.routeKey(draft.last_url || draft.start_url || '');
  const failPid = draftMeta.projectId || draft.project_id || '';
  const activeFrameUrl = String(
    draft.active_frames?.at(-1)?.frame_url
    || step?.context?.findLast?.((seg) => seg?.kind === 'frame')?.frame_url
    || recentFrameContext.get(browserSession)?.frameUrlPattern
    || '',
  ).trim();
  const actualText = outcome.actual === null || outcome.actual === undefined ? '' : String(outcome.actual).slice(0, 240);
  const knownQuirks = failPid
    ? callKnowledgeSync('queryErrorQuirks', failPid, { route: failRoute, errorCode: 'assertion_failed', target: String(tgt || expected || ''), limit: 2 }, [])
    : [];
  return {
    ok: false,
    code: 'assertion_failed',
    error: errMsg,
    detail: errMsg,
    data: {
      passed: false,
      actual: outcome.actual,
      expected: outcome.expected,
    },
    diagnostics: {
      ...(activeFrameUrl ? { active_frame_url: activeFrameUrl } : {}),
      actual_text: actualText,
    },
    ...(Array.isArray(knownQuirks) && knownQuirks.length ? { known_quirks: knownQuirks } : {}),
    ...(draftSteps > 0 ? { draft_steps: draftSteps } : {}),
    ...(iframeNote ? { note: iframeNote } : {}),
  };
}

export async function prepareInteractiveAction(browserSession: string, args: string[], draft: ReturnType<typeof browserDraft.readDraft>, draftMeta: DraftMeta): Promise<PreparedAction> {
  validateInteractiveActionArgs(args);
  const op = args[0] ?? '';
  const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
  const recCtx = {
    project_id: draftMeta.projectId || draft.project_id || 'default',
    refs: draft.refs,
    context: draft.context,
    secrets: [...(draft.secrets || [])],
    builtins: browserDraft.ensureBuiltins(browserSession, createRecordingBuiltins),
    deep: true,
  } as unknown as Parameters<typeof resolveTarget>[0] & { secrets: unknown[]; builtins: unknown };
  let framePoint = '';
  let frameAct = false;
  let execArgs = [...args];
  let draftArgs = [...args];
  let found: PreparedAction['found'] = null;
  let foundDest: PreparedAction['foundDest'] = null;
  let recordedValue: unknown = null;
  let focusHint: unknown = null;
  let tokenValues: JsonRecord | null = null;

  const hasTarget = RAW_TARGETED_NO_VAL.has(op)
    || RAW_TARGETED_WITH_VAL.has(op)
    || op === 'upload'
    || (op === 'press' && args.length >= 3);
  if (hasTarget) {
    if (RAW_TARGETED_WITH_VAL.has(op) && args.length < 3) throw new Error(`${op} 命令需要目标与输入内容`);
    if (op === 'upload' && args.length < 3) throw new Error('upload 命令需要目标与文件路径');
    if (args.length < 2) throw new Error(`${op} 命令需要目标选择器或 @编号`);
    if (op === 'upload') {
      const resolvedFiles = args.slice(2).map((filePath: string) => {
        if (!ir.is_safe_upload_path(filePath)) throw new Error(`禁止上传敏感路径：${filePath}`);
        const abs = resolve(filePath);
        if (!existsSync(abs)) throw new Error(`上传文件不存在：${abs}`);
        const real = realpathSync(abs);
        if (!ir.is_safe_upload_path(abs) || !ir.is_safe_upload_path(real)) {
          throw new Error(`禁止上传敏感路径：${filePath}`);
        }
        return real;
      });
      execArgs = ['upload', toAgentSelector(args[1] ?? ''), ...resolvedFiles];
      draftArgs = ['upload', args[1] ?? '', ...resolvedFiles];
    } else {
      execArgs[1] = toAgentSelector(args[1] ?? '');
    }
    const chainedTarget = splitChainedShadowTarget(args[1] ?? '');
    const baseCtx = Array.isArray(recCtx.context) ? (recCtx.context as NonNullable<PreparedAction['found']>['context']) : [];
    const targetCtx = chainedTarget
      ? [
          ...(baseCtx ?? []),
          ...chainedTarget.hostSelectors.map((css) => ({ kind: 'shadow', locators: [{ by: 'css', value: css }] })),
        ]
      : (baseCtx ?? []);
    const targetRecCtx = chainedTarget ? ({ ...recCtx, context: targetCtx } as unknown as typeof recCtx) : recCtx;
    const resolveToken = chainedTarget ? chainedTarget.leafToken : (args[1] ?? '');
    found = await resolveTarget(targetRecCtx, resolveToken, true, { browserSession, useAsync: true, preferTop: true }) as unknown as PreparedAction['found'];
    if (chainedTarget && found) {
      found = { ...found, context: [...targetCtx, ...(found.context ?? [])] };
    }
    // A ref read out of a nested iframe is ours, not Playwright's: it cannot be handed over as it is.
    const nestedRef = isNestedRef(draft.refs, args[1]);
    if (nestedRef || !String(args[1]).startsWith('@')) {
      const depth = found?.context?.length ?? 0;
      const hasShadow = Boolean(found?.context?.some((segment) => segment?.kind === 'shadow'));
      const hasFrame = Boolean(found?.context?.some((segment) => segment?.kind === 'frame'));
      const refused = () => new Error(
        hasShadow && !hasFrame
          ? '这个元素在 Shadow DOM 内（非 iframe）：先 ["snapshot"]，再用快照里它的 @编号 或 shadow 宿主链路（host >> target）操作'
          : hasShadow && hasFrame
            ? '这个元素在 iframe + Shadow DOM 内：先 ["snapshot"]，再用快照里它的 @编号 操作'
            : '这个元素在 iframe 里：先 ["snapshot"]，再用快照里它的 @编号 操作',
      );
      // Native selectors only search the top document; inside an iframe a pointer action goes to the element's coordinates.
      if (depth === 1 && !nestedRef && hasFrame && !hasShadow) {
        if (!(found?.mark && ['click', 'hover'].includes(op))) throw refused();
        framePoint = found.mark;
      } else if (depth > 0) {
        // Nested frames and open shadow chains go through the attached page along the recorded context path.
        const canScopedAct = Boolean(
          found?.locators?.length
          && found.context?.every((segment) => segment?.kind === 'frame' || segment?.kind === 'shadow'),
        );
        if (!canScopedAct) throw refused();
        frameAct = true;
      } else {
        execArgs[1] = hitCss(found) || locatorCss(found?.locators) || execArgs[1] || '';
      }
    }
    if (op === 'select' && args.length > 3) {
      const values = args.slice(2);
      const options = values.map((value: string) => secretValue(recCtx, plainSecretRef(value), false));
      execArgs.splice(2, options.length, ...options.map(([live]: [string, unknown]) => live));
      recordedValue = options.map(([, recorded]: [string, unknown]) => recorded);
      tokenValues = Object.assign({}, ...values.map((value: string) => builtinTokenValues(String(value), recCtx.builtins)));
    } else if (RAW_TARGETED_WITH_VAL.has(op)) {
      const [liveVal, recVal] = secretValue(recCtx, plainSecretRef(args[2] ?? ''), false);
      execArgs[2] = liveVal;
      recordedValue = recVal;
      tokenValues = builtinTokenValues(String(args[2]), recCtx.builtins);
    }
  } else if (op === 'dialog') {
    const response = String(args[1] || '').toLowerCase();
    if (!['accept', 'dismiss', 'status'].includes(response)) {
      throw new RecordError('dialog 只接受 accept [提示文字] 或 dismiss', { code: 'validation_error' });
    }
    if (response === 'accept' && args.length > 2) {
      const [livePrompt, recPrompt] = secretValue(recCtx, plainSecretRef(args.slice(2).join(' ')), false);
      execArgs = ['dialog', args[1] ?? '', livePrompt];
      recordedValue = recPrompt;
      tokenValues = builtinTokenValues(args.slice(2).join(' '), recCtx.builtins);
    }
  } else if (op === 'drag') {
    browserDraft.assertFormalBrowserWriteAllowed(args, { ...draftMeta, draft, session: browserSession });
    const resolveDragEndpoint = async (rawTok: string): Promise<PreparedAction['found']> => {
      const chained = splitChainedShadowTarget(rawTok);
      const baseCtx = Array.isArray(recCtx.context) ? (recCtx.context as NonNullable<PreparedAction['found']>['context']) : [];
      const epCtx = chained
        ? [
            ...(baseCtx ?? []),
            ...chained.hostSelectors.map((css) => ({ kind: 'shadow', locators: [{ by: 'css', value: css }] })),
          ]
        : (baseCtx ?? []);
      const epRec = chained ? ({ ...recCtx, context: epCtx } as unknown as typeof recCtx) : recCtx;
      const res = await resolveTarget(epRec, chained ? chained.leafToken : rawTok, true, { browserSession, useAsync: true, preferTop: true }) as unknown as PreparedAction['found'];
      return chained && res ? { ...res, context: [...epCtx, ...(res.context ?? [])] } : res;
    };
    found = await resolveDragEndpoint(args[1] ?? '');
    foundDest = await resolveDragEndpoint(args[2] ?? '');
    browserDraft.dragStep(draft, args, {
      locators: (found?.locators ?? null) as unknown as null,
      destinationLocators: (foundDest?.locators ?? null) as unknown as null,
    });
    const dragExecToken = (rawTok: unknown, resolved: { locators?: LocatorLike[]; mark?: string } | null) => {
      const s = String(rawTok || '').trim();
      const nested = isNestedRef(draft.refs, s);
      if (s.startsWith('@') && !nested) return toAgentSelector(s);
      if (/^(?:css|text|testid|xpath|label|placeholder|id|role)=/i.test(s)) return toAgentSelector(s);
      return locatorCss(resolved?.locators) || hitCss(resolved) || toAgentSelector(s);
    };
    execArgs = [
      'drag',
      dragExecToken(args[1], found),
      dragExecToken(args[2], foundDest),
    ];
  } else if (op === 'press') {
    if (args.length < 2) throw new Error('press 命令需要按键名，例如 Enter');
    const out = await agent.callAsync(browserSession, ['eval', '--stdin'], {
      stdinText: `(${DOM_JS})().focusHint()`,
      check: false,
      timeout: 2,
    }).catch(() => null);
    focusHint = asRecord(out) ? (out.result ?? null) : null;
  }

  return { execArgs, draftArgs, found, foundDest, framePoint, frameAct, recordedValue, focusHint, preStartUrl, tokenValues, secretsList: recCtx.secrets };
}


export function runJevAuto(session: string, request: ActionHttpRequest, args: string[], meta: DraftMeta): Promise<JsonRecord> | JsonRecord {
  const goal = String(args[1] ?? '').trim();
  if (!goal) throw new Error('auto 需要目标：["auto","进入商品管理的商品列表"]');
  const maxSteps = Math.min(Math.max(Number.parseInt(args[2] ?? '12', 10) || 12, 1), 20);
  const cfg = jev.config();
  if (!cfg?.auto) return { ok: false, error: '请先配置私有 Jev 服务并启用快速导航' };
  const draft = browserDraft.readDraft(session);
  if (draft.context?.length) return { ok: false, error: '请先返回主页面再使用快速导航' };
  return AttachedPage.open(session, draft as unknown as Parameters<typeof AttachedPage.open>[1], async attached => {
    let navTimeoutSeconds = 20;
    if (meta.projectId) {
      try { navTimeoutSeconds = Number(projects.config(meta.projectId).timeout_seconds ?? 20) || 20; } catch { navTimeoutSeconds = 20; }
    }
    const commands = navigationCommands(attached.page as unknown as Parameters<typeof navigationCommands>[0], async (step, startUrl, url, isWrite) => {
      browserDraft.appendStep(session, step, { ...meta, startUrl, isWrite, resetRefs: true } as unknown as Parameters<typeof browserDraft.appendStep>[2]);
      browserDraft.updateSnapshot(session, { url, projectId: meta.projectId });
      pageViews.delete(session);
    }, () => Boolean(request._res?.destroyed), { timeoutSeconds: navTimeoutSeconds });
    try {
      const auto = await jevExplore.explore({ goal, maxSteps, exec: commands.exec, cfg });
      return { ok: true, data: { auto, url: attached.page?.url() ?? '' } };
    } finally { await commands.release(); }
  }, { useAsync: true });
}

export const _batchBrowserQueues = new Map<string, Promise<unknown>>();
export function withBatchBrowserQueue<T>(browserSession: string, fn: () => Promise<T>): Promise<T> {
  const key = String(browserSession || 'default');
  const prev = _batchBrowserQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  _batchBrowserQueues.set(key, tail);
  return next.finally(() => {
    if (_batchBrowserQueues.get(key) === tail) _batchBrowserQueues.delete(key);
  });
}

export async function runSubBrowserRaw(subBody: JsonRecord, request: ActionHttpRequest, internalOpts: { skipObserveChange?: boolean } | null = null): Promise<SubBrowserResult> {
  try {
    const res = await executeBrowserRaw(subBody, request, internalOpts);
    if (res instanceof Response) {
      let parsed: JsonRecord = {};
      try {
        parsed = res.content?.length ? JSON.parse(res.content.toString('utf8')) : {};
      } catch (parseErr) {
        const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
        console.warn('[autoskill:browser-actions] malformed JSON response payload:', reason);
        parsed = { parse_error: true, parse_error_reason: reason };
      }
      if (res.status_code >= 400 || parsed?.ok === false) {
        return {
          ok: false,
          code: typeof parsed?.code === 'string' && parsed.code ? parsed.code : 'command_error',
          error: String(parsed?.error || parsed?.detail || `HTTP ${res.status_code}`),
          raw: parsed,
        };
      }
      return { ok: true, raw: parsed, data: parsed?.data ?? parsed };
    }
    if (isRecord(res)) {
      if (res.ok === false) {
        return {
          ok: false,
          code: typeof res.code === 'string' && res.code ? res.code : 'command_error',
          error: String(res.error || res.detail || '命令执行失败'),
          raw: res,
        };
      }
      return { ok: true, raw: res, data: res.data ?? res };
    }
    return { ok: true, raw: res, data: res };
  } catch (err) {
    return {
      ok: false,
      code: asErrCode(err) || 'command_error',
      error: errText(err),
      details: asErrDetails(err) || {},
    };
  }
}

export async function executeBrowserRaw(body: unknown, request: ActionHttpRequest, internalOpts: { skipObserveChange?: boolean } | null = null): Promise<JsonRecord | JSONResponse> {
  const skipObserveChange = Boolean(internalOpts?.skipObserveChange);
  const [requestArgs, browserSession, stdinText, headed, insecureTls, rawProjectId, timeout] = parseBrowserRawRequest(body, request);
  let args = requestArgs;
  const { hostSessionId, taskSessionId, agentId, bindingId, projectId: headerProjectId } = extractRequestIdentity(request as unknown as Parameters<typeof extractRequestIdentity>[0]);
  const isDshHost = request.headers.get('x-autoskill-host') === 'dsh';
  const op0 = args[0] ?? '';
  const navUrl = ['open', 'navigate', 'goto'].includes(op0) && typeof args[1] === 'string' ? args[1] : '';
  const candidateProjectId = rawProjectId || headerProjectId;
  const projectId = isDshHost
    ? resolveOrAutoBindProject({ projectId: candidateProjectId, hostSessionId, taskSessionId, browserSession, targetUrl: navUrl, dshHost: true })
    : (rawProjectId ?? (headerProjectId || null));
  const draftMeta: DraftMeta = {
    hostSessionId,
    taskSessionId,
    projectId: projectId || '',
    ...(agentId ? { agentId, agent_id: agentId } : {}),
    ...(bindingId ? { bindingId, binding_id: bindingId } : {}),
  };
  const viewKey = browserSession;
  if (args[0] === 'steps') {
    const rawJson = String(stdinText || args[1] || '').trim();
    if (!rawJson) throw new Error('steps 需要通过 stdin（或 args[1]）传入二维命令数组 JSON');
    let parsedSteps;
    try {
      parsedSteps = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`steps JSON 解析失败: ${errText(err)}`);
    }
    const isObjectForm = !Array.isArray(parsedSteps) && isRecord(parsedSteps);
    const continueOnError = Boolean(isObjectForm && parsedSteps.continue_on_error);
    const includeStepResults = Boolean(isObjectForm && parsedSteps.include_step_results);
    const rawCmdList = Array.isArray(parsedSteps)
      ? parsedSteps
      : (Array.isArray(parsedSteps?.steps) ? parsedSteps.steps : null);
    if (!Array.isArray(rawCmdList) || rawCmdList.length === 0) {
      throw new Error('steps 需要非空二维命令数组，例如 [["open","..."],["fill",...],["click",...],["assert",...]]');
    }
    if (rawCmdList.length > 40) throw new Error('单次 steps 最多包含 40 条浏览器子命令');
    const cmds = rawCmdList.map((entry, idx) => {
      if (!Array.isArray(entry) || entry.length === 0 || typeof entry[0] !== 'string') {
        throw new Error(`steps 第 ${idx + 1} 项必须是非空字符串数组`);
      }
      if (entry[0] === 'steps' || entry[0] === 'run-cases') {
        throw new Error(`steps 内禁止嵌套 ${entry[0]}`);
      }
      return entry.map((v) => String(v));
    });
    const getEmbeddedSnapshot = (out: SubBrowserResult): unknown => {
      const d = asRecord(out.data) ? out.data : null;
      const r = asRecord(out.raw) ? out.raw : null;
      const rd = r && asRecord(r.data) ? r.data : null;
      return d?.snapshot ?? r?.snapshot ?? rd?.snapshot ?? r?.live_snapshot ?? out.details?.snapshot ?? null;
    };
    
    const isBrowserDisconnected = (out: SubBrowserResult): boolean => {
      const code = String(out?.code || '').toLowerCase();
      const msg = String(out?.error || '').toLowerCase();
      if (['browser_disconnected', 'session_closed', 'target_closed', 'browser_closed', 'not_running'].includes(code)) {
        return true;
      }
      return /target (page, context or browser )?has been closed|browser (has been )?closed|browser.*disconnected|connection closed|session.*closed|no browser|浏览器.*(?:关闭|断开|未启动)/i.test(msg);
    };
    return await withBatchBrowserQueue(browserSession, async () => {
      let lastData = null;
      let completedCount = 0;
      const stepResults: JsonRecord[] | null = includeStepResults ? [] : null;
      for (let idx = 0; idx < cmds.length; idx += 1) {
        const cmd = cmds[idx] ?? [];
        const isLastStep = idx === cmds.length - 1;
        const stepOut = await runSubBrowserRaw(
          { ...(asRecord(body) ? body : {}), args: cmd, stdin: undefined },
          request,
          isLastStep ? null : { skipObserveChange: true },
        );
        if (stepResults) {
          stepResults.push(stepOut.ok
            ? { index: idx, cmd: cmd[0], ok: true }
            : { index: idx, cmd: cmd[0], ok: false, code: stepOut.code || 'step_failed', error: stepOut.error });
        }
        if (!stepOut.ok) {
          if (continueOnError) {
            lastData = stepOut.data ?? lastData;
            continue;
          }
          const embeddedSnapshot = getEmbeddedSnapshot(stepOut);
          let liveSnapshot = embeddedSnapshot;
          if (!embeddedSnapshot && !isBrowserDisconnected(stepOut)) {
            const snapOut = await runSubBrowserRaw({ ...(asRecord(body) ? body : {}), args: ['snapshot'], stdin: undefined }, request);
            liveSnapshot = snapOut.ok ? ((asRecord(snapOut.data) ? snapOut.data.snapshot : undefined) ?? snapOut.data ?? null) : null;
          }
          return new JSONResponse({
            ok: false,
            code: stepOut.code || 'step_failed',
            error: `第 ${idx + 1} 步失败 (${JSON.stringify(cmd)}): ${stepOut.error}`,
            failed_step_index: idx,
            failed_step: cmd,
            completed_steps: completedCount,
            live_snapshot: liveSnapshot,
            ...(stepResults ? { results: stepResults } : {}),
          }, { status_code: 400 });
        }
        completedCount += 1;
        lastData = stepOut.data;
      }
      const updatedDraft = browserDraft.readDraft(browserSession);
      const gateInfo = browserDraft.gateOfDraft(updatedDraft);
      return {
        ok: true,
        data: {
          completed_steps: completedCount,
          last_step: lastData,
          ...(stepResults ? { results: stepResults } : {}),
        },
        draft_steps: updatedDraft.steps.length,
        gate: gateInfo.gate,
        can_stop: gateInfo.can_stop,
      };
    });
  }

  if (args[0] === 'run-cases') {
    if (typeof executeCaseSubmitHandler !== 'function') {
      throw new Error('用例提交服务尚未就绪');
    }
    const rawJson = String(stdinText || args[1] || '').trim();
    if (!rawJson) throw new Error('run-cases 需要通过 stdin（或 args[1]）传入用例执行数组 JSON');
    let parsedBatch;
    try {
      parsedBatch = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`run-cases JSON 解析失败: ${errText(err)}`);
    }
    const specs = Array.isArray(parsedBatch)
      ? parsedBatch
      : (Array.isArray(parsedBatch?.cases) ? parsedBatch.cases : null);
    if (!Array.isArray(specs) || specs.length === 0) {
      throw new Error('run-cases 需要非空用例数组');
    }
    if (specs.length > 30) throw new Error('单次 run-cases 最多提交 30 条完整多步功能用例');
    return await withBatchBrowserQueue(browserSession, async () => {
      let batchProjectId = projectId || '';
      const results: JsonRecord[] = [];
      const publishedIds: string[] = [];
      const deferredCaseIds = new Set<string>();
      const deferredResultByCaseId = new Map<string, JsonRecord>();
      const batchDeferVerify = isRecord(parsedBatch) && parsedBatch.defer_verify !== undefined
        ? Boolean(parsedBatch.defer_verify)
        : true;
      let prevOrigin = '';
      for (let idx = 0; idx < specs.length; idx += 1) {
        const spec = isRecord(specs[idx]) ? specs[idx] : null;
        if (!spec) {
          results.push({ index: idx, ok: false, stage: 'spec', error: '用例项必须是对象' });
          continue;
        }
        const specCaseId = String(spec.case_id || spec.plan || '').trim();
        const rawCmds = Array.isArray(spec.browser_steps)
          ? spec.browser_steps
          : (Array.isArray(spec.commands)
              ? spec.commands
              : (Array.isArray(spec.steps) && Array.isArray(spec.steps[0]) ? spec.steps : []));
        const cmds = [];
        let validCmds = true;
        for (let cIdx = 0; cIdx < rawCmds.length; cIdx += 1) {
          const entry = rawCmds[cIdx];
          if (!Array.isArray(entry) || entry.length === 0 || typeof entry[0] !== 'string' || entry[0] === 'steps' || entry[0] === 'run-cases') {
            results.push({
              index: idx,
              case_id: specCaseId || null,
              ok: false,
              stage: 'spec',
              error: `browser_steps 第 ${cIdx + 1} 项非法`,
            });
            validCmds = false;
            break;
          }
          cmds.push(entry.map((v) => String(v)));
        }
        if (!validCmds) continue;
        const explicitStartUrl = typeof spec.start_url === 'string' ? spec.start_url.trim() : '';
        const firstCmd = cmds[0];
        if (firstCmd && ['open', 'goto', 'navigate'].includes(firstCmd[0] ?? '')) {
          if (isDshHost && specCaseId && firstCmd.length === 2 && !firstCmd.includes('--plan')) {
            cmds[0] = ['open', firstCmd[1] ?? '', '--plan', specCaseId];
          }
        } else if (explicitStartUrl) {
          cmds.unshift(isDshHost && specCaseId ? ['open', explicitStartUrl, '--plan', specCaseId] : ['open', explicitStartUrl]);
        }
        if (cmds.length === 0) {
          results.push({
            index: idx,
            case_id: specCaseId || null,
            ok: false,
            stage: 'spec',
            error: '缺少 browser_steps 浏览器操作序列',
          });
          continue;
        }
        const firstOpenUrl = cmds[0] && ['open', 'goto', 'navigate'].includes(cmds[0][0] ?? '') ? (cmds[0][1] || '') : explicitStartUrl;
        const curOrigin = originOfParts(firstOpenUrl)[0];
        if (!batchProjectId && firstOpenUrl) {
          batchProjectId = resolveOrAutoBindProject({
            projectId: candidateProjectId,
            hostSessionId,
            taskSessionId,
            browserSession,
            targetUrl: firstOpenUrl,
            dshHost: isDshHost,
          }) || '';
        }
        replayRetries.delete(browserSession);
        const beforeDraft = browserDraft.readDraft(browserSession);
        const draftOrigin = originOfParts(beforeDraft.last_url || beforeDraft.start_url || '')[0];
        const sameOrigin = Boolean(curOrigin && ((prevOrigin && curOrigin === prevOrigin) || (draftOrigin && curOrigin === draftOrigin)));
        const savedPath = sameOrigin ? beforeDraft.path : null;
        const savedEntry = sameOrigin ? beforeDraft.entry : null;
        browserDraft.clearDraft(browserSession, { keepContext: sameOrigin, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
        if (sameOrigin && savedPath) browserDraft.setPath(browserSession, savedPath);
        if (sameOrigin && savedEntry) browserDraft.setEntry(browserSession, savedEntry);
        if (curOrigin) prevOrigin = curOrigin;
        if (!sameOrigin) pageViews.delete(browserSession);
        if (agent.controllerPid(browserSession) !== null) {
          await agent.callAsync(browserSession, ['dialog', 'dismiss'], { check: false, timeout: 2 }).catch(() => undefined);
        }

        const hasDeclaredBug = Boolean(typeof spec.bug === 'string' && spec.bug.trim());
        let failedStep = null;
        for (let sIdx = 0; sIdx < cmds.length; sIdx += 1) {
          const stepOut = await runSubBrowserRaw({ ...(asRecord(body) ? body : {}), args: cmds[sIdx], stdin: undefined }, request);
          if (!stepOut.ok) {
            const isExpectedDefectAssertion =
              hasDeclaredBug && cmds[sIdx]?.[0] === 'assert' && stepOut.code === 'assertion_failed';
            if (isExpectedDefectAssertion) {
              continue;
            }
            failedStep = { index: sIdx, cmd: cmds[sIdx], error: stepOut.error, code: stepOut.code };
            break;
          }
        }
        if (failedStep) {
          const failDraft = browserDraft.readDraft(browserSession);
          const keepPath = sameOrigin ? (failDraft.path || savedPath) : null;
          const keepEntry = sameOrigin ? (failDraft.entry || savedEntry) : null;
          browserDraft.clearDraft(browserSession, { keepContext: sameOrigin, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
          if (keepPath) browserDraft.setPath(browserSession, keepPath);
          if (keepEntry) browserDraft.setEntry(browserSession, keepEntry);
          results.push({
            index: idx,
            case_id: specCaseId || null,
            title: spec.title || null,
            ok: false,
            stage: 'browser_step',
            failed_step_index: failedStep.index,
            failed_step: failedStep.cmd,
            code: failedStep.code || 'step_failed',
            error: failedStep.error,
          });
          continue;
        }

        const docSteps = Array.isArray(spec.case_steps)
          ? spec.case_steps
          : (Array.isArray(spec.doc_steps)
              ? spec.doc_steps
              : (Array.isArray(spec.steps) && typeof spec.steps[0] === 'string' ? spec.steps : undefined));
        const specExtensions = isRecord(spec.extensions) ? spec.extensions : null;
        const epBvaMetadata: JsonRecord = {};
        for (const field of EP_BVA_METADATA_FIELDS) {
          const value = spec[field] ?? specExtensions?.[field];
          if (value !== undefined && value !== null) epBvaMetadata[field] = value;
        }
        const submitPayload = {
          ...epBvaMetadata,
          ...(batchProjectId ? { project_id: batchProjectId } : {}),
          browser_session: browserSession,
          from_browser_draft: true,
          ...(batchDeferVerify ? { defer_verify: true } : {}),
          ...(specCaseId ? { case_id: specCaseId } : {}),
          ...(spec.feature_id ? { feature_id: spec.feature_id } : {}),
          ...(spec.scenario_id ? { scenario_id: spec.scenario_id } : {}),
          ...(spec.item !== undefined ? { item: spec.item } : {}),
          ...(spec.module ? { module: spec.module } : {}),
          ...(spec.title ? { title: spec.title } : {}),
          ...(spec.preconditions ? { preconditions: spec.preconditions } : {}),
          ...(docSteps ? { steps: docSteps } : {}),
          ...(spec.expected !== undefined ? { expected: spec.expected } : {}),
          ...(spec.no_login !== undefined ? { no_login: Boolean(spec.no_login) } : {}),
          ...(spec.as_login !== undefined ? { as_login: Boolean(spec.as_login) } : {}),
          ...(spec.bug ? { bug: spec.bug } : {}),
          ...(Array.isArray(spec.covers) ? { covers: spec.covers } : {}),
          ...(Array.isArray(spec.boundary_ids) ? { boundary_ids: spec.boundary_ids } : {}),
          ...(Array.isArray(spec.equivalence_ids) ? { equivalence_ids: spec.equivalence_ids } : {}),
        };
        let submitSucceeded = false;
        try {
          if (!executeCaseSubmitHandler) throw new Error('用例提交服务尚未就绪');
          const receipt: JsonRecord = await executeCaseSubmitHandler(request as unknown as Parameters<typeof executeCaseSubmitHandler>[0], submitPayload, {
            suppressAutoClose: true,
          });
          submitSucceeded = true;
          if (!batchProjectId && typeof receipt.project_id === 'string') batchProjectId = receipt.project_id;
          const pub = Array.isArray(receipt?.published_ids) ? receipt.published_ids : [];
          for (const pid of pub) {
            if (!publishedIds.includes(pid)) publishedIds.push(pid);
          }
          const verdictObj = asRecord(receipt.verdict) ? receipt.verdict : null;
          const verdictRes = String(verdictObj?.result || '');
          const stagedCaseId = String(receipt?.case_id || specCaseId || pub[0] || '').trim();
          const designCaseId = String(receipt?.design_case_id || specCaseId || '').trim() || null;
          const publishedCaseId = String(receipt?.published_case_id || pub[0] || '').trim() || null;
          const caseIdMap = Array.isArray(receipt?.case_id_map) ? receipt.case_id_map : undefined;
          const isDeferred = Boolean(receipt?.deferred_verify);
          const replayPassed = pub.length > 0 || verdictRes === 'passed' || verdictRes === 'bug' || isDeferred || Boolean(receipt?.reused_login);
          if (replayPassed) {
            const entryRow = {
              index: idx,
              case_id: stagedCaseId || null,
              design_case_id: designCaseId,
              published_case_id: publishedCaseId,
              ...(caseIdMap ? { case_id_map: caseIdMap } : {}),
              title: spec.title || null,
              ok: true,
              status: verdictRes || (isDeferred ? 'staged' : 'published'),
              published_ids: pub,
              ...(hasDeclaredBug ? { bug: spec.bug } : {}),
            };
            results.push(entryRow);
            if (isDeferred && stagedCaseId) {
              deferredCaseIds.add(stagedCaseId);
              deferredResultByCaseId.set(stagedCaseId, entryRow);
            }
          } else {
            results.push({
              index: idx,
              case_id: stagedCaseId || null,
              design_case_id: designCaseId,
              published_case_id: publishedCaseId,
              ...(caseIdMap ? { case_id_map: caseIdMap } : {}),
              title: spec.title || null,
              ok: false,
              stage: 'replay',
              status: verdictRes || 'redo',
              error: String(verdictObj?.message || '冷启回放未通过，已自动撤回（未计入坏用例），请修正定位器或断言后重跑'),
              ...(receipt?.diagnostics ? { diagnostics: receipt.diagnostics } : {}),
              ...(receipt?.known_quirks ? { known_quirks: receipt.known_quirks } : {}),
            });
          }
        } catch (submitErr) {
          results.push({
            index: idx,
            case_id: specCaseId || null,
            design_case_id: specCaseId || null,
            published_case_id: null,
            title: spec.title || null,
            ok: false,
            stage: 'submit_gate',
            code: asErrCode(submitErr) || 'submit_failed',
            error: errText(submitErr),
            ...(asErrDetails(submitErr) ? { details: asErrDetails(submitErr) } : {}),
          });
        } finally {
          replayRetries.delete(browserSession);
          if (!submitSucceeded) {
            const curDraft = browserDraft.readDraft(browserSession);
            const keepPath = curDraft.path || savedPath;
            const keepEntry = curDraft.entry || savedEntry;
            browserDraft.clearDraft(browserSession, { keepContext: true, ...(batchProjectId ? { projectId: batchProjectId } : {}) });
            if (keepPath) browserDraft.setPath(browserSession, keepPath);
            if (keepEntry) browserDraft.setEntry(browserSession, keepEntry);
          }
        }
      }
      let batchVerification = null;
      if (batchProjectId && deferredCaseIds.size > 0) {
        try {
          batchVerification = await caseSubmission.verifyPending(batchProjectId, {
            caseIds: deferredCaseIds as unknown as null,
            headed: (headed ?? null) as unknown as null,
            waitSeconds: 300,
            allowInProcessFallback: true,
          });
          const verifiedPub = Array.isArray(batchVerification?.published_ids) ? batchVerification.published_ids : [];
          for (const pid of verifiedPub) {
            if (!publishedIds.includes(pid)) publishedIds.push(pid);
          }
          const verifiedSet = new Set(verifiedPub);
          const unpublishedMap = isRecord(batchVerification?.unpublished) ? batchVerification.unpublished : {};
          const diagList: JsonRecord[] = Array.isArray(batchVerification?.diagnostics) ? batchVerification.diagnostics.filter(asRecord) : [];
          for (const [cid, row] of deferredResultByCaseId.entries()) {
            if (verifiedSet.has(cid)) {
              row.ok = true;
              row.status = 'passed';
              row.published_ids = [cid];
            } else if (row.bug) {
              row.ok = true;
              row.status = 'bug';
            } else {
              const diag = diagList.find((d) => d?.case_id === cid) || null;
              const unpubEntry = unpublishedMap[cid];
              const unpubReason = typeof unpubEntry === 'string'
                ? unpubEntry
                : ((asRecord(unpubEntry) ? unpubEntry.reason : undefined) || diag?.reason || '批量冷启回放未通过，请修正定位器或断言后重跑');
              row.ok = false;
              row.stage = 'replay';
              row.status = 'redo';
              row.error = String(unpubReason);
              if (diag) row.diagnostics = diag;
              const qk = callKnowledgeSync('queryErrorQuirks', batchProjectId, { route: '', errorCode: String(diag?.category || 'replay_failed'), target: cid, limit: 2 }, []);
              if (Array.isArray(qk) && qk.length) row.known_quirks = qk;
            }
          }
        } catch (verifyErr) {
          for (const [, row] of deferredResultByCaseId.entries()) {
            row.ok = false;
            row.stage = 'replay';
            row.status = 'error';
            row.error = errText(verifyErr);
          }
        }
      }
      const stepStatus = batchProjectId
        ? await computeDshStepStatus(hostSessionId, batchProjectId, browserSession, agentId)
        : null;
      const failedCount = results.filter((r) => !r.ok).length;
      return {
        ok: true,
        data: {
          project_id: batchProjectId || null,
          total: specs.length,
          succeeded_count: specs.length - failedCount,
          published_count: publishedIds.length,
          published_ids: publishedIds,
          failed_count: failedCount,
          results,
          ...(batchVerification ? { verification: { status: batchVerification.status, run_ids: batchVerification.run_ids ?? [], verified: batchVerification.verified ?? 0 } } : {}),
          ...(stepStatus ? { step_status: stepStatus } : {}),
        },
      };
    });
  }

  return await withRawBrowserQueue(browserSession, async () => {
    let openBinding: JsonRecord | null = null;
    if (isDshHost && args[0] === 'open' && args.includes('--plan')) {
      const at = args.indexOf('--plan');
      if (at !== 2 || args.length !== 4) throw new Error('用法 open <网址> --plan <case_id>');
      const resolvedTaskSession =
        draftMeta.taskSessionId
        || resolveBoundTaskSession(hostSessionId, '', browserSession, projectId || '')
        || hostSessionId;
      const planMeta = browserDraft.planOpenMetadata(browserSession, args[3] ?? '', {
        ...draftMeta,
        taskSessionId: resolvedTaskSession,
      } as unknown as Parameters<typeof browserDraft.planOpenMetadata>[2]);
      openBinding = asRecord(planMeta) ? (planMeta as unknown as JsonRecord) : null;
      args = args.slice(0, 2);
    }
    if (agentId && args[0] !== 'close' && typeof browserDraft.recordDraftMetadata === 'function') {
      browserDraft.recordDraftMetadata(browserSession, draftMeta as unknown as Parameters<typeof browserDraft.recordDraftMetadata>[1]);
    }
    if (args[0] === 'auto') {
      cancelBrowserIdleTimer(browserSession);
      try { return await runJevAuto(browserSession, request, args, draftMeta); }
      finally { touchBrowserIdleTimer(browserSession); }
    }
    if (args[0] === 'draft') {
      if (/^(clear|reset)$/i.test(args[1] ?? '')) pageViews.delete(browserSession);
      return handleDraftCommand(browserSession, args);
    }
    // Start the current case over: drop its unsaved steps and reload the page it began on, the state a replay starts from.
    const restarting = args[0] === 'restart';
    if (restarting) {
      const unsaved = browserDraft.readDraft(browserSession);
      const startUrl = unsaved.start_url || unsaved.last_url || '';
      browserDraft.clearDraft(browserSession, { keepContext: true });
      pageViews.delete(browserSession);
      if (agent.controllerPid(browserSession) !== null) {
        await agent.callAsync(browserSession, ['dialog', 'dismiss'], { check: false, timeout: 2 }).catch(() => undefined);
      }
      if (!/^https?:\/\//i.test(startUrl)) return { ok: true, data: { restarted: true } };
      args = ['open', startUrl];
    }
    if (args[0] === 'auth-transfer') return await rawBrowserAuthTransfer(browserSession, args, timeout, { ...draftMeta, projectId });

    const wantHeaded = headed === null ? browserConfig.headed() : headed;
    let effectiveHeaded = wantHeaded;
    let launch: JsonRecord | null = null;
    let existingPid: number | null = null;
    let mode: ReturnType<typeof readBrowserMode> = null;
    let effectiveInsecure = insecureTls;
    let restoreUrl: string | null = null;

    if (args[0] !== 'close') {
      effectiveInsecure = insecureTls || projectWantsInsecureTls(args, projectId ?? '');
      existingPid = agent.controllerPid(browserSession);
      // Any call proves the session is in use: failed calls, asserts and captcha included.
      cancelAbandonTimer(browserSession);
      if (existingPid !== null) touchBrowserIdleTimer(browserSession);
      if (existingPid === null) {
        if (!RAW_LAUNCH_COMMANDS.has(args[0] ?? '')) {
          return browserErrorResponse(new agent.AgentError(
            `会话 "${browserSession}" 当前没有运行中的浏览器（长时间空闲已自动关闭或尚未打开），不能直接执行 ${args[0]}；`
            + '请保持相同 session 先执行 ["open", "<被测地址>"] 重新打开；页面要求登录时重新登录，登录成功后照常调一次 case.submit(as_login:true)（已有登录用例会自动复用，不会重复入库），不要直接操作以免打开 about:blank。',
          ));
        }
        launch = rawBrowserLaunch(effectiveHeaded, effectiveInsecure);
      } else {
        mode = readBrowserMode(browserSession);
        if (mode && mode.pid === existingPid) {
          if (typeof mode.headed === 'boolean') effectiveHeaded = mode.headed;
          effectiveInsecure = effectiveInsecure || Boolean(mode.insecure_tls);
        }
        if (needsBrowserRestart(existingPid, mode, effectiveInsecure)) {
          if (!['open', 'navigate', 'goto'].includes(args[0] ?? '')) {
            const curUrl = await readCurrentBrowserUrl(browserSession);
            if (/^https?:\/\//i.test(curUrl)) restoreUrl = curUrl;
          }
          await agent.callAsync(browserSession, ['close'], { check: false, timeout: 10 });
          clearBrowserMode(browserSession);
          mode = null;
          launch = rawBrowserLaunch(effectiveHeaded, effectiveInsecure);
        }
      }
    }

    if (args[0] === 'discover') {
      try {
        touchBrowserIdleTimer(browserSession);
        const rawDiscover = await rawBrowserDiscover(browserSession, timeout, draftMeta);
        const bodyRec = isRecord(body) ? body : null;
        const fullDiscover = bodyRec?.full === true || bodyRec?.full === 'true' || args.includes('--full');
        const noCompact = bodyRec?.compact === false || bodyRec?.compact === 'false' || args.includes('--no-compact');
        const useCompact = !fullDiscover && !noCompact;
        return { ok: true, data: useCompact ? compactDiscoverPayload(rawDiscover) : rawDiscover };
      } catch (err) {
        if (err instanceof agent.AgentError) return browserErrorResponse(err);
        throw err;
      }
    }
    if (
      args[0] === 'inspect_dialog'
      || args[0] === 'inspect_dialogs'
      || args[0] === 'inspect_tab'
      || args[0] === 'inspect_tabs'
      || args[0] === 'inspect_menu'
      || args[0] === 'inspect_menus'
    ) {
      try {
        touchBrowserIdleTimer(browserSession);
        const probeMode = args[0].includes('dialog') ? 'dialog' : (args[0].includes('tab') ? 'tab' : 'menu');
        const targetSelector = args[1] && typeof args[1] === 'string' && !args[1].startsWith('--') ? args[1].trim() : '';
        const probeScript = `JSON.stringify((async () => {
          const mode = ${JSON.stringify(probeMode)};
          const explicitSel = ${JSON.stringify(targetSelector)};
          const blocked = [];
          const origFetch = window.fetch;
          const origXhrOpen = XMLHttpRequest.prototype.open;
          const origXhrSend = XMLHttpRequest.prototype.send;
          const origSubmit = HTMLFormElement.prototype.submit;
          const isWrite = (m) => { const up = String(m || 'GET').toUpperCase(); return up !== 'GET' && up !== 'HEAD' && up !== 'OPTIONS'; };
          window.fetch = function(input, init) {
            const method = (init && init.method) || (input && input.method) || 'GET';
            if (isWrite(method)) { blocked.push({ kind: 'fetch', method: String(method).toUpperCase() }); return Promise.reject(new Error('READ_ONLY_PROBE_ABORTED')); }
            return origFetch.apply(this, arguments);
          };
          XMLHttpRequest.prototype.open = function(method) { this.__asProbeMethod = method; return origXhrOpen.apply(this, arguments); };
          XMLHttpRequest.prototype.send = function() {
            if (isWrite(this.__asProbeMethod)) { blocked.push({ kind: 'xhr', method: String(this.__asProbeMethod || '').toUpperCase() }); this.abort(); return; }
            return origXhrSend.apply(this, arguments);
          };
          HTMLFormElement.prototype.submit = function() { blocked.push({ kind: 'form_submit', method: 'POST' }); };
          const dangerRe = /(?:删除|移除|清空|销毁|提交|保存|发布|支付|下单|注销|退出|确认删除|delete|remove|destroy|purge|pay|logout|sign\\s*out|submit)/i;
          const openModalSel = '[role="dialog"], [aria-modal="true"], dialog[open], .ant-modal, .ant-drawer, .el-dialog, .el-drawer';
          const pickSel = (el) => {
            if (el.getAttribute && el.getAttribute('data-testid')) return '[data-testid="' + el.getAttribute('data-testid') + '"]';
            if (el.id) return '#' + el.id;
            const name = el.getAttribute && el.getAttribute('name');
            if (name) return el.tagName.toLowerCase() + '[name="' + name + '"]';
            return el.tagName.toLowerCase();
          };
          const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
          const collectControls = (root, inDialog) => {
            const out = [];
            for (const el of root.querySelectorAll('input, select, textarea, button, a[href], [role="button"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"]')) {
              if (!el.getClientRects || el.getClientRects().length === 0) continue;
              const label = norm(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.getAttribute('title'));
              if (!label && !el.id && !el.getAttribute('name')) continue;
              out.push({
                tag: el.tagName.toLowerCase(),
                role: el.getAttribute('role') || (el.tagName === 'INPUT' ? (el.type === 'checkbox' ? 'checkbox' : (el.type === 'radio' ? 'radio' : 'textbox')) : (el.tagName === 'SELECT' ? 'combobox' : (el.tagName === 'A' ? 'link' : 'button'))),
                label,
                selector: pickSel(el),
                in_dialog: Boolean(inDialog),
              });
            }
            return out.slice(0, 80);
          };
          let triggers = [];
          if (explicitSel) {
            const cleanSel = explicitSel.replace(/^css=/i, '');
            const found = document.querySelector(cleanSel);
            if (found) triggers = [found];
          } else if (mode === 'dialog') {
            triggers = Array.from(document.querySelectorAll('button, [role="button"]')).filter((el) => {
              if (!el.getClientRects || el.getClientRects().length === 0) return false;
              const t = norm(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title'));
              return t && !dangerRe.test(t) && /(?:新增|新建|创建|添加|编辑|修改|配置|详情|查看|弹窗|抽屉|过滤|筛选|导入|new|add|create|edit|config|detail|view|filter|modal|drawer|open)/i.test(t);
            }).slice(0, 4);
          } else if (mode === 'tab') {
            triggers = Array.from(document.querySelectorAll('[role="tab"], .ant-tabs-tab, .el-tabs__item')).filter((el) => el.getClientRects && el.getClientRects().length > 0).slice(0, 6);
          } else {
            triggers = Array.from(document.querySelectorAll('[role="menuitem"], [aria-haspopup="menu"], .ant-dropdown-trigger')).filter((el) => el.getClientRects && el.getClientRects().length > 0).slice(0, 6);
          }
          const probed = [];
          try {
            for (const el of triggers) {
              const label = norm(el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || pickSel(el));
              const beforeIds = new Set(Array.from(document.querySelectorAll(openModalSel)));
              try { el.click(); } catch {}
              await new Promise((r) => setTimeout(r, 180));
              const afterModals = Array.from(document.querySelectorAll(openModalSel)).filter((m) => m.getClientRects && m.getClientRects().length > 0);
              const newModals = afterModals.filter((m) => !beforeIds.has(m));
              const controls = mode === 'dialog' && newModals.length
                ? newModals.flatMap((m) => collectControls(m, true))
                : (afterModals.length ? afterModals.flatMap((m) => collectControls(m, true)) : collectControls(document, false));
              probed.push({ trigger: label, selector: pickSel(el), opened_dialogs: newModals.length, controls });
              if (newModals.length) {
                for (const m of newModals) {
                  const closeBtn = m.querySelector('[aria-label*="close" i], [aria-label*="关闭"], .ant-modal-close, .el-dialog__headerbtn, .ant-drawer-close');
                  if (closeBtn && closeBtn.click) { try { closeBtn.click(); } catch {} }
                }
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                await new Promise((r) => setTimeout(r, 100));
              }
            }
          } finally {
            window.fetch = origFetch;
            XMLHttpRequest.prototype.open = origXhrOpen;
            XMLHttpRequest.prototype.send = origXhrSend;
            HTMLFormElement.prototype.submit = origSubmit;
          }
          return { mode, url: location.href, probed_count: probed.length, probed, blocked_writes: blocked, deep_controls: probed.flatMap((p) => p.controls.filter((c) => c.in_dialog)) };
        })())`;
        const evalOut: unknown = await agent.callAsync(browserSession, ['eval', '--stdin'], {
          stdinText: probeScript,
          ...(launch ? { launch } : {}),
          timeout: Math.min(timeout, 30),
        } as unknown as Parameters<typeof agent.callAsync>[2]);
        const rawText = isRecord(evalOut) && typeof evalOut.result === 'string' ? evalOut.result : '';
        let parsed: JsonRecord = {};
        if (rawText) {
          try {
            const tmp: unknown = JSON.parse(rawText);
            if (isRecord(tmp)) parsed = tmp;
          } catch { parsed = { raw: rawText }; }
        }
        const deepControls = Array.isArray(parsed.deep_controls) ? parsed.deep_controls : [];
        const effectivePid = projectId || browserDraft.readDraft(browserSession).project_id || '';
        const curUrl = typeof parsed.url === 'string' && parsed.url ? parsed.url : (await readCurrentBrowserUrl(browserSession));
        if (effectivePid && deepControls.length > 0 && curUrl) {
          try {
            inventoryMod.ingestDiscovery(effectivePid, {
              url: curUrl,
              visible_controls: deepControls,
              dialogs: [{ count: deepControls.length, mode: probeMode }],
            }, { url: curUrl, source: `inspect_${probeMode}` });
          } catch { /* non-fatal ingest */ }
        }
        return { ok: true, data: parsed };
      } catch (err) {
        if (err instanceof agent.AgentError) return browserErrorResponse(err);
        throw err;
      }
    }
    if (args[0] === 'diag') {
      try {
        touchBrowserIdleTimer(browserSession);
        const recent = parseDiagRecentArg(args);
        const diagResult: unknown = await agent.callAsync(browserSession, ['diag', String(recent)], { ...(launch ? { launch } : {}), timeout } as unknown as Parameters<typeof agent.callAsync>[2]);
        const curDraft = browserDraft.readDraft(browserSession);
        const pid = projectId || curDraft.project_id || '';
        const distilledCount = autoDistillDiagFindings(pid, diagResult, curDraft as unknown as JsonRecord);
        return {
          ok: true,
          data: {
            ...(isRecord(diagResult) ? diagResult : { raw: diagResult }),
            ...(distilledCount > 0 ? { distilled_bugs: distilledCount } : {}),
          },
        };
      } catch (err) {
        if (err instanceof agent.AgentError) {
          const curDraft = browserDraft.readDraft(browserSession);
          return browserErrorResponse(err, {
            projectId: projectId || curDraft.project_id || '',
            route: observedTestIds.routeKey(curDraft.last_url || curDraft.start_url || ''),
            target: 'diag',
          });
        }
        throw err;
      }
    }
    if (openBinding && isDshHost && existingPid !== null && launch === null && !restarting && args[0] === 'open' && args[1]) {
      const preDraft = browserDraft.readDraft(browserSession);
      const liveUrl = await readCurrentBrowserUrl(browserSession);
      const openedClean = browserConfig.fromBrowserLoopbackUrl(String(args[1]).trim());
      const targetRoute = openedClean ? observedTestIds.routeKey(openedClean) : '';
      const liveRoute = liveUrl ? observedTestIds.routeKey(browserConfig.fromBrowserLoopbackUrl(liveUrl)) : '';
      const resumedPid = projectId || preDraft.project_id || '';
      if (targetRoute && liveRoute && targetRoute === liveRoute) {
        const hasDraftPath = Boolean(preDraft.path && preDraft.path.route === targetRoute);
        const hasDraftEntry = Boolean(preDraft.entry && preDraft.entry.route === targetRoute && preDraft.entry.actions?.length);
        const kbPrefixes = extractRulesByKind(callKnowledgeSync('lookupRuntimeRules', resumedPid, { url: openedClean, route: targetRoute }, null), 'nav_prefix');
        const matchedPrefix = kbPrefixes.find((p) => !p.route || observedTestIds.routeKey(p.route) === targetRoute) || null;
        if (hasDraftPath || hasDraftEntry || matchedPrefix) {
          browserDraft.recordDraftMetadata(browserSession, {
            ...draftMeta,
            ...openBinding,
            startUrl: args[1] ?? '',
            lastUrl: liveUrl,
          } as Parameters<typeof browserDraft.recordDraftMetadata>[1]);
          const titles = resumedPid ? [...new Set(savedCases(resumedPid).map((item) => String(item.title).slice(0, 30)))] : [];
          const kbSummary = resumedPid ? knowledgeSync.summarizeProjectKnowledge(resumedPid) : null;
          const siteKnowledge = callKnowledgeSync('buildSiteKnowledgeDigest', resumedPid, { url: openedClean, route: targetRoute, maxChars: 800 }, null);
          const savedPaths = resumedPid ? listProjectNavigationPaths(resumedPid) : [];
          const savedPrefixes = buildSavedPrefixes(resumedPid, savedPaths, { url: openedClean, route: targetRoute });
          return {
            ok: true,
            data: {
              url: liveUrl,
              reused_live_state: true,
              reused_prefix: matchedPrefix
                ? { source: 'kb', route: targetRoute, ...(matchedPrefix.key ? { key: matchedPrefix.key } : {}) }
                : (hasDraftPath
                    ? { source: 'path', case_id: preDraft.path?.case_id, route: preDraft.path?.route }
                    : { source: 'entry', route: preDraft.entry?.route, actions: preDraft.entry?.actions?.length ?? 0 }),
              ...(titles.length ? { saved_cases: titles.slice(0, 15), ...(titles.length > 15 ? { saved_total: titles.length } : {}) } : {}),
              ...(kbSummary ? { knowledge: kbSummary } : {}),
              ...(siteKnowledge ? { site_knowledge: siteKnowledge } : {}),
              ...(savedPaths.length ? { saved_paths: savedPaths.slice(0, 20) } : {}),
              ...(savedPrefixes.length ? { saved_prefixes: savedPrefixes } : {}),
            },
            ...pageViewBudget(),
          };
        }
      }
    }
    if (args[0] === 'assert' || (args[0] === 'wait' && args[1] === 'ai')) {
      const draft = browserDraft.readDraft(browserSession);
      if (turnCommand(args)) {
        cancelBrowserIdleTimer(browserSession);
        try {
          const connect: Parameters<typeof recordTurn>[2] = <T,>(fn: Parameters<Parameters<typeof recordTurn>[2]>[0]) => AttachedPage.open(browserSession, draft as unknown as Parameters<typeof AttachedPage.open>[1], fn as unknown as Parameters<typeof AttachedPage.open>[2], { useAsync: true }) as Promise<T>;
          const { step, turn, data } = await recordTurn(args, draft as unknown as Parameters<typeof recordTurn>[1], connect, () => {
            if (request._res?.destroyed) throw new Error('等待已断开，请核对原任务');
          });
          const updated = browserDraft.appendStep(browserSession, step as unknown as Parameters<typeof browserDraft.appendStep>[1], {
            ...draftMeta, turn: turn as Record<string, unknown> | null | undefined, startUrl: draft.start_url || draft.last_url,
          } as unknown as Parameters<typeof browserDraft.appendStep>[2]);
          const dataRec = asRecord(data) ? data : {};
          return { ok: dataRec.passed !== false, data: dataRec, draft_steps: updated.steps.length,
            ...(dataRec.passed === false ? { code: 'assertion_failed', error: '本轮回复不符合预期' } : {}) };
        } finally { touchBrowserIdleTimer(browserSession); }
      }
    }
    if (isInlineAssertCommand(args)) {
      return await executeRawInlineAssertion(browserSession, args, timeout, draftMeta, { recordFailure: isDshHost });
    }
    const draft = browserDraft.readDraft(browserSession);
    const snapQuery = args[0] === 'snapshot' ? parseRawSnapshotQuery(args) : null;
    if (snapQuery?.isPartialSlice && launch === null) {
      const cached = pageViews.get(viewKey);
      const currentKnownUrl = draft.last_url || draft.start_url || '';
      const cacheHit =
        Boolean(cached && typeof cached.text === 'string'
        && (!currentKnownUrl || !cached.url || sameSnapshotViewUrl(cached.url, currentKnownUrl)));
      if (cacheHit && cached) {
        const sliced = sliceSnapshotInMemory(cached.text ?? '', snapQuery);
        const viewOrigin = cached.url || currentKnownUrl || '';
        const slicePayload = {
          ...(viewOrigin ? { origin: viewOrigin } : {}),
          ...sliced,
          partial: true,
          full: false,
        };
        browserDraft.updateRefs(browserSession, slicePayload, args, {
          url: viewOrigin,
          ...draftMeta,
        });
        return { ok: true, data: slicePayload, ...pageViewBudget() };
      }
    }

    if (REF_VALIDATED_WRITE_OPS.has(args[0] ?? '') && typeof browserDraft.validateActionRef === 'function') {
      const rawRefTargets =
        args[0] === 'drag'
          ? [args[1], args[2]]
          : args[0] === 'press'
            ? [args.length >= 3 || AT_REF_RE.test(String(args[1] || '').trim()) ? args[1] : '']
            : [args[1]];
      for (const rawRefTarget of rawRefTargets) {
        const trimmedRefTarget = typeof rawRefTarget === 'string' ? rawRefTarget.trim() : '';
        if (!AT_REF_RE.test(trimmedRefTarget)) continue;
        try {
          const check: unknown = browserDraft.validateActionRef(draft, trimmedRefTarget, {
            currentUrl: pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '',
          });
          if (
            isRecord(check) && (check.ok === false || check.stale === true || check.valid === false)
          ) {
            const msg = String(
              (isRecord(check) && (check.message || check.error))
              || `引用 ${trimmedRefTarget} 已失效，请先重新运行 ["snapshot"]`,
            );
            const staleRoute = observedTestIds.routeKey(pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '');
            const staleQuirks = callKnowledgeSync('queryErrorQuirks', projectId || draft.project_id || '', { route: staleRoute, errorCode: 'stale_ref', target: trimmedRefTarget, limit: 2 }, []);
            return new JSONResponse({
              ok: false,
              code: 'stale_ref',
              error: msg,
              detail: msg,
              ...(Array.isArray(staleQuirks) && staleQuirks.length ? { known_quirks: staleQuirks } : {}),
            }, { status_code: 400 });
          }
        } catch (refError) {
          const msg = errText(refError);
          const staleRoute = observedTestIds.routeKey(pageViews.get(viewKey)?.url || draft.last_url || draft.start_url || '');
          const staleCode = asErrCode(refError) || 'stale_ref';
          const staleQuirks = callKnowledgeSync('queryErrorQuirks', projectId || draft.project_id || '', { route: staleRoute, errorCode: staleCode, target: trimmedRefTarget, limit: 2 }, []);
          return new JSONResponse(
            {
              ok: false,
              code: staleCode,
              error: msg,
              detail: msg,
              ...(asErrDetails(refError) ? { details: asErrDetails(refError) } : {}),
              ...(Array.isArray(staleQuirks) && staleQuirks.length ? { known_quirks: staleQuirks } : {}),
            },
            { status_code: 400 },
          );
        }
      }
    }

    // A case whose first step happens inside an open dialog cannot be replayed: replay enters by URL and the dialog is not there.
    const startsInLayerRaw = isDshHost && existingPid !== null && draft.steps.length === 0 && PAGE_CHANGE_OPS.has(args[0] ?? '')
      ? await readOpenLayer(browserSession) : null;
    const startsInLayer = asRecord(startsInLayerRaw) ? startsInLayerRaw : null;
    // A plain snapshot, --full, or partial --grep/--offset/--limit miss fetches the full page snapshot (-c) first.
    const forceFullFetch = Boolean(
      snapQuery
      && !snapQuery.hasSelector
      && (snapQuery.full || snapQuery.force || snapQuery.isPartialSlice || (isDshHost && args.slice(1).every((flag: string) => flag === '-c' || flag === '--full' || flag === '--force'))),
    );
    const fullView = Boolean(
      snapQuery && !snapQuery.hasSelector && !snapQuery.isPartialSlice && !snapQuery.interactive && !snapQuery.hasDepth && !snapQuery.delta,
    );
    const callArgs = forceFullFetch
      ? ['snapshot', '-c']
      : (snapQuery?.force ? args.filter((tok: string) => tok !== '--force') : args);
    let pageMessages: string[] = [];
    let leaveNotices: string[] = [];
    if (args[0] === 'captcha') {
      const preStartUrl = draft.start_url ? '' : await readCurrentBrowserUrl(browserSession);
      return await rawBrowserCaptcha(browserSession, args, timeout, { draft: draft as unknown as JsonRecord, preStartUrl, ...draftMeta });
    }

    let prepared: PreparedAction | null = null;
    if (RAW_INTERACTIVE_OPS.has(args[0] ?? '')) {
      try {
        prepared = await prepareInteractiveAction(browserSession, args, draft, draftMeta).catch(async (error) => {
          if (!(await clearedBlockingDialog(browserSession, error, leaveNotices))) throw error;
          return prepareInteractiveAction(browserSession, args, draft, draftMeta);
        });
      } catch (error) {
        if (error instanceof RecordError) {
          return new JSONResponse(
            { ok: false, code: error.code || 'validation_error', error: error.message, detail: error.message },
            { status_code: 400 },
          );
        }
        if (error instanceof agent.AgentError) return browserErrorResponse(error);
        throw error;
      }
    }

    // A navigation command hangs on the "leave site?" question of a page with unsaved edits: leave that page first, answering it.
    if (existingPid !== null && launch === null && ['open', 'navigate', 'goto'].includes(args[0] ?? '')) {
      leaveNotices = await leaveGuardedPage(browserSession);
    }

    const clickCandidateLabel = args[0] === 'click'
      ? String(prepared?.found?.name || String(args[1] || '').replace(/^text=/i, '')).trim()
      : '';
    const preClickLayerRaw = isDshHost && existingPid !== null && args[0] === 'click' && MODAL_DISMISS_TEXT_RE.test(clickCandidateLabel)
      ? await readOpenLayer(browserSession).catch(() => null)
      : null;
    const preClickLayer = asRecord(preClickLayerRaw) ? preClickLayerRaw : null;

    const hadInitialLaunch = launch !== null || restoreUrl !== null;
    let result: unknown;
    let kbApplied = null;
    try {
      if (restoreUrl && launch) {
        await agent.callAsync(browserSession, ['open', restoreUrl], { launch: launch as unknown as boolean, check: false, timeout: Math.min(timeout, 30) });
        launch = null;
      }
      await validateRawScreenshotTarget(browserSession, args, { launch, timeout });
      try {
        if (args[0] === 'snapshot' && !launch) pageMessages = await drainPageFeed(browserSession);
        
        if (NOTICE_RESET_OPS.has(args[0] ?? '')) recentNotices.delete(browserSession);
        const curPrepared = prepared;
        const native = () => agent.callAsync(browserSession, curPrepared ? curPrepared.execArgs : callArgs, { ...(launch ? { launch } : {}), stdinText, timeout } as unknown as Parameters<typeof agent.callAsync>[2]);
        const framed = curPrepared?.frameAct
          ? () => actInFrame(browserSession, curPrepared as unknown as Parameters<typeof actInFrame>[1], args[0] ?? '')
          : () => pointInFrame(browserSession, curPrepared?.framePoint ?? '', args[0] ?? '');
        const run = prepared?.frameAct || prepared?.framePoint ? framed : native;
        result = await run().catch(async (error) => {
          if (args[0] === 'dialog' || !(await clearedBlockingDialog(browserSession, error, leaveNotices))) throw error;
          return run();
        });
        if (restarting) await agent.callAsync(browserSession, ['reload'], { check: false, timeout: Math.min(timeout, 30) }).catch(() => { /* the reopened page is still usable */ });
      } catch (innerErr) {
        if (!(innerErr instanceof agent.AgentError)) throw innerErr;
        // The fallbacks below look the target up in the top document, where a nested-frame path could hit a namesake.
        if (prepared?.frameAct) throw innerErr;
        const message = String(innerErr.message);
        if (['reload', 'back', 'forward'].includes(args[0] ?? '')) {
          // The same question can hang these; once answered the page has moved on.
          const settled = await settleNativeDialogs(browserSession);
          if (settled.notices.length) (innerErr as AgentErrorWithMeta).autoskillHint = `；${settled.notices.join('；')}，用 ["snapshot"] 看现在的页面。`;
          throw innerErr;
        }
        const toggled = ['click', 'check', 'uncheck'].includes(args[0] ?? '') && prepared?.found
          ? await fallbackDomToggleClick(browserSession, prepared as unknown as Parameters<typeof fallbackDomToggleClick>[1], args[0] ?? '') : null;
        const scope = args[0] === 'snapshot' ? args.indexOf('-s') : -1;
        if (toggled) {
          result = { clicked: true, fallback: toggled.via };
        } else if (
          prepared?.found?.locators?.length
          && ['click', 'dblclick', 'hover'].includes(args[0] ?? '')
          && (message.includes('covered by') || message.includes('intercepts pointer events'))
        ) {
          const probeRaw = await probeCoveredTarget(browserSession, prepared.found.locators);
          const probe = asRecord(probeRaw) ? probeRaw : null;
          const probeLayer = asRecord(probe?.layer) ? probe.layer : null;
          const probeMask = asRecord(probe?.mask) ? probe.mask : null;
          const layerCss = locatorCss(probeLayer?.selector ? [probeLayer.selector] : null);
          const maskButtons = Array.isArray(probeMask?.buttons) ? probeMask.buttons.filter((name): name is string => typeof name === 'string' && Boolean(name)) : [];
          const curUrl = draft.last_url || draft.start_url || '';
          const [curOrigin] = originOfParts(curUrl);
          const curRoute = curUrl ? observedTestIds.routeKey(curUrl) : '';
          const overlaySelector = locatorCss([probeMask?.selector, probeLayer?.selector].filter(Boolean));
          const modalTitle = String(probeMask?.title || probeLayer?.title || '').trim();
          const modalPhase = browserDraft.looksLikeLoginDraft(draft) || /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(curRoute)
            ? 'pre_login'
            : 'page';
          const effectivePid = projectId || draft.project_id || '';
          if (effectivePid && (probeMask || probeLayer)) {
            callKnowledgeSync('distillModalDismissal', effectivePid, {
              origin: curOrigin,
              route: curRoute,
              overlaySelector,
              title: modalTitle,
              dismissText: maskButtons[0] || '',
              dismissSelector: '',
              phase: modalPhase,
            }, null);
          }
          let autoDismissed = false;
          if (effectivePid) {
            const rtRules = callKnowledgeSync('lookupRuntimeRules', effectivePid, { url: curUrl, route: curRoute, overlaySelector }, null);
            const modalRules = extractRulesByKind(rtRules, 'modal_dismiss');
            const matchedRule = modalRules.find((rule) => {
              const rSel = String(rule.overlay_selector || rule.overlaySelector || '').trim();
              const rText = String(rule.dismiss_text || rule.dismissText || '').trim();
              if (rSel && overlaySelector && (overlaySelector.includes(rSel) || rSel.includes(overlaySelector))) return true;
              if (rText && maskButtons.some((btn: string) => btn.includes(rText) || rText.includes(btn))) return true;
              return Boolean((rule.dismiss_selector || rule.dismissSelector || rText) && (!rSel || !overlaySelector));
            }) || null;
            if (matchedRule) {
              const dismissSel = String(matchedRule.dismiss_selector || matchedRule.dismissSelector || '').trim();
              const dismissText = String(matchedRule.dismiss_text || matchedRule.dismissText || '').trim();
              const dismissArg = dismissSel ? toAgentSelector(dismissSel) : (dismissText ? `text=${dismissText}` : '');
              if (dismissArg) {
                const dismissOut = await agent.callAsync(browserSession, ['click', dismissArg], { check: false, timeout: 5 }).catch(() => null);
                if (dismissOut !== null) {
                  await pause(250);
                  try {
                    const retryRun = () => agent.callAsync(browserSession, prepared ? prepared.execArgs : callArgs, { timeout });
                    result = await retryRun();
                    autoDismissed = true;
                    kbApplied = {
                      kind: 'modal_dismiss',
                      ...(matchedRule.key ? { key: matchedRule.key } : {}),
                      ...(dismissText ? { dismiss_text: dismissText } : {}),
                      ...(overlaySelector ? { overlay_selector: overlaySelector } : {}),
                    };
                    callKnowledgeSync('distillModalDismissal', effectivePid, {
                      origin: curOrigin,
                      route: curRoute,
                      overlaySelector,
                      title: modalTitle,
                      dismissText: dismissText || maskButtons[0] || '',
                      dismissSelector: dismissSel,
                      phase: modalPhase,
                    }, null);
                  } catch { /* fall through to occluded error with diagnostics */ }
                }
              }
            }
          }
          if (!autoDismissed) {
            const maskHint = probeMask
              ? `；这一下没有点：目标被整页遮罩挡住${probeMask.title ? `，页面上开着弹窗「${probeMask.title}」` : '（页面上有弹窗或加载层）'}。先把弹窗或遮罩关闭${maskButtons.length ? `（它上面的按钮：${maskButtons.join('、')}，如 ["click","text=${maskButtons[0]}"]）` : '（["snapshot"] 找它上面的关闭按钮，通常在快照末尾）'}，再操作背后的目标元素；保持原会话，不要关闭重开浏览器。`
              : '；目标元素被遮罩或弹窗挡住（禁止猜测改点其他元素）：请先 ["snapshot"] 查看并关闭遮罩/弹窗后再操作目标元素。';
            (innerErr as AgentErrorWithMeta).autoskillCode = 'target_occluded';
            (innerErr as AgentErrorWithMeta).autoskillDiagnostics = {
              ...(probeMask ? { mask: probeMask } : (probeLayer ? { mask: probeLayer } : {})),
              ...(draft.active_frames?.at(-1)?.frame_url ? { active_frame_url: draft.active_frames.at(-1)?.frame_url } : {}),
            };
            (innerErr as AgentErrorWithMeta).autoskillHint = probeLayer
              ? `；目标在弹窗「${probeLayer.title}」后面，已被遮挡未执行点击。要操作弹窗里的控件：用快照里弹窗部分的 @eN${layerCss ? `，或 ["click","css=${layerCss} <你的选择器>"]` : ''}；要操作背后的页面请先关闭弹窗。`
              : maskHint;
            throw innerErr;
          }
        } else if (scope !== -1 && message.includes('did not match any element')) {
          const topRaw = await readOpenLayer(browserSession);
          const top = asRecord(topRaw) ? topRaw : null;
          const layerCss = locatorCss(top?.selector ? [top.selector] : null);
          if (layerCss && /^(dialog|\[role=["']?dialog["']?\])$/i.test(args[scope + 1] ?? '')) {
            result = await agent.callAsync(browserSession, args.with(scope + 1, layerCss), { timeout });
          } else {
            if (layerCss) (innerErr as AgentErrorWithMeta).autoskillHint = `；当前打开的弹窗容器是 ${layerCss}，用 ["snapshot","-s","${layerCss}"] 只看弹窗。`;
            throw innerErr;
          }
        } else {
          throw innerErr;
        }
      }
    } catch (error) {
      if (error instanceof agent.AgentError) {
        if (args[0] === 'close') {
          clearBrowserMode(browserSession);
          recentFrameContext.delete(browserSession);
          browserDraft.recordRawStep(browserSession, ['close'], draftMeta as unknown as Parameters<typeof browserDraft.recordRawStep>[2]);
        } else {
          const blocker = browserDraft.classifyEnvironmentBlocker(error, { op: args[0], projectId } as Parameters<typeof browserDraft.classifyEnvironmentBlocker>[1]);
          if (blocker) {
            browserDraft.recordBlocker(browserSession, blocker, draftMeta as unknown as Parameters<typeof browserDraft.recordBlocker>[2]);
            if (projectId) knowledgeSync.syncBlockerKnowledge(projectId, blocker);
          }
          // A browser that keeps timing out will not recover by retrying: open the gate so the model can deliver and stop.
          else if (/浏览器命令超时/.test(String(error.message)) && browserDraft.noteEnvFailure(browserSession) >= MAX_BROWSER_ENV_FAILURES) {
            browserDraft.recordBlocker(browserSession, {
              category: 'browser_unresponsive',
              reason: `浏览器连续 ${MAX_BROWSER_ENV_FAILURES} 次命令超时（最后一次：${args[0]}）`,
            }, draftMeta as unknown as Parameters<typeof browserDraft.recordBlocker>[2]);
          }
        }
        const errRoute = observedTestIds.routeKey(draft.last_url || draft.start_url || '');
        const activeFrameUrl = String(draft.active_frames?.at(-1)?.frame_url || recentFrameContext.get(browserSession)?.frameUrlPattern || '').trim();
        const errWithMeta = error as AgentErrorWithMeta;
        const errDiag = isRecord(errWithMeta.autoskillDiagnostics)
          ? errWithMeta.autoskillDiagnostics
          : (activeFrameUrl ? { active_frame_url: activeFrameUrl } : null);
        return browserErrorResponse(error, {
          projectId: projectId || draft.project_id || '',
          route: errRoute,
          target: String(args[1] || ''),
          diagnostics: (errDiag ?? undefined) as unknown as undefined,
        });
      }
      throw error;
    }

    let viewport1080 = Boolean(mode?.viewport_1080);
    if (!effectiveHeaded
      && ['open', 'navigate', 'goto'].includes(args[0] ?? '')
      && (hadInitialLaunch || !viewport1080)
      && !args.some((a: string) => ['--viewport', '--viewport-size'].includes(a.split('=', 1)[0] ?? ''))) {
      try {
        await agent.callAsync(browserSession, ['set', 'viewport', '1920', '1080'], { check: false, timeout: 15 });
        viewport1080 = true;
      } catch (error) {
        if (!(error instanceof agent.AgentError)) throw error;
      }
    }

    if (args[0] === 'close') {
      cancelBrowserIdleTimer(browserSession);
      clearBrowserMode(browserSession);
    } else {
      touchBrowserIdleTimer(browserSession);
      const newPid = agent.controllerPid(browserSession);
      if (hadInitialLaunch || newPid !== existingPid || viewport1080 !== Boolean(mode?.viewport_1080)) {
        writeBrowserMode(browserSession, newPid, effectiveHeaded, effectiveInsecure, viewport1080);
      }
    }

    if (args[0] === 'snapshot' && isRecord(result)) {
      if (isDshHost) await appendNestedFrames(browserSession, result);
      let snapUrl = typeof result.url === 'string' && /^https?:\/\//i.test(result.url) ? result.url : '';
      if (!snapUrl && typeof result.origin === 'string' && /^https?:\/\//i.test(result.origin)) {
        snapUrl = result.origin;
      }
      if (!snapUrl) {
        snapUrl = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 2 })
          .then((r: unknown) => (asRecord(r) && typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : ''))
          .catch(() => '');
      }
      const viewUrl = typeof result.origin === 'string' && result.origin ? result.origin : snapUrl;
      const noticed = leaveNotices.length + pageMessages.length ? { messages: [...leaveNotices, ...pageMessages] } : {};

      if (snapQuery?.isPartialSlice && typeof result.snapshot === 'string') {
        const known = pageViews.get(viewKey);
        const mergedRefs = browserDraft.updateRefs(browserSession, result, ['snapshot', '-c'], {
          silent: true,
          url: viewUrl,
          ...draftMeta,
        });
        await collectRawObserved(browserSession, projectId, { ...result, refs: mergedRefs }, draftMeta as unknown as Parameters<typeof browserDraft.recordBlocker>[2]);
        if (snapUrl) {
          browserDraft.updateSnapshot(browserSession, { url: snapUrl, ...draftMeta });
        }
        setPageView(viewKey, {
          url: viewUrl,
          lines: result.snapshot.split('\n'),
          text: result.snapshot,
          seen: known?.seen ?? null,
        });
        const sliced = sliceSnapshotInMemory(result.snapshot, snapQuery);
        const slicePayload = {
          ...(result.origin ? { origin: result.origin } : (viewUrl ? { origin: viewUrl } : {})),
          ...sliced,
          partial: true,
          full: false,
        };
        browserDraft.updateRefs(browserSession, slicePayload, args, {
          silent: false,
          url: viewUrl,
          ...draftMeta,
        });
        return { ok: true, data: { ...noticed, ...slicePayload }, ...pageViewBudget() };
      }

      const mergedRefs = browserDraft.updateRefs(
        browserSession,
        result,
        snapQuery?.full ? ['snapshot', '--full'] : callArgs,
        { url: viewUrl, ...draftMeta },
      );
      await collectRawObserved(browserSession, projectId, { ...result, refs: mergedRefs }, draftMeta as unknown as Parameters<typeof browserDraft.recordBlocker>[2]);
      if (snapUrl) {
        browserDraft.updateSnapshot(browserSession, { url: snapUrl, ...draftMeta });
      }
      if (isRecord(result) && Object.hasOwn(result, 'refs')) {
        const { refs: _omitted, ...clean } = result;
        result = clean;
      }
      if (fullView && isRecord(result) && typeof result.snapshot === 'string') {
        const known = pageViews.get(viewKey);
        const normPrev = typeof known?.seen === 'string' ? normalizeSnapshotText(known.seen) : '';
        const normNew = normalizeSnapshotText(result.snapshot);
        const snapshotHash = snapshotShortHash(normNew);
        const visibleCount = countVisibleSnapshotRefs(result.snapshot);
        setPageView(viewKey, {
          url: viewUrl,
          lines: result.snapshot.split('\n'),
          text: result.snapshot,
          seen: result.snapshot,
        });
        const isForceOrFull = Boolean(snapQuery?.full || snapQuery?.force || args.includes('--full') || args.includes('--force'));
        const sameUrl = Boolean(known?.url && viewUrl && sameSnapshotViewUrl(known.url, viewUrl));
        if (!isForceOrFull && normPrev && normPrev === normNew && sameUrl) {
          return {
            ok: true,
            data: {
              unchanged: true,
              url: viewUrl || snapUrl || String(result.origin || ''),
              origin: result.origin ?? viewUrl,
              snapshot_hash: snapshotHash,
              visible_count: visibleCount,
              message: '与上次快照一致（未变化），如需全文请传 --full 或 --grep',
              ...noticed,
            },
          };
        }
      }
      return {
        ok: true,
        data: { ...noticed, ...(isRecord(result) ? result : {}), ...(snapQuery?.full ? { full: true } : {}) },
        ...pageViewBudget(),
      };
    }

    const landedUrl = ['open', 'navigate', 'goto'].includes(args[0] ?? '') && isRecord(result) && typeof result.url === 'string'
      ? result.url
      : '';
    if (landedUrl.startsWith('chrome-error:')) {
      const blocker = browserDraft.classifyEnvironmentBlocker(landedUrl, { op: args[0], projectId, pageUrl: landedUrl } as Parameters<typeof browserDraft.classifyEnvironmentBlocker>[1]);
      if (blocker) browserDraft.recordBlocker(browserSession, blocker, draftMeta as unknown as Parameters<typeof browserDraft.recordBlocker>[2]);
    } else {
      browserDraft.recordRawStep(browserSession, prepared ? prepared.draftArgs : args, {
        locators: (prepared?.found?.locators ?? null) as unknown as null,
        destinationLocators: (prepared?.foundDest?.locators ?? null) as unknown as null,
        found: (prepared?.found ?? null) as unknown as null,
        context: (prepared?.found?.context ?? null) as unknown as null,
        startUrl: prepared?.preStartUrl ?? '',
        recordedValue: (prepared?.recordedValue ?? null) as unknown as null,
        focusHint: (prepared?.focusHint ?? null) as unknown as null,
        tokenValues: (prepared?.tokenValues ?? null) as unknown as null,
        secretsList: (prepared?.secretsList ?? null) as unknown as null,
        ...draftMeta,
        ...openBinding,
      } as unknown as Parameters<typeof browserDraft.recordRawStep>[2]);
      let postUrl = isRecord(result) && typeof result.url === 'string' && /^https?:\/\//i.test(result.url) ? result.url : '';
      // On the DSH path the page view read below supplies the URL: `get url` waits 30 s when the action raised a native dialog.
      if (!postUrl && !isDshHost && ['click', 'dblclick', 'press'].includes(args[0] ?? '')) {
        postUrl = await agent.callAsync(browserSession, ['get', 'url'], { check: false, timeout: 2 })
          .then((r: unknown) => (asRecord(r) && typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? r.url : ''))
          .catch(() => '');
      }
      if (postUrl) {
        browserDraft.updateSnapshot(browserSession, { url: postUrl, ...draftMeta });
      }
    }
    if (PAGE_VIEW_INVALIDATING_OPS.has(args[0] ?? '') || (!isDshHost && PAGE_CHANGE_OPS.has(args[0] ?? ''))) {
      pageViews.delete(viewKey);
    }

    if (kbApplied && isRecord(result)) result = { ...result, kb_applied: kbApplied };
    if (args[0] === 'frame') {
      const frameArg = String(args[1] || '').trim();
      if (!frameArg || /^(?:main|top|exit|parent)$/i.test(frameArg)) {
        recentFrameContext.delete(browserSession);
      } else {
        const curDraft = browserDraft.readDraft(browserSession);
        const { prefixActions, menuPath } = extractRecentNavFromDraft(curDraft as unknown as JsonRecord);
        setBoundedMap(recentFrameContext, browserSession, {
          route: observedTestIds.routeKey(curDraft.last_url || curDraft.start_url || ''),
          frameSelector: frameArg,
          frameUrlPattern: String((isRecord(result) && (result.url || result.frame_url)) || ''),
          entryUrl: curDraft.start_url || curDraft.last_url || '',
          menuPath,
          prefixActions,
        });
      }
    }
    if (isDshHost && args[0] === 'click' && preClickLayer) {
      const postDraft = browserDraft.readDraft(browserSession);
      const pid = projectId || postDraft.project_id || '';
      const curUrl = postDraft.last_url || postDraft.start_url || '';
      const [curOrigin] = originOfParts(curUrl);
      const curRoute = curUrl ? observedTestIds.routeKey(curUrl) : '';
      const phase = browserDraft.looksLikeLoginDraft(postDraft) || /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(curRoute)
        ? 'pre_login'
        : 'page';
      callKnowledgeSync('distillModalDismissal', pid, {
        origin: curOrigin,
        route: curRoute,
        overlaySelector: locatorCss(preClickLayer.selector ? [preClickLayer.selector] : null),
        title: String(preClickLayer.title || ''),
        dismissText: clickCandidateLabel,
        dismissSelector: locatorCss(prepared?.found?.locators),
        phase,
      }, null);
    }
    if (RAW_INTERACTIVE_OPS.has(args[0] ?? '') && args[0] !== 'dialog') {
      const postDraft = browserDraft.readDraft(browserSession);
      const pid = projectId || postDraft.project_id || '';
      const frameSeg = prepared?.found?.context?.findLast?.((seg) => seg?.kind === 'frame') || postDraft.active_frames?.at(-1) || null;
      const recentFrame = recentFrameContext.get(browserSession) || null;
      if (pid && (frameSeg || recentFrame)) {
        const curRoute = observedTestIds.routeKey(postDraft.last_url || postDraft.start_url || '');
        const frameFirstLoc = asRecord(frameSeg?.locators?.[0]) ? (frameSeg?.locators?.[0] as Record<string, unknown>) : null;
        const frameSelector = String(frameFirstLoc?.value || recentFrame?.frameSelector || '').trim();
        const frameUrlPattern = String(frameSeg?.frame_url || recentFrame?.frameUrlPattern || '').trim();
        const { prefixActions, menuPath } = extractRecentNavFromDraft(postDraft as unknown as JsonRecord);
        const anchor = String(prepared?.found?.name || '').trim();
        callKnowledgeSync('distillFrameMap', pid, {
          route: curRoute,
          menuPath: menuPath.length ? menuPath : (recentFrame?.menuPath || []),
          frameSelector,
          frameUrlPattern,
          verifiedAnchors: anchor ? [anchor.slice(0, 60)] : [],
        }, null);
        const navActions = prefixActions.length ? prefixActions : (recentFrame?.prefixActions || []);
        if (Array.isArray(navActions) && navActions.length) {
          callKnowledgeSync('distillNavPrefix', pid, {
            route: curRoute,
            module: '',
            prefixActions: navActions,
            frameSelector,
            entryUrl: recentFrame?.entryUrl || postDraft.start_url || '',
          }, null);
        }
      }
    }
    if (restarting && isRecord(result)) result = { ...result, restarted: true };
    if (isDshHost && (PAGE_CHANGE_OPS.has(args[0] ?? '') || args[0] === 'dialog') && isRecord(result)) {
      const filled = prepared?.execArgs?.[2];
      const { dialogOpened, ...shown } = result;
      result = {
        ...shown,
        ...(typeof filled === 'string' && filled !== args[2] && /\{\{\w+\}\}/.test(args[2] ?? '') ? { value: filled } : {}),
        ...await observePageChange(browserSession, args[0] ?? '', draftMeta, dialogOpened === true, { skipObserveChange }),
        ...(startsInLayer ? { note: `本条从弹窗「${startsInLayer.title}」已打开的状态开始；回放会从页面网址重新进入、没有这个弹窗。先 ["restart"] 再从头做本条。` } : {}),
      };
      const seenUrl = pageViews.get(viewKey)?.url ?? '';
      if (/^https?:\/\//i.test(seenUrl)) browserDraft.updateSnapshot(browserSession, { url: seenUrl, ...draftMeta });
    }
    if (leaveNotices.length && isRecord(result)) result = { ...result, messages: [...leaveNotices, ...(Array.isArray(result.messages) ? result.messages : [])] };
    // Opening a project that already has saved cases is a task being continued: name them so they are not tested again.
    if (isDshHost && !restarting && ['open', 'navigate', 'goto'].includes(args[0] ?? '') && isRecord(result)) {
      const resumed = projectId || browserDraft.readDraft(browserSession).project_id || '';
      const openedUrl = browserConfig.fromBrowserLoopbackUrl(String(result.url || args[1] || '').trim());
      const openedRoute = openedUrl ? observedTestIds.routeKey(openedUrl) : '';
      const titles = resumed ? [...new Set(savedCases(resumed).map((item) => String(item.title).slice(0, 30)))] : [];
      if (titles.length) {
        result = { ...result, saved_cases: titles.slice(0, 15), ...(titles.length > 15 ? { saved_total: titles.length } : {}), note: '历史资产仅供复用，本轮按清单执行，复测优先处理未通过项' };
      }
      const kbSummary = resumed ? knowledgeSync.summarizeProjectKnowledge(resumed) : null;
      const openRes: JsonRecord = { ...(isRecord(result) ? result : {}) };
      if (kbSummary) {
        openRes.knowledge = kbSummary;
      }
      const siteKnowledge = callKnowledgeSync('buildSiteKnowledgeDigest', resumed, { url: openedUrl, route: openedRoute, maxChars: 800 }, null);
      if (siteKnowledge) {
        openRes.site_knowledge = siteKnowledge;
      }
      const savedPaths = resumed ? listProjectNavigationPaths(resumed) : [];
      if (savedPaths.length) {
        openRes.saved_paths = savedPaths.slice(0, 20);
        if (openedRoute && !browserDraft.readDraft(browserSession)?.path) {
          const restored = findHistoricalNavigationPath(resumed, openedRoute, { viaFrame: false });
          if (restored) browserDraft.setPath(browserSession, restored);
        }
      }
      const savedPrefixes = buildSavedPrefixes(resumed, savedPaths, { url: openedUrl, route: openedRoute });
      if (Array.isArray(savedPrefixes) && savedPrefixes.length) {
        openRes.saved_prefixes = savedPrefixes;
      }
      result = openRes;
    }
    if (isDshHost && args[0] === 'eval' && isRecord(result)) {
      const evalSrc = `${args[1] || ''} ${stdinText || ''}`;
      if (/\.\s*click\s*\(|dispatchEvent\s*\(/.test(evalSrc)) {
        result = {
          ...result,
          hint: '提示：eval 注入的 DOM .click() 无法可靠触发 Vue/React 菜单路由，也不会被录进用例！遇到无 @eN 编号的菜单/标签/文字（如 StaticText "项目开发"），请直接调用 ["click", "text=项目开发"]（或 ["discover"] 返回的 click_target）一步完成真鼠标点击并录制。',
        };
      }
    }
    if (args[0] === 'screenshot' && isRecord(result)) {
      result = {
        ...result,
        usage: '截图仅作报告证据；纯文本无视觉模型禁止调用任何图片读取工具。看页面用 ["snapshot"]，验证码用 ["captcha", "auto", "<输入框@ref>"]。',
      };
    }
    const updatedDraft = browserDraft.readDraft(browserSession);
    const gateInfo = browserDraft.gateOfDraft(updatedDraft);
    if (gateInfo.gate === 'BLOCKED') {
      return { ok: true, data: result, gate: 'BLOCKED', can_stop: true };
    }
    return updatedDraft.write_ops > 0
      ? { ok: true, data: result, draft_steps: updatedDraft.steps.length, gate: gateInfo.gate, can_stop: gateInfo.can_stop, ...pageViewBudget() }
      : { ok: true, data: result, ...pageViewBudget() };
  });
}

