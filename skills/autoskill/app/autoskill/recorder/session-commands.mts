// Recorded command routing, live assertion evaluation, check guards, and browser batch execution.
import * as database from '../database.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as ui from '../replay/ui.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as agent from './agent.mts';
import { AttachedPage } from './context.mts';
import { compactDiscoverPayload, discoverPageControls } from './dom-discover.mts';
import { recordTurn, turnCommand } from './turn.mts';
import { browserAction, captureScreenshot, contextCommand, currentDoc, richTarget, scopedRead, tabCommand } from './session-actions.mts';
import { probePage, recordingLinks } from './session-discovery.mts';
import { PageProbe, asTarget, parseSpec, resolveTarget } from './session-locators.mts';
import { observeTabs, snapshot, syncTabs, waitReady } from './session-snapshot.mts';
import {
  DENIED,
  DENIED_FLAGS,
  RecordError,
  activeTabUrl,
  after,
  checkPageScope,
  current,
  errorCode,
  errorDetails,
  errorMessage,
  errorName,
  getLastSnapshotMeta,
  identity,
  isRecord,
  normUrl,
  readCurrentBrowserUrl,
  recordStep,
  recordVisitedUrl,
  saveRec,
  sessionName,
  type ContextSegment,
  type JsonRecord,
  type LocatorDef,
  type ProjectConfig,
  type RecordingState,
  type RecordingStep,
  type TabChange,
} from './session-state.mts';

interface RunRecordedCommandOptions {
  batch?: boolean;
  includeSnap?: boolean;
  snapOpts?: boolean | readonly unknown[] | JsonRecord | null;
  started?: number;
}

export async function runRecordedCommand(
  rec: RecordingState,
  args: string[],
  config: ProjectConfig,
  { batch = false, includeSnap = false, snapOpts = null, started = 0 }: RunRecordedCommandOptions = {},
): Promise<JsonRecord> {
  const [command = '', ...rest] = args;
  if (DENIED.has(command) || args.some((a) => DENIED_FLAGS.has(a.split('=', 1)[0] ?? ''))) {
    throw new RecordError(`录制中不能使用 ${command}：安装、升级、远程浏览器、网络与登录态由 autoskill 统一管理`);
  }
  if (rec.approved_entry && command !== 'open') checkPageScope(rec, activeTabUrl(rec) || readCurrentBrowserUrl());
  if (!batch && command === 'links') return after(rec, await recordingLinks(rec, rest, { baseUrl: config.base_url ?? '' }));
  if (!batch && command === 'probe') return after(rec, await probePage(rec, rest));
  if (!batch && command === 'discover') {
    const discovered = await (AttachedPage.open(sessionName(), rec, (attached) => discoverPageControls(attached as unknown as Parameters<typeof discoverPageControls>[0])) as Promise<JsonRecord>);
    const useCompact = !rest.includes('--full') && !rest.includes('--no-compact');
    return after(rec, useCompact ? compactDiscoverPayload(discovered) : discovered);
  }
  if (command === 'diag') {
    let recent = 20;
    for (let i = 0; i < rest.length; i += 1) {
      const tok = String(rest[i]);
      if (tok === '--recent') {
        const nextTok = String(rest[i + 1] ?? '');
        if (i + 1 >= rest.length || !/^[1-9]\d*$/.test(nextTok)) {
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
    const snapMeta = getLastSnapshotMeta(rec);
    if (batch) return { snapshot: tree, ...snapMeta };
    saveRec(rec);
    return after(rec, { snapshot: tree, ...snapMeta, doc: await currentDoc(rec) });
  }
  if (!batch && command === 'describe') {
    if (!rest.length) throw new RecordError('describe 需要目标，例如 @e5');
    const found = await resolveTarget(rec, rest[0] ?? '', true);
    return {
      element: found.tag, role: found.role, name: found.name,
      locators: found.locators.map((loc) => ir.describe_locator(loc)), locator_definitions: found.locators,
      context: rec.context ?? [], doc: await currentDoc(rec),
      use_as_target: found.locators.filter((loc) => !loc.xpath_anchor && !loc.nth).map((loc) => asTarget(loc.anchor ?? loc)),
    };
  }
  if (!batch && command === 'get' && rec.context?.length && rest.length === 1 && (rest[0] === 'url' || rest[0] === 'title')) {
    const doc = await currentDoc(rec);
    const key = rest[0];
    return after(rec, { result: { [key]: doc[key], doc } });
  }
  if (turnCommand(args)) {
    const { step, turn, data } = await (recordTurn(
      args,
      rec as unknown as Parameters<typeof recordTurn>[1],
      (fn) => AttachedPage.open(sessionName(), rec, fn as unknown as Parameters<typeof AttachedPage.open>[2]) as ReturnType<typeof fn>,
    ) as Promise<{ step: RecordingStep; turn: unknown; data: JsonRecord }>);
    rec.steps.push(step);
    rec.turn = turn;
    saveRec(rec);
    if (data.passed === false) throw new RecordError('本轮回复不符合预期', { code: 'assertion_failed' });
    return batch ? { result: data } : after(rec, { result: data });
  }
  if (['get', 'is', 'wait', 'screenshot', 'scroll', 'scrollintoview'].includes(command)) {
    const first = rest[0] ?? '';
    const isTargeted = (['get', 'is'].includes(command) && rest.length > 0 && !['url', 'title', 'cdp-url'].includes(first))
      || command === 'scrollintoview' || (command === 'wait' && rest.length > 0 && !/^\d+$/.test(first));
    if (isTargeted && (rec.context?.length || rest.some((t) => richTarget(t)))) {
      let res = await scopedRead(rec, command, rest);
      if (!batch && command === 'get' && isRecord(res)) res = { ...res, doc: await currentDoc(rec) };
      return batch ? { result: res } : after(rec, { result: res });
    }
    let result: unknown = command === 'screenshot' ? await captureScreenshot(rec, rest) : agent.call(sessionName(), args);
    if (command === 'wait' && rest.length && /^\d+$/.test(first)) result = { waited_ms: Number.parseInt(first, 10) };
    else if (!batch && command === 'get' && isRecord(result)) result = { ...result, doc: await currentDoc(rec) };
    return batch ? { result } : after(rec, { result });
  }

  if (
    ['fill', 'type', 'select', 'check', 'uncheck', 'upload'].includes(command)
    && !rec.plan_case_id
    && !rec.planned_case
    && !rec.as_login
    && !rec.explore
  ) {
    let activeSheet: { project?: unknown; cases?: Array<{ id?: unknown }> } | null = null;
    try {
      const plan = await import('../plan.mts');
      const shown = plan.show({ recording: true }) as unknown;
      if (isRecord(shown)) {
        activeSheet = {
          project: shown.project,
          cases: Array.isArray(shown.cases) ? (shown.cases as Array<{ id?: unknown }>) : undefined,
        };
      }
    } catch {
      activeSheet = null;
    }
    if (
      activeSheet
      && activeSheet.project === rec.project_id
      && Array.isArray(activeSheet.cases)
      && activeSheet.cases.length > 0
    ) {
      const firstId = String(activeSheet.cases[0]?.id || '<TC-编号>');
      throw new RecordError(
        `当前会话已冻结项目 ${rec.project_id} 的 ${activeSheet.cases.length} 条测试计划，禁止在未绑定 --plan 的录制中执行表单写操作（${command}）；请直接运行 record start ${rec.project_id} --plan ${firstId} 绑定正式用例后执行（纯探页请加 --explore）`,
        { code: 'MISSING_DESIGN_BINDING' },
      );
    }
  }

  const [step, earlyChange, recognized] = await browserAction(rec, command, rest, args, config);
  if (step === null) {
    const result = agent.call(sessionName(), args);
    const curUrl = activeTabUrl(rec) || readCurrentBrowserUrl();
    if (rec.approved_entry && curUrl) checkPageScope(rec, curUrl);
    if (curUrl) recordVisitedUrl(rec, curUrl);
    if (batch) return { ok: true, passthrough: true, command, result };
    saveRec(rec);
    return after(rec, { ok: true, passthrough: true, command, result }, { url: curUrl || null });
  }
  let change: TabChange | null = await observeTabs(rec, ['click', 'dblclick', 'press'].includes(command) ? 0.35 : 0);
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
    const curUrl = activeTabUrl(rec) || readCurrentBrowserUrl();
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

export interface BrowserCommandOptions {
  includeSnapshot?: boolean;
  snapshotOptions?: boolean | readonly unknown[] | JsonRecord | null;
}

export async function browser(
  argv: string[],
  { includeSnapshot = true, snapshotOptions = null }: BrowserCommandOptions = {},
): Promise<JsonRecord> {
  const started = performance.now();
  const rec = current(true);
  const args = Array.isArray(argv) ? [...argv] : [];
  let includeSnap = includeSnapshot;
  let snapOpts = snapshotOptions;
  while (args.length && (args[0] ?? '').startsWith('-')) {
    if (args[0] === '--no-snapshot') {
      includeSnap = false;
      args.shift();
    }
    else if (args[0] === '--delta') {
      snapOpts = { interactive: true, delta: true };
      args.shift();
    }
    else {
      break;
    }
  }
  if (!args.length) throw new RecordError('缺少浏览器命令，例如：autoskill browser click @e3');
  const config = projects.config(rec.project_id) as ProjectConfig;
  await syncTabs(rec);
  return await runRecordedCommand(rec, args, config, { batch: false, includeSnap, snapOpts, started });
}

export async function assertionLocators(
  rec: RecordingState,
  kind: string,
  tgt: string,
  { browserSession = null, useAsync = false, located = null }: {
    browserSession?: string | null;
    useAsync?: boolean;
    located?: { context?: ContextSegment[] } | null;
  } = {},
): Promise<LocatorDef[]> {
  const callOpts = { browserSession, useAsync };
  const parsed = await parseSpec(rec, tgt, true, { fetchBox: false, ...callOpts });
  const specified = parsed.locator;
  const explicit = !tgt.startsWith('@') ? (specified ?? null) : null;
  if (kind === 'count' || kind === 'min_count' || kind === 'table_sum_equals' || (kind === 'hidden' && specified)) {
    if (specified && located && parsed.framePath?.length) located.context = parsed.framePath;
    if (specified) return [specified];
    if (tgt.startsWith('@') && parsed.ref?.role) {
      return [{ by: 'role', role: parsed.ref.role, ...(parsed.ref.name ? { name: parsed.ref.name } : {}) }];
    }
    return [{ by: 'css', value: tgt }];
  }
  let found: LocatorDef[];
  try {
    const target = await resolveTarget(rec, tgt, true, callOpts);
    found = target.locators;
    if (located && target.context?.length) located.context = target.context;
    if (rec?.deep) return found;
  } catch (error: unknown) {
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

function checkLive(
  rec: RecordingState,
  step: RecordingStep,
  timeout: number,
  { browserSession = null, useAsync = false }: { browserSession?: string | null; useAsync?: boolean } = {},
): Promise<JsonRecord> {
  const sess = browserSession || sessionName();
  if (rec.context?.length) {
    return AttachedPage.open(
      sess,
      rec,
      (attached) => ui.check(
        new PageProbe(rec, attached as never, { browserSession: sess, useAsync }) as unknown as Parameters<typeof ui.check>[0],
        step as unknown as Parameters<typeof ui.check>[1],
        timeout,
      ),
      { useAsync },
    ) as Promise<JsonRecord>;
  }
  return ui.check(
    new PageProbe(rec, null, { browserSession: sess, useAsync }) as unknown as Parameters<typeof ui.check>[0],
    step as unknown as Parameters<typeof ui.check>[1],
    timeout,
  ) as Promise<JsonRecord>;
}

export interface EvaluateAssertionOptions {
  browserSession?: string | null;
  useAsync?: boolean;
  timeoutSeconds?: unknown;
  stableForSeconds?: number;
  mode?: string;
  transitionFrom?: unknown;
  defaultTimeout?: number;
  pagination?: unknown;
  variablesTargets?: unknown;
  variables?: unknown;
  valueKind?: string | null;
  tolerance?: unknown;
}

export async function evaluateAssertion(
  rec: RecordingState,
  kind: string,
  tgt: string | null,
  expected: unknown,
  attribute: string | null = null,
  {
    browserSession = null, useAsync = false, timeoutSeconds = null, stableForSeconds = 0,
    mode = 'eventually', transitionFrom = null, defaultTimeout = 5,
    pagination = null, variablesTargets = null, variables = null, valueKind = null, tolerance = null,
  }: EvaluateAssertionOptions = {},
): Promise<{ step: RecordingStep; outcome: JsonRecord }> {
  if (rec?.builtins && typeof rec.builtins === 'object') {
    ir.set_variables(rec.builtins);
  }
  const assertions = ir.ASSERTIONS as unknown as Record<string, [boolean, string[]]>;
  const spec = assertions[kind];
  if (!Object.hasOwn(assertions, kind) || !spec) {
    throw new RecordError(`断言类型只能是：${Object.keys(assertions).join(' ')}`);
  }
  const [needsTarget, required] = spec;
  const optionalTargetKinds = new Set(['appears', 'disappears', 'persisted', 'transition', 'task_completed']);
  let actualTarget: string | null = tgt;
  let actualExpected: unknown = expected;
  if (!needsTarget && !optionalTargetKinds.has(kind) && (actualExpected === null || actualExpected === undefined)) {
    actualExpected = actualTarget;
    actualTarget = null;
  }
  const step: RecordingStep = { assertion: kind };
  if (needsTarget || (optionalTargetKinds.has(kind) && actualTarget)) {
    if (!actualTarget) throw new RecordError(`${kind} 断言需要目标，例如 @e5、testid=toast 或 CSS 选择器`);
    const hasNonAscii = [...actualTarget].some((ch) => (ch.codePointAt(0) ?? 0) > 127);
    if (!actualTarget.startsWith('@') && !actualTarget.includes('=')
      && (hasNonAscii || (actualTarget.includes(' ') && !/[#.>[\]:]/.test(actualTarget)))) {
      throw new RecordError(`目标 '${actualTarget}' 不是有效元素选择器；核对页面正文请用 autoskill check contains body ${actualTarget}`);
    }
    const located: { context?: ContextSegment[] } = {};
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
  step.oracle = { source: 'explicit', declared_at: String(database.now()) };
  ir.validate({ start_url: '/', actions: [], assertions: [step] });
  const outcome = await checkLive(rec, step, defaultTimeout, { browserSession, useAsync });
  step.recording_result = { ...outcome, observed_at: String(database.now()) };
  return { step, outcome };
}

async function checkWithRec(
  rec: RecordingState,
  kind: string,
  tgt: string | null,
  expected: unknown,
  attribute: string | null = null,
  opts: EvaluateAssertionOptions = {},
): Promise<JsonRecord> {
  const config = projects.config(rec.project_id) as ProjectConfig;
  const defaultTimeout = Number(config.timeout_seconds ?? 20);
  const { step, outcome } = await evaluateAssertion(rec, kind, tgt, expected, attribute, { ...opts, defaultTimeout });
  const recorded = recordStep(rec, step);
  return { ...recorded, ...outcome, status: outcome.passed ? 'Pass' : 'Fail', note: '已保存期望和现场结果；回放仍使用声明的期望' };
}

export function assertCheckAllowed(rec: RecordingState, curUrl: string): void {
  if (rec.approved_entry) checkPageScope(rec, curUrl);
  const lastProbe = rec.last_probe;
  if (lastProbe && typeof lastProbe === 'object' && !lastProbe.matched && lastProbe.url === normUrl(curUrl)) {
    const back = rec.approved_entry ? ` 或 browser open ${rec.approved_entry} 返回授权入口` : '';
    throw new RecordError(`当前页经 probe 核对未命中 ${JSON.stringify(lastProbe.misses)}，请换候选链接${back}，不要在未命中页面写入正式断言`);
  }
}

export async function check(
  kind: string,
  tgt: string | null,
  expected: unknown,
  attribute: string | null = null,
  opts: EvaluateAssertionOptions = {},
): Promise<JsonRecord> {
  const started = performance.now();
  const rec = current(true);
  await syncTabs(rec);
  assertCheckAllowed(rec, activeTabUrl(rec) || readCurrentBrowserUrl());
  const outcome = await checkWithRec(rec, kind, tgt, expected, attribute, opts);
  runtimeLog.emit(outcome.passed ? 'info' : 'warn', 'recorder', 'record.check', {
    project_id: rec.project_id, ms: runtimeLog.elapsedMs(started), status: outcome.status,
    meta: { kind, step: rec.steps?.length ?? 0 },
  });
  return outcome;
}

function batchBrowserArgv(item: JsonRecord): string[] {
  if (Object.hasOwn(item, 'browser')) {
    const argv = item.browser;
    if (!Array.isArray(argv) || !argv.length || !argv.every((p): p is string => typeof p === 'string')) {
      throw new RecordError('batch 中 browser 字段必须是非空字符串数组');
    }
    return argv;
  }
  if (typeof item.action !== 'string' || !item.action.trim()) throw new RecordError('batch 每项必须包含 action、browser 或 check');
  const argv = [item.action.trim()];
  for (const key of ['target', 'value']) {
    if (Object.hasOwn(item, key) && item[key] !== null && item[key] !== undefined) argv.push(String(item[key]));
  }
  if (Array.isArray(item.args)) {
    for (const part of item.args) {
      argv.push(String(part));
    }
  }
  return argv;
}

export async function browserBatch(
  steps: unknown[],
  { includeSnapshot = true, delta = false }: { includeSnapshot?: boolean; delta?: boolean } = {},
): Promise<[JsonRecord, number]> {
  const started = performance.now();
  if (!Array.isArray(steps) || !steps.length) {
    throw new RecordError('browser batch 需要非空 JSON 步骤数组；最小合法样例：[{"action":"fill","target":"@e2","value":"..."},{"check":"visible","target":"testid=ok"}]');
  }
  const rec = current(true);
  const config = projects.config(rec.project_id) as ProjectConfig;
  await syncTabs(rec);
  const completed: JsonRecord[] = [];
  let failedIndex: number | null = null;
  let failureError: string | null = null;
  let failureCode: string | null = null;
  let failureDetails: JsonRecord | null = null;
  let exitCode = 0;
  let lastSnapshotTree: unknown = null;
  let lastWasSnapshot = false;

  for (let index = 0; index < steps.length; index += 1) {
    const item = steps[index];
    if (!isRecord(item)) {
      failedIndex = index;
      failureError = `第 ${index + 1} 项必须是 JSON 对象`;
      exitCode = 2;
      break;
    }
    try {
      if (Object.hasOwn(item, 'check')) {
        lastWasSnapshot = false;
        assertCheckAllowed(rec, activeTabUrl(rec) || readCurrentBrowserUrl());
        const rawExpected = item.expected ?? item.summary_target ?? item.expression ?? null;
        const outcome = await checkWithRec(
          rec,
          String(item.check),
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
            valueKind: typeof item.value_kind === 'string' ? item.value_kind : null,
            tolerance: item.tolerance ?? null,
          },
        );
        const { note: _omitted, ...compactOutcome } = outcome;
        completed.push({ index, kind: 'check', ...compactOutcome });
        if (outcome.passed === false) {
          failedIndex = index;
          exitCode = 1;
          break;
        }
      } else {
        const argv = batchBrowserArgv(item);
        const outcome = await runRecordedCommand(rec, argv, config, { batch: true });
        lastWasSnapshot = argv[0] === 'snapshot' && Object.hasOwn(outcome, 'snapshot');
        if (lastWasSnapshot) lastSnapshotTree = outcome.snapshot;
        completed.push({ index, kind: 'browser', ...outcome });
      }
    } catch (error: unknown) {
      if (!(error instanceof RecordError || error instanceof agent.AgentError || errorName(error) === 'ValueError')) {
        saveRec(rec);
        throw error;
      }
      failedIndex = index;
      failureError = errorMessage(error);
      failureCode = errorCode(error) ?? null;
      exitCode = 2;
      const details = errorDetails(error);
      failureDetails = details && Object.keys(details).length ? details : null;
      break;
    }
  }

  let tree: unknown = null;
  if (exitCode === 0 && lastWasSnapshot) {
    tree = lastSnapshotTree;
    const lastEntry = completed.at(-1);
    if (lastEntry) completed[completed.length - 1] = { index: lastEntry.index, kind: 'browser', snapshot_returned: true };
  } else if (includeSnapshot && (exitCode === 0 || failureCode !== 'browser_session_lost')) {
    try {
      tree = await snapshot(rec, delta ? { interactive: true, delta: true } : true);
    } catch (error: unknown) {
      if (exitCode === 0) {
        saveRec(rec);
        throw error;
      }
    }
  }
  for (let i = 0; i < completed.length; i += 1) {
    const entry = completed[i];
    if (entry && typeof entry.snapshot === 'string') {
      const { snapshot: _omittedSnapshot, ...restEntry } = entry;
      completed[i] = { ...restEntry, snapshot_returned: true, omitted: true };
    }
  }
  saveRec(rec);
  const payload: JsonRecord = {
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
