// Recording session lifecycle: launch, start, undo, status, cancel, step compaction, design binding, and stop.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { chrome, displayProblem, headed } from '../browser-config.mts';
import * as candidatePublication from '../candidate-publication.mts';
import { extractSteps, missingFunctionalFields, technicalSteps } from '../case-document.mts';
import * as dataRefs from '../data-refs.mts';
import * as database from '../database.mts';
import * as executionInputs from '../execution-inputs.mts';
import { withProjectLock } from '../locking.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import { PlaywrightDriver } from '../replay/playwright-driver.mts';
import * as ui from '../replay/ui.mts';
import * as runtimeLog from '../runtime-log.mts';
import * as sessions from '../sessions.mts';
import * as taskContext from '../task-context.mts';
import {
  assertFormalRecordingStop,
  assertNoExploratoryPackaging,
  assertNoPostHocDesign,
} from '../testing/execution-policy.mts';
import * as agent from './agent.mts';
import * as capture from './capture.mts';
import * as compiler from './compile.mts';
import { AttachedPage } from './context.mts';
import * as networkEvidence from './network-evidence.mts';
import { fitWindow, settlePostLoginModals } from './session-actions.mts';
import { PageProbe } from './session-locators.mts';
import { observeTabs, openUrl, pageState, settledSnapshot, snapshot } from './session-snapshot.mts';
import {
  RecordError,
  checkPageScope,
  createRecordingBuiltins,
  current,
  errorMessage,
  identity,
  isRecord,
  normUrl,
  readCurrentBrowserUrl,
  recFile,
  recordingDir,
  relative,
  retainRecording,
  sameOriginOrHttpsUpgrade,
  saveRec,
  sessionName,
  setupSummary,
  unlinkIfPresent,
  type JsonRecord,
  type NetworkEvidence,
  type PageStateResult,
  type PlanSnapshot,
  type PlannedCaseRow,
  type ProjectConfig,
  type RecordingState,
  type RecordingStep,
  type SetupResultItem,
  type TestCaseDocument,
} from './session-state.mts';

export function launchBrowserArgs(
  config: ProjectConfig,
  stateFile: string | null,
  approvedEntry: string | null = null,
  browserName: string | null = null,
): { launch: JsonRecord; initial: string[] } {
  const launch = agent.launchArgs(config.allowed_origins, stateFile, ir.ignore_https_errors(config), browserName) as JsonRecord;
  if (approvedEntry) launch.origin = new URL(approvedEntry).origin;
  return { launch, initial: ['tab', 'list'] };
}

function launchBrowser(config: ProjectConfig, stateFile: string | null, approvedEntry: string | null = null): void {
  const problem = displayProblem(headed());
  if (problem) throw new RecordError(problem);
  const browsers: Array<string | null> = [...new Set([chrome(), chrome({ bundled: true })].filter(Boolean) as string[])];
  if (!browsers.length) browsers.push(null);
  for (let i = 0; i < browsers.length; i += 1) {
    const { launch, initial } = launchBrowserArgs(config, stateFile, approvedEntry, browsers[i] ?? null);
    try {
      agent.call(sessionName(), initial, { launch, timeout: 90 } as unknown as Parameters<typeof agent.call>[2]);
      break;
    } catch (error: unknown) {
      if (!(error instanceof agent.AgentError)) throw error;
      agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
      if (i === browsers.length - 1) throw new RecordError(String(agent.launchProblem(error)));
    }
  }
}

interface SetupStage {
  case_id?: string;
  revision?: unknown;
  content_hash?: unknown;
  automation: JsonRecord;
}

function reuseStages(
  projectId: string,
  caseId: string,
  loginCase: string | null,
  login: boolean,
): [SetupStage[], string | null] {
  const c = projects.getCase(projectId, caseId) as JsonRecord;
  const extensions = isRecord(c.extensions) ? c.extensions : {};
  if (c.kind !== 'ui' || c.lifecycle !== 'active') throw new RecordError('同页前置需要当前项目中有效的可复用页面用例');
  const oracle = isRecord(extensions.oracle) ? extensions.oracle : null;
  const functionalDesign = isRecord(extensions.functional_design) ? extensions.functional_design : null;
  if (extensions.postconditions || oracle?.source === 'observation' || functionalDesign?.state === 'unmapped') {
    throw new RecordError('此用例需要独立工作流验证，不能仅执行其页面步骤来准备现场');
  }
  const dependencies = projects.dependsOn(c) as string[];
  if (dependencies.some((dep) => dep !== loginCase)) throw new RecordError('此用例还有登录之外的用例依赖。请先使用原工作流执行这些依赖');
  if (dependencies.length && !login) throw new RecordError('此用例依赖项目登录，不能在 --no-login 下执行');
  const automation = isRecord(extensions.automation) ? extensions.automation : {};
  ir.validate(automation);
  const flow = Object.fromEntries(Object.entries(automation).filter(([k]) => k !== 'setup_cases'));
  ir.validate_setup(flow);
  const existingSetups = Array.isArray(automation.setup_cases) ? (automation.setup_cases as SetupStage[]) : [];
  const stages: SetupStage[] = [
    ...existingSetups,
    { case_id: caseId, revision: c.revision, content_hash: executionInputs.contentHash(c), automation: flow },
  ];
  const managedLogin = dependencies.length && stages.every((s) => s.case_id !== loginCase) ? loginCase : null;
  return [stages, managedLogin];
}

type CaptureHandleLike = Parameters<typeof capture.stop>[0];

async function prepareReuse(rec: RecordingState, config: ProjectConfig): Promise<PageStateResult> {
  const stages = rec.setup_cases ?? [];
  const receiptsPath = join(recordingDir(), 'setups', randomUUID().replaceAll('-', ''));
  rec.setup_status = 'running';
  rec.setup_evidence = String(dataRefs.store(receiptsPath));
  saveRec(rec);
  const receipts = await (AttachedPage.open(sessionName(), rec, async (attached) => {
    const attachedPage = attached.page;
    if (!attachedPage) throw new RecordError('无法附加到当前浏览器页面以执行前置步骤');
    const driver = await PlaywrightDriver.attached(attachedPage as unknown as Parameters<typeof PlaywrightDriver.attached>[0], config);
    const out = (await ui.runSetup(
      driver as unknown as Parameters<typeof ui.runSetup>[0],
      stages as unknown as Parameters<typeof ui.runSetup>[1],
      config,
      receiptsPath,
      'recording.png',
    )) as SetupResultItem[];
    const lastItem = out.at(-1);
    if (lastItem && lastItem.status === 'Pass' && attachedPage.context().pages().length !== 1) {
      lastItem.status = 'Blocked';
      lastItem.reason = '前置改变了标签页数量，无法确认原页面的接续状态';
    }
    return out;
  }) as Promise<SetupResultItem[]>);
  executionInputs.writeJson(join(receiptsPath, 'receipt.json'), receipts);
  rec.setup_results = receipts.map((item) => ({
    case_id: item.case_id,
    revision: typeof item.revision === 'number' ? item.revision : undefined,
    content_hash: item.content_hash,
    status: item.status,
  }));
  const last = receipts.at(-1);
  if (!last || last.status !== 'Pass') {
    unlinkIfPresent(recFile());
    throw new RecordError(`前置用例 ${last?.case_id ?? ''} 未通过：${last?.reason || last?.status || 'unknown'}。执行证据：${rec.setup_evidence}`);
  }
  rec.setup_status = 'verified';
  saveRec(rec);
  return { url: await Promise.resolve(new PageProbe().url()), state: 'complete', password: false, slow: false, seconds: 0 };
}

export function shouldReuseLiveBrowser(
  rec: RecordingState | null | undefined,
  stateFile: string | null | undefined,
  curState: PageStateResult | null = null,
): boolean {
  if (!rec || rec.as_login || rec.setup_cases?.length) return false;
  // NEVER reuse live browser (nor delete stateFile) when a stateFile must be applied
  // (e.g., saved login state, freshly run managed login, or transitioning from --no-login).
  if (stateFile) return false;
  // NEVER reuse a live page that is stuck on a login/password form.
  if (curState?.password === true) return false;
  return true;
}

async function openRecording(
  rec: RecordingState,
  config: ProjectConfig,
  startUrl: string,
  stateFile: string | null,
): Promise<PageStateResult> {
  const canReuseLive = shouldReuseLiveBrowser(rec, stateFile)
    && agent.call(sessionName(), ['tab', 'list'], { check: false, timeout: 10 }) !== null;
  let networkCapture: CaptureHandleLike = null;
  let page: PageStateResult | null = null;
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
  } catch (error: unknown) {
    await capture.stop(networkCapture);
    agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    if (rec.setup_status === 'verified') {
      rec.setup_status = 'interrupted';
      saveRec(rec);
    }
    throw error;
  } finally {
    if (stateFile) unlinkIfPresent(stateFile);
  }
  rec.network_capture = networkCapture;
  if (rec.setup_cases?.length) saveRec(rec);
  return page ?? { url: startUrl, state: '', password: false };
}

function loginScope(config: ProjectConfig): [string, string, string] {
  const envFn = projects.environment_of as unknown as (cfg: ProjectConfig, name: string | null, required: boolean) => JsonRecord | null;
  const acctFn = projects.account_of as unknown as (cfg: ProjectConfig, env: JsonRecord | null, name: string | null, required: boolean, fallback: boolean) => JsonRecord | null;
  const environment = envFn(config, null, true);
  const account = acctFn(config, environment, null, true, false);
  return [
    String(account?.platform_id || environment?.platform_id || ''),
    String(environment?.id || ''),
    String(account?.id || ''),
  ];
}

function loadScopedUi(projectId: string, config: ProjectConfig): JsonRecord {
  const [platformId, envId, accountId] = loginScope(config);
  const saved = (platformId || accountId
    ? sessions.load(projectId, { platform_id: platformId, environment_id: envId, account_id: accountId })
    : sessions.load(projectId)) as JsonRecord;
  return isRecord(saved.ui) && Object.keys(saved.ui).length ? saved.ui : {};
}

interface RunnerModuleLike {
  create(projectId: string, caseIds: string[], engine: string, opts: JsonRecord): Promise<{ id: string | number }>;
  execute(runId: string | number): Promise<{ status: string }>;
  planFolder(file: unknown): string;
}

export async function runManagedLogin(
  projectId: string,
  managedLogin: string,
  config: ProjectConfig,
  runnerMod?: RunnerModuleLike | null,
): Promise<string> {
  const runner = (runnerMod ?? (await import('../runner.mts'))) as unknown as RunnerModuleLike;
  const run = await runner.create(projectId, [managedLogin], 'playwright', { trigger: 'login' });
  const outcome = await runner.execute(run.id);
  if (outcome.status !== 'Pass') {
    const dbOne = database.one as unknown as (sql: string, args: unknown[]) => JsonRecord | null;
    const row = dbOne('SELECT reason FROM results WHERE run_id = ? ORDER BY id DESC', [run.id]);
    throw new RecordError(`自动登录没有成功，录制未开始：${String(row?.reason || '请检查登录用例和凭据')}`);
  }
  const stateFile = join(recordingDir(), 'recording-state.json');
  const rawUi = loadScopedUi(projectId, config);
  const adaptedUi = Object.keys(rawUi).length && config?.base_url ? sessions.cloneStateForOrigin(rawUi, config.base_url) : rawUi;
  writeFileSync(stateFile, JSON.stringify(adaptedUi), 'utf-8');
  return stateFile;
}

function annotateStartResult(
  result: JsonRecord,
  page: PageStateResult,
  rec: RecordingState,
  config: ProjectConfig,
  stages: SetupStage[],
  startUrl: string,
  asLogin: boolean,
  usedLogin: boolean,
  notes: string[],
): void {
  const seconds = page.seconds ?? 0;
  if (page.slow) {
    notes.push(`页面加载很慢，等了 ${seconds.toFixed(0)} 秒仍未完全加载，已继续；元素可能还没出齐，必要时再运行 autoskill browser snapshot`);
  } else if (seconds >= 20) {
    notes.push(`页面加载用了 ${seconds.toFixed(0)} 秒`);
  }
  if (!stages.length && relative(page.url, config.base_url).replace(/\/+$/, '') !== String(rec.start_url ?? '').replace(/\/+$/, '')) {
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

interface PlanModuleLike {
  show(opts: JsonRecord): PlanSnapshot | null;
  _source_hash(row: PlannedCaseRow): unknown;
  bindExecution?: (...args: unknown[]) => JsonRecord;
  bind_execution?: (...args: unknown[]) => JsonRecord;
  sync(opts: JsonRecord): unknown;
}

interface PlanExecModuleLike {
  _design_hash?: (row: PlannedCaseRow) => string;
}

async function snapshotPlan(planMod: PlanModuleLike | null = null): Promise<PlanSnapshot | null> {
  try {
    const plan = (planMod ?? (await import('../plan.mts'))) as unknown as PlanModuleLike;
    const sheet = plan.show({ recording: true });
    if (!sheet) return null;
    const out: JsonRecord = {};
    for (const key of ['task_id', 'draft_task_id', 'design_version', 'design_hash', 'excel', 'project', 'cases']) {
      if (Object.hasOwn(sheet, key)) out[key] = sheet[key];
    }
    return out as unknown as PlanSnapshot;
  } catch {
    return null;
  }
}

async function handlePreviousRecordingOnStart(
  projectId: string,
  { planCase, asLogin, isExplore }: { planCase: string | null; asLogin: boolean; isExplore: boolean },
  notes: string[],
): Promise<void> {
  const previous = current(false);
  if (!previous) return;
  if (previous.setup_status && ['running', 'verified', 'interrupted'].includes(previous.setup_status)) {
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
  let evidence: NetworkEvidence | null = null;
  try {
    evidence = (await capture.stop(previous.network_capture as CaptureHandleLike)) as NetworkEvidence | null;
  } finally {
    if (hasLivePage && !canAutoTransition) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
  }
  previous.network_evidence = evidence;
  if (canAutoTransition) {
    capture.discard(previous.network_capture as CaptureHandleLike, recordingDir());
    unlinkIfPresent(recFile());
    notes.push(`已自动关闭上一轮未绑定的探索会话（共 ${previous.steps.length} 步）并切换至当前录制`);
    return;
  }
  const retained = retainRecording(previous);
  unlinkIfPresent(recFile());
  notes.push(`上次录制的浏览器已关闭；原 ${previous.steps.length} 步和网络来源已保留：${retained}`);
}

export interface StartRecordingOptions {
  login?: boolean;
  asLogin?: boolean;
  explore?: boolean;
  mode?: string | null;
  url?: string | null;
  reuse?: string | null;
  planCase?: string | null;
  explicitHeaded?: boolean;
  planMod?: PlanModuleLike | null;
  planExecMod?: PlanExecModuleLike | null;
  runnerMod?: RunnerModuleLike | null;
}

export async function start(
  projectId: string,
  {
    login = true, asLogin = false, explore = false, mode = null, url = null, reuse = null, planCase = null,
    explicitHeaded = false, planMod = null, planExecMod = null, runnerMod = null,
  }: StartRecordingOptions = {},
): Promise<JsonRecord> {
  const started = performance.now();
  const isExplore = Boolean(explore || mode === 'explore');
  const planAtStart = await snapshotPlan(planMod);
  let plannedRow: PlannedCaseRow | null = null;
  let boundDesignHash: string | null = null;
  let boundRowHash: string | null = null;
  if (planCase) {
    if (!planAtStart || planAtStart.project !== projectId) {
      throw new RecordError('当前会话没有该项目的用例草稿，请保留 plan write 所用的 --session');
    }
    plannedRow = planAtStart.cases.find((row) => row.id === planCase) ?? null;
    if (!plannedRow) {
      throw new RecordError(`用例草稿中没有编号 ${planCase}；可用编号：${planAtStart.cases.map((row) => row.id).join(', ')}`);
    }
    const planExec = (planExecMod ?? (await import('../plan-execution.mts'))) as unknown as PlanExecModuleLike;
    boundRowHash = typeof planExec._design_hash === 'function'
      ? planExec._design_hash(plannedRow)
      : String(executionInputs.contentHash(plannedRow));
    boundDesignHash = planAtStart.design_hash || boundRowHash;
  }
  const notes: string[] = [];
  await handlePreviousRecordingOnStart(projectId, { planCase, asLogin, isExplore }, notes);

  const info = projects.get(projectId) as JsonRecord;
  const config = projects.config(projectId) as ProjectConfig;
  const auth = projects.auth(projectId) as JsonRecord;
  if (reuse && (url || asLogin)) throw new RecordError('使用 --reuse 时从已有用例开始，不能同时指定 --url 或 --as-login');
  if (planCase && asLogin) throw new RecordError('录制登录流程（--as-login）时，不能同时指定业务用例编号 --plan');
  const loginCase = typeof auth.ui_case === 'string' ? auth.ui_case : null;
  const [stages, managedLogin] = reuse ? reuseStages(projectId, reuse, loginCase, login) : [[], login && !asLogin ? loginCase : null];
  const loginCaseExtensions = managedLogin && !stages.length && !url
    ? (projects.getCase(projectId, managedLogin) as JsonRecord | null)?.extensions
    : null;
  const landing = isRecord(loginCaseExtensions) && typeof loginCaseExtensions.login_landing_path === 'string'
    ? loginCaseExtensions.login_landing_path
    : null;
  const sessionUrl = !url && !asLogin && !stages.length ? (taskContext.getTargetUrl(paths.localPath(), projectId) as string | null) : null;
  const validSessionUrl = sessionUrl && sameOriginOrHttpsUpgrade(sessionUrl, config.base_url) ? sessionUrl : null;
  const firstStageStart = stages[0]?.automation?.start_url;
  const startUrl = String(ir.absolute_url(String(stages.length ? (firstStageStart ?? '') : (url || validSessionUrl || landing || info.start_url || '')), config.base_url));
  ir.check_origin(startUrl, config.allowed_origins);
  let approvedEntry: string | null = null;
  if (planCase) {
    const baseEntry = String(ir.absolute_url(String(info.start_url ?? ''), config.base_url));
    const landingEntry = landing ? String(ir.absolute_url(landing, config.base_url)) : null;
    approvedEntry = landingEntry || baseEntry;
    if (!/^https?:\/\//i.test(approvedEntry) || !sameOriginOrHttpsUpgrade(startUrl, approvedEntry)) {
      throw new RecordError('正式用例录制必须从项目允许的同源站点地址开始');
    }
  }

  let usedLogin = false;
  let note = '';
  let stateFile: string | null = null;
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
  const rec: RecordingState = {
    project_id: projectId, session_id: taskContext.sessionId() as string | number | null, started_at: String(database.now()),
    start_url: relative(startUrl, config.base_url), steps: [], refs: {}, secrets: [],
    used_login: usedLogin, as_login: asLogin, setup_cases: stages,
    rand: randomBytes(3).toString('hex'), builtins, plan_at_start: planAtStart, headed: headed(),
  };
  if (explicitHeaded) rec.explicit_headed = true;
  if (url) rec.explicit_url = true;
  if (isExplore) {
    rec.explore = true;
    rec.mode = 'explore';
  }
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
  if (reusedSavedLogin && !stages.length && page.password && managedLogin) {
    await capture.stop(rec.network_capture as CaptureHandleLike);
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
  if (rec.approved_entry) checkPageScope(rec, readCurrentBrowserUrl());
  if ((usedLogin || stages.length) && !asLogin) {
    await settlePostLoginModals();
  }
  let tree = await settledSnapshot(rec);
  if ((usedLogin || stages.length) && !asLogin && /\[occluded:[^\]]*(?:shade|layer|modal|dialog|overlay|mask)/i.test(tree)) {
    if ((await settlePostLoginModals()) > 0) tree = await snapshot(rec);
  }
  saveRec(rec);
  page = { ...page, ...pageState() };
  const result: JsonRecord = {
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
  const setupObj = isRecord(result.setup) ? result.setup : null;
  runtimeLog.info('recorder', 'record.start', {
    project_id: projectId, ms: runtimeLog.elapsedMs(started),
    meta: { as_login: asLogin, reuse: reuse || '', setup: setupObj?.status ?? 'ready' },
  });
  return result;
}

export function undo(): JsonRecord {
  const rec = current(true);
  if (!rec.steps.length) throw new RecordError('还没有记录任何步骤');
  const removed = rec.steps.pop();
  if (!removed) throw new RecordError('还没有记录任何步骤');
  if (removed.op === 'ai_turn' || removed.turn_id) {
    Reflect.deleteProperty(rec, 'turn');
  }
  const prevWithCtx = [...rec.steps].reverse().find((step) => Array.isArray(step?.context));
  if (!rec.steps.length) {
    rec.context = [];
  } else if (Array.isArray(removed.context)) {
    rec.context = prevWithCtx?.context ? structuredClone(prevWithCtx.context) : [];
  }
  saveRec(rec);
  return { removed: ir.describe(removed), remaining: rec.steps.length, note: '只撤销了记录；页面上已经发生的操作不会回退' };
}

export function status(): JsonRecord {
  const rec = current(false);
  if (!rec) return { recording: false };
  return {
    recording: true, project: rec.project_id, started_at: rec.started_at, start_url: rec.start_url,
    steps: rec.steps.map((s) => ir.describe(s)), context: rec.context ?? [],
    ...identity(rec), ...setupSummary(rec),
  };
}

export async function cancel(): Promise<JsonRecord> {
  const rec = current(false);
  const handle = (rec?.network_capture ?? null) as CaptureHandleLike;
  let evidence: NetworkEvidence;
  try {
    evidence = (await capture.stop(handle)) as NetworkEvidence;
  } finally {
    agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
  }
  const existed = existsSync(recFile());
  const retained = rec && (evidence.error || rec.planned_case) ? retainRecording({ ...rec, network_evidence: evidence }) : null;
  unlinkIfPresent(recFile());
  if (!retained) capture.discard(handle, recordingDir());
  if (existed || rec) runtimeLog.info('recorder', 'record.cancel', { project_id: rec?.project_id ?? null, meta: { steps: rec?.steps?.length ?? 0 } });
  return { cancelled: existed, ...(retained ? { retained_recording: retained, notes: evidence.error ? [evidence.error] : [] } : {}) };
}

function stepPassed(step: RecordingStep): boolean | null {
  if (!step.assertion) return null;
  if (step.recording_result && typeof step.recording_result === 'object' && Object.hasOwn(step.recording_result, 'passed')) {
    return Boolean(step.recording_result.passed);
  }
  return Object.hasOwn(step, 'passed') ? Boolean(step.passed) : true;
}

function fillTargetSignature(step: RecordingStep): string | null {
  if (step?.action !== 'fill') return null;
  const ctx = JSON.stringify(step.context ?? []);
  if (Array.isArray(step.locators) && step.locators.length > 0) return `loc:${ctx}:${JSON.stringify(step.locators)}`;
  if (!Array.isArray(step.locators) || step.locators.length === 0) {
    if (typeof step.selector === 'string' && step.selector.trim()) return `sel:${ctx}:${step.selector.trim()}`;
    if (typeof step.target === 'string' && step.target.trim()) return `tgt:${ctx}:${step.target.trim()}`;
  }
  return null;
}

export function compactReplaySteps(rec: Pick<RecordingState, 'steps' | 'start_url' | 'approved_entry'>): RecordingStep[] {
  let steps = [...(rec.steps ?? [])];
  if (!steps.length) return steps;
  const startRel = normUrl(rec.start_url ?? '');
  const approved = normUrl(rec.approved_entry ?? '');
  const writeActions = new Set(['fill', 'type', 'select', 'check', 'uncheck', 'captcha', 'upload', 'dialog']);
  let lastResetIdx = -1;
  let seenPassingCheck = false;
  let seenWriteAction = false;
  steps.forEach((step, idx) => {
    if (stepPassed(step) === true) seenPassingCheck = true;
    if (step.action && writeActions.has(step.action)) seenWriteAction = true;
    if (!seenPassingCheck && !seenWriteAction && (step.action === 'goto' || step.action === 'open')) {
      const tgt = normUrl(step.url ?? '');
      if (tgt && (tgt === startRel || tgt === approved)) lastResetIdx = idx;
    }
  });
  if (lastResetIdx >= 0 && lastResetIdx + 1 < steps.length) steps = steps.slice(lastResetIdx + 1);
  if (steps.some((step) => stepPassed(step) === true)) steps = steps.filter((step) => stepPassed(step) !== false);
  const compacted: RecordingStep[] = [];
  for (const step of steps) {
    const prev = compacted.at(-1);
    if (prev) {
      const prevFill = fillTargetSignature(prev);
      if (prevFill !== null && prevFill === fillTargetSignature(step)) {
        compacted[compacted.length - 1] = step;
        continue;
      }
      if ((prev.action === 'goto' || prev.action === 'open') && (step.action === 'goto' || step.action === 'open') && !prev.tabs && !step.tabs) {
        const prevUrl = normUrl(prev.url ?? '');
        if (prevUrl && prevUrl === normUrl(step.url ?? '')) {
          compacted[compacted.length - 1] = step;
          continue;
        }
      }
    }
    compacted.push(step);
  }
  return compacted;
}

export function buildPlanCaseDocument(
  projectId: string,
  sheet: PlanSnapshot,
  row: PlannedCaseRow,
  plan: PlanModuleLike,
  planExec: PlanExecModuleLike,
  root: string = paths.workspace(),
): TestCaseDocument {
  const document: TestCaseDocument = {};
  for (const key of ['preconditions', 'steps', 'expected', 'module', 'priority', 'author', 'remarks', 'prefix', 'requirement_ids']) {
    if (row[key]) document[key] = row[key];
  }
  document.description = String(row.description || row.title || '');
  if (row.business_path || row.biz_path) document.business_path = row.business_path || row.biz_path;
  else if (row.module) document.business_path = [(projects.meta(projectId, root) as JsonRecord).name, row.module];
  const source: NonNullable<TestCaseDocument['source']> = {
    kind: 'case_plan', file: sheet.excel, case_id: row.id, task_id: sheet.task_id || sheet.draft_task_id,
    business_row_hash: plan._source_hash(row), design_hash: planExec._design_hash?.(row),
    ...(Object.hasOwn(sheet, 'design_version') ? { design_version: sheet.design_version } : {}),
    hash_scope: '功能字段、业务层级和来源引用；不含 design_sha256 自身',
    ...(row.source ? { upstream: row.source } : {}),
  };
  document.source = source;
  source.design_sha256 = String(executionInputs.contentHash(document));
  return document;
}

function rejectPostHocDesignFlag(input: unknown): void {
  if (input == null) return;
  try {
    assertNoPostHocDesign({ createDesignOnStop: true });
  } catch {
    // Emit unified Chinese RecordError containing "禁止" and "--design".
  }
  throw new RecordError('禁止在结束录制时通过 --design 事后补写用例设计，请先冻结设计并在 record start --plan <编号> 绑定');
}

async function planDesign(
  rec: RecordingState,
  planCase: string | null,
  { planMod = null, planExecMod = null }: { planMod?: PlanModuleLike | null; planExecMod?: PlanExecModuleLike | null } = {},
): Promise<string | null> {
  if (!planCase) return null;
  Reflect.deleteProperty(rec, 'test_case_document');
  Reflect.deleteProperty(rec, 'planned_covers');
  try {
    const plan = (planMod ?? (await import('../plan.mts'))) as unknown as PlanModuleLike;
    const planExec = (planExecMod ?? (await import('../plan-execution.mts'))) as unknown as PlanExecModuleLike;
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
  } catch (error: unknown) {
    return `功能设计未能关联：${errorMessage(error)}`;
  }
}

function requireDesign(rec: RecordingState, title: string, module: string, planCase: string | null, input: unknown): void {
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
  if (!doc) throw new RecordError('缺少用例设计文档');
  const missing = missingFunctionalFields({ ...doc, extensions: { test_case_document: doc } }) as string[];
  if (missing.length) {
    throw new RecordError(`缺少 ${missing.join('、')}，录制仍在进行。请先在设计表中补全 module、preconditions、steps、expected 后再绑定执行`);
  }
  const steps = extractSteps(doc.steps);
  const [actions] = compiler.splitSteps(compactReplaySteps(rec)) as [unknown[], ...unknown[]];
  const automation = { start_url: rec.start_url, actions };
  if (technicalSteps({ extensions: { automation } }, steps)) throw new RecordError('请用业务语言描述操作步骤');
  if (!planCase) doc.source = { kind: rec.as_login ? 'login_precondition' : 'exploration', design_sha256: String(executionInputs.contentHash(doc)) };
}

function buildCandidateQueueOptions(
  rec: RecordingState,
  replayHeaded: boolean | null | undefined,
  effectivePlanCase: string | null,
  planFolderPath: string | null,
  runner: RunnerModuleLike,
  plan: PlanModuleLike,
  { deferPlanSync = false }: { deferPlanSync?: boolean } = {},
): JsonRecord {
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

function resolveStopPlanBinding(rec: RecordingState, planCase: string | null): string | null {
  const prebound = rec.plan_case_id || rec.planned_case || rec.workflow_binding?.plan_case_id || null;
  if (!rec.as_login && planCase && !prebound) {
    throw new RecordError('禁止在录制结束时才首次选择用例编号，请在 record start 时通过 --plan <用例编号> 绑定已冻结的设计');
  }
  if (prebound) {
    if (planCase && planCase !== prebound) throw new RecordError('结束录制时的用例编号与开始录制时不同');
    return prebound;
  }
  return planCase;
}

export interface StopRecordingOptions {
  module?: string;
  category?: string;
  planCase?: string | null;
  replayHeaded?: boolean | null;
  design?: unknown;
  planMod?: PlanModuleLike | null;
  planExecMod?: PlanExecModuleLike | null;
  runnerMod?: RunnerModuleLike | null;
  taskReportsMod?: TaskReportsModuleLike | null;
  deferReport?: boolean;
  defer_report?: boolean;
  deferVerify?: boolean;
  defer_verify?: boolean;
}

interface TaskReportsModuleLike {
  forRecording?: (...args: unknown[]) => unknown;
  for_recording?: (...args: unknown[]) => unknown;
}

export async function stop(
  title: string,
  optionsOrModule: StopRecordingOptions | string = {},
  maybeCategory = '',
  maybePlanCase: string | null = null,
): Promise<JsonRecord> {
  const opts: StopRecordingOptions = optionsOrModule !== null && typeof optionsOrModule === 'object'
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
  const rec = current(true);
  rejectPostHocDesignFlag(opts.design);
  if (!rec.as_login) {
    const startBoundCase = (rec.plan_case_id || rec.planned_case || rec.workflow_binding?.plan_case_id || null) as string | null;
    try {
      assertNoExploratoryPackaging({
        mode: rec.explore === true ? 'explore' : rec.mode,
        steps: rec.steps ?? [],
        asLogin: false,
        hasStartBinding: Boolean(startBoundCase),
      });
      assertFormalRecordingStop({
        rec,
        startBoundCase,
        planCase,
      });
    } catch (error: unknown) {
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'DESIGN_GATE_FAILED';
      throw new RecordError(errorMessage(error), { code });
    }
  }
  const effectivePlanCase = resolveStopPlanBinding(rec, planCase);
  if (!(title || '').trim()) throw new RecordError('请用 --title 给这条用例起一个说明业务含义的名字');
  if (!rec.steps.length) throw new RecordError('还没有记录任何步骤；先用 autoskill browser 操作页面，或运行 autoskill record cancel 放弃');
  const hasAssertion = rec.steps.some((step) => step.assertion || (step.expect && typeof step.expect === 'object'));
  if (!hasAssertion) throw new RecordError('请先用 check 核对业务预期，纯导航不能入库。录制仍在进行');
  const designNote = await planDesign(rec, effectivePlanCase, { planMod, planExecMod });
  if (designNote) throw new RecordError(designNote);
  requireDesign(rec, title.trim(), module, effectivePlanCase, opts.design);
  const stateFile = join(recordingDir(), 'recording-state.json');
  let state: unknown = null;
  let captures: JsonRecord | null = null;

  try {
    if (rec.as_login) {
      const currentUrl = pageState().url;
      const base = new URL((projects.config(rec.project_id) as ProjectConfig).base_url);
      const landed = URL.canParse(currentUrl) ? new URL(currentUrl) : null;
      const startObj = new URL(rec.start_url ?? '/', base);
      const landedRoute = landed ? `${landed.pathname}${landed.hash}` : '';
      const startRoute = `${startObj.pathname}${startObj.hash}`;
      if (landed && sameOriginOrHttpsUpgrade(currentUrl, base.href) && !landed.pathname.startsWith('//')) {
        if (landed.origin !== base.origin) {
          rec.login_landing_path = `${landed.origin}${landedRoute}`;
        } else if (landedRoute !== startRoute) {
          rec.login_landing_path = landedRoute;
        }
      }
    }
    rec.network_evidence = (await capture.stop(rec.network_capture as CaptureHandleLike)) as NetworkEvidence | null;
    saveRec(rec);
    if (agent.call(sessionName(), ['state', 'save', stateFile], { check: false }) !== null && existsSync(stateFile)) {
      state = JSON.parse(readFileSync(stateFile, 'utf-8')) as unknown;
    }
    if (rec.as_login) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    captures = networkEvidence.capture(rec.project_id, rec, null, { sourceHar: null }) as JsonRecord;
  } finally {
    if (rec.as_login) agent.call(sessionName(), ['close'], { check: false, timeout: 30 });
    unlinkIfPresent(stateFile);
  }

  const plan = (planMod ?? (await import('../plan.mts'))) as unknown as PlanModuleLike;
  const runner = (runnerMod ?? (await import('../runner.mts'))) as unknown as RunnerModuleLike;
  const taskReports = (taskReportsMod ?? (await import('../task-reports.mts'))) as unknown as TaskReportsModuleLike;
  let planFolderPath: string | null = null;
  const summary = withProjectLock(rec.project_id, () => {
    const compactedRec = { ...rec, steps: compactReplaySteps(rec), raw_steps: rec.steps };
    const replaySource = networkEvidence.compilerSource(null, rec.network_evidence);
    const { observed_api, ...built } = compiler.build(
      rec.project_id,
      compactedRec as unknown as Parameters<typeof compiler.build>[1],
      replaySource,
      state as unknown as Parameters<typeof compiler.build>[3],
      title.trim(),
      module,
      category,
    ) as JsonRecord;
    const candidateSource = isRecord(built.candidate_source) ? built.candidate_source : {};
    candidatePublication.stage(
      rec.project_id,
      (Array.isArray(built.candidates) ? built.candidates : []) as Parameters<typeof candidatePublication.stage>[1],
      isRecord(built.candidate_auth) ? built.candidate_auth : {},
      { ...candidateSource, observed_api },
      { candidateId: built.candidate_id } as unknown as Parameters<typeof candidatePublication.stage>[4],
    );
    if (deferReports) {
      built.test_report = { deferred: true };
    } else {
      const reportFn = taskReports.forRecording ?? taskReports.for_recording;
      built.test_report = reportFn?.(rec.project_id, compactedRec, built.candidates);
    }
    if (effectivePlanCase) {
      planFolderPath = dirname(runner.planFolder(rec.test_case_document?.source?.file));
      const bindFn = plan.bindExecution ?? plan.bind_execution;
      const candidates = Array.isArray(built.candidates) ? built.candidates : [];
      built.plan = bindFn?.(effectivePlanCase, rec.project_id, candidates[0], null, {
        folder: planFolderPath, candidateId: built.candidate_id, sync: false,
      });
    }
    return built;
  }) as JsonRecord;

  if (rec.network_evidence?.error) {
    const retained = retainRecording(rec);
    summary.network_capture = { available: rec.network_evidence.available ?? false, error: rec.network_evidence.error, retained_recording: retained };
    const existingNotes = Array.isArray(summary.notes) ? summary.notes : [];
    summary.notes = [...existingNotes, `${rec.network_evidence.error}；原录制保留在 ${retained}`];
  } else {
    capture.discard(rec.network_capture as CaptureHandleLike, recordingDir());
  }
  unlinkIfPresent(recFile());
  summary.project = rec.project_id;
  const existingCap = isRecord(summary.network_capture) ? summary.network_capture : {};
  summary.network_capture = { ...(captures ?? {}), ...existingCap };
  if (deferVerification) {
    summary.deferred_verify = true;
    summary.run_ids = [];
  } else {
    const queued = (await candidatePublication.queue(
      String(summary.candidate_id ?? ''),
      buildCandidateQueueOptions(rec, replayHeaded, effectivePlanCase, planFolderPath, runner, plan, { deferPlanSync: deferReports }),
    )) as JsonRecord;
    Object.assign(summary, queued);
    const runIds = Array.isArray(summary.run_ids) ? summary.run_ids : [];
    if (!deferReports && planFolderPath !== null && !runIds.length && isRecord(summary.plan)) {
      summary.plan.sync = plan.sync({ quiet: true, folder: planFolderPath });
    }
  }
  runtimeLog.info('recorder', 'record.stop', {
    project_id: rec.project_id, ms: runtimeLog.elapsedMs(started),
    meta: { total_ms: runtimeLog.sinceIsoMs(rec.started_at), steps: rec.steps.length, run_ids: summary.run_ids ?? [] },
  });
  const { candidate_auth: _ca, candidate_source: _cs, ...publicSummary } = summary;
  return publicSummary;
}
