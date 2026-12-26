import { join } from 'node:path';
import * as browserDraft from '../browser-draft.mts';
import * as candidatePublication from '../candidate-publication.mts';
import * as caseSubmission from '../case-submission.mts';
import { readPlanProgressSafe } from '../case-submission-design-gate.mts';
import * as caseDocument from '../case-document.mts';
import { evaluatePlaybookCoverage } from '../control-playbooks.mts';
import * as coverageMod from '../coverage.mts';
import { isValidOutOfScopeReason } from '../coverage/index.mts';
import { atomicWrite } from '../files.mts';
import * as hostBindings from '../host-bindings.mts';
import { withProjectLock } from '../locking.mts';
import * as planMod from '../plan.mts';
import { buildProjectCoverage } from './coverage-routes-matrix.mts';
import * as dataStore from '../data-store.mts';
import * as executionInputs from '../execution-inputs.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import * as observedTestIds from '../observed-testids.mts';
import { readRequirementRecords } from '../project-files.mts';
import * as projects from '../projects.mts';
import * as agent from '../recorder/agent.mts';
import { sessionName as sessionNameFallback } from '../recorder/session.mts';
import { reconcileSources } from '../sources/reconcile.mts';
import { parseRequirements } from '../sources/requirements.mts';
import * as taskContext from '../task-context.mts';
import * as taskReports from '../task-reports.mts';
import * as testScope from '../test-scope.mts';
import * as testingMod from '../testing/index.mts';
import { HttpException, extractRequestIdentity } from './http.mts';
import {
  MAX_DATA_CHAIN_STAGES,
  attachPlaybookHintToStepStatus,
  businessCaseCount,
  cancelAbandonTimer,
  cancelBrowserIdleTimer,
  caseFrameKeys,
  checklistIds,
  clearBrowserMode,
  computeDshStepStatus,
  crudApplies,
  extractFrameHintKey,
  findHistoricalNavigationPath,
  frameLeadIn,
  getDiscoveredPlaybooks,
  isPathCase,
  navigatesIntoFrame,
  pageGapText,
  projectCrud,
  projectPageGaps,
  projectScope,
  replayedActions,
  resolveOrAutoBindProject,
  saveProjectNavigationPath,
  savedCases,
  scopeKey,
  scopeLine,
  touchBrowserIdleTimer,
  verificationIds,
} from './app-browser-state.mts';
import {
  SUBMIT_ENVELOPE_KEYS,
  asRecord,
  callKnowledgeSync,
  chainStageAutomation,
  deleteCasesPayload,
  deleteRunsPayload,
  executeCaseSubmitHandler,
  extractRulesByKind,
  originOfParts,
  pageViews,
  recentFrameContext,
  replayRetries,
  resolveBoundTaskSession,
  setBoundedMap,
  setExecuteCaseSubmitHandler,
  type CaseLike,
  type DeleteCaseItemInput,
  type HttpRequestLike,
  type JsonRecord,
  type RouteApp,
} from './app-common.mts';
import { validateSafeDeliveryDir } from './app-routes-core.mts';

interface PathStageLike {
  case_id: string;
  revision?: unknown;
  content_hash?: unknown;
  automation?: unknown;
  prerequisites?: PathStageLike[];
  route?: string;
  via_frame?: boolean;
  frame_key?: string;
}

interface SubmitVerdictResult {
  kind: 'pass' | 'bug' | 'deviation' | 'prereq' | 'pending' | 'broken';
  reason?: string;
  category?: string;
  actual?: unknown;
}

const SCRIPT_LOCATOR_ERROR_RE = /\bSyntaxError\b|is not a valid selector|invalid selector|querySelector(?:All)?.*failed|shadow.*(?:SyntaxError|selector)/i;

function isScriptLocatorError(value: unknown): boolean {
  return typeof value === 'string' && SCRIPT_LOCATOR_ERROR_RE.test(value);
}

function hasDeclaredBug(body: JsonRecord, payload: unknown): boolean {
  const checkRec = (rec: JsonRecord | null): boolean => Boolean(rec && typeof rec.bug === 'string' && rec.bug.trim());
  if (checkRec(body)) return true;
  if (Array.isArray(payload)) return payload.some((item) => checkRec(asRecord(item) ? item : null));
  return checkRec(asRecord(payload) ? payload : null);
}

function hasDeclaredDeviation(body: JsonRecord, payload: unknown): boolean {
  const checkRec = (rec: JsonRecord | null): boolean => {
    if (!rec) return false;
    const raw = rec.deviation ?? rec.requirement_deviation;
    if (raw === true) return true;
    if (typeof raw === 'string' && raw.trim()) return true;
    if (asRecord(raw) && raw.flagged !== false) return true;
    const ext = asRecord(rec.extensions) ? (rec.extensions as JsonRecord) : null;
    const extDev = ext && asRecord(ext.requirement_deviation) ? (ext.requirement_deviation as JsonRecord) : null;
    return Boolean(extDev && extDev.flagged === true);
  };
  if (checkRec(body)) return true;
  if (Array.isArray(payload)) return payload.some((item) => checkRec(asRecord(item) ? item : null));
  return checkRec(asRecord(payload) ? payload : null);
}

interface CaseHttpRequest extends HttpRequestLike {
  headers?: { get?: (name: string) => string | null } | null;
  path_params?: Record<string, unknown>;
}

interface RouteRequestParams {
  request: CaseHttpRequest;
  body?: JsonRecord;
  expected_workspace?: string | null;
}

interface DraftLike extends JsonRecord {
  session?: string;
  project_id?: string;
  design_id?: string;
  scenario_id?: string;
  start_url?: string;
  start_url_explicit?: boolean;
  last_url?: string;
  steps?: unknown[];
  chain?: unknown[];
  path?: PathStageLike | null;
  entry?: { route?: string; actions?: unknown[] } | null;
  login_draft?: { start_url?: string; landed_url?: string; steps?: unknown[] } | null;
  active_frames?: Array<{ frame_url?: string }>;
  blocker?: unknown;
}

function asDraft(value: unknown): DraftLike | null {
  return asRecord(value) ? (value as DraftLike) : null;
}

function asPathStage(value: unknown): PathStageLike | null {
  if (!asRecord(value) || typeof value.case_id !== 'string') return null;
  return value as unknown as PathStageLike;
}

function asRecordArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(asRecord) : [];
}

function getHeader(request: CaseHttpRequest, name: string): string | null {
  const hdrs = request.headers;
  if (hdrs && typeof hdrs.get === 'function') return hdrs.get(name);
  return null;
}

function asReqParam(request: CaseHttpRequest): Parameters<typeof extractRequestIdentity>[0] {
  return request as unknown as Parameters<typeof extractRequestIdentity>[0];
}

// What has to be true before a directly tested case starts, in the tester's words. The delivered workbook shows this text.
export function directPreconditions(
  projectId: string,
  payload: JsonRecord,
  chain: Array<{ case_id?: unknown }>,
  pathStage: PathStageLike | null = null,
): string {
  if (payload.as_login) return '已有可用的测试账号';
  const parts: string[] = [];
  if (!payload.no_login) {
    const loginId = projects.auth(projectId)?.ui_case;
    const login = loginId ? projects.findCase(projectId, loginId) : null;
    const account = login ? caseDocument.loginAccount(login) : '';
    parts.push(login ? `已按登录用例 ${login.id} 登录系统${account ? `（账号 ${account}）` : ''}` : '已登录系统');
  }
  if (pathStage) {
    const pathCase = projects.findCase(projectId, pathStage.case_id);
    const page = String(pathCase?.title ?? '').replace(/^进入/, '').trim();
    parts.push(`已通过前置用例 ${pathStage.case_id} 进入${page || '被测页面'}`);
  }
  if (chain.length) parts.push(`已完成前置用例 ${chain.map((stage) => String(stage.case_id ?? '')).join('、')}，沿用其创建的测试数据`);
  return parts.join('；') || '打开被测页面即可，无其他前置条件';
}

export function submitVerdict(
  receipt: JsonRecord | null | undefined,
  caseId: string,
  declaredBug: unknown,
  declaredDeviation: unknown = null,
): SubmitVerdictResult {
  const publishedIds = Array.isArray(receipt?.published_ids) ? receipt.published_ids : [];
  if (publishedIds.includes(caseId)) {
    return declaredDeviation
      ? { kind: 'deviation', reason: 'requirement_deviation', category: 'requirement_deviation' }
      : { kind: 'pass' };
  }
  const unpublished = asRecord(receipt?.unpublished) ? receipt.unpublished : {};
  const held = String(unpublished[caseId] ?? '').trim();
  const runIds = Array.isArray(receipt?.run_ids) ? receipt.run_ids.map(String) : [];
  if (receipt?.timed_out || !runIds.length) return { kind: 'pending', reason: held || '回放还没跑完' };
  const rowRaw: unknown = caseSubmission.replayRow(runIds, caseId);
  const row = asRecord(rowRaw) ? rowRaw : null;
  if (!row || row.status === 'Pass') {
    if (declaredDeviation) return { kind: 'deviation', reason: held };
    return { kind: declaredBug ? 'bug' : 'pending', reason: held };
  }
  const reason = String(row.reason || held || row.status).trim();
  if (row.category === 'prerequisite_failed') return { kind: 'prereq', reason };
  if (row.status !== 'Fail') return { kind: 'pending', reason };
  if (declaredDeviation) return { kind: 'deviation', reason, actual: row.actual ?? '' };
  if (declaredBug) return { kind: 'bug', reason };
  const category = isScriptLocatorError(reason) || isScriptLocatorError(row.category)
    ? 'script_locator'
    : String(row.category || '');
  return { kind: 'broken', reason, category, actual: row.actual ?? '' };
}

/** What the model is told about a verdict, and what it should do next. */
export function verdictNote(verdict: SubmitVerdictResult, { redo = false }: { redo?: boolean } = {}): JsonRecord {
  const why = verdict.reason ? `（${String(verdict.reason).slice(0, 300)}）` : '';
  if (verdict.kind === 'pass') return { result: 'passed', message: '已回放通过并入用例库' };
  if (verdict.kind === 'deviation') return { result: 'deviation', message: `已作为需求偏差记录（保留期望与实际观测证据），会写进功能测试用例备注与 Bug 清单${why}；继续测下一条` };
  if (verdict.kind === 'bug') return { result: 'bug', message: `已作为产品缺陷记录，会写进 Bug 清单${why}；继续测下一条` };
  if (verdict.kind === 'prereq') return { result: 'blocked', message: `已保存；回放被它前面的用例挡住${why}，出报告时再验证；继续测下一条` };
  if (verdict.kind === 'pending') return { result: 'pending', message: `已保存；回放还没有结果${why}，出报告时再验证；继续测下一条` };
  if (!redo) return { result: 'needs_fix', message: `回放仍未通过${why}，已记为待修复并写进报告；继续测下一条` };
  return verdict.category === 'assertion_failed'
    ? { result: 'redo', message: `这条还没保存：重新回放时断言没通过${why}。本条操作还在：看页面实际显示，重新 ["assert",...]（会替换没通过的那条，保持原需求预期）后再 case.submit；页面确实有缺陷就在 payload 加 "bug":"实际现象"，若与需求不符可加 "deviation":true,"req_id":"...","req_expected":"...","observed_actual":"..."` }
    : { result: 'redo', message: `这条还没保存：重新回放没走通${why}。本条操作还在：先 ["restart"] 回到本条起点，换一种点法重做（优先用快照里的 @编号），再 case.submit` };
}

export function shouldResetDraftAfterSubmit(
  receipt: JsonRecord | null | undefined,
  { hasPlanBinding = false }: { hasPlanBinding?: boolean } = {},
): boolean {
  const publishedIds = Array.isArray(receipt?.published_ids) ? receipt.published_ids : [];
  if (publishedIds.length > 0) return true;
  const runs = Array.isArray(receipt?.runs) ? receipt.runs : [];
  if (receipt?.timed_out || !runs.length) return false;
  const diags = Array.isArray(receipt?.diagnostics) ? receipt.diagnostics : [];
  if (diags.some((d) => asRecord(d) && d.non_product_issue === true)) return false;
  if (!runs.every((r) => asRecord(r) && (r.status === 'Pass' || r.status === 'Fail'))) return false;
  const plan = asRecord(receipt?.plan) ? receipt.plan : null;
  const planBound = hasPlanBinding || Boolean(plan && !plan.error);
  if (planBound) return true;
  return diags.length > 0 && diags.every((d) => asRecord(d) && d.non_product_issue === false);
}

export function registerDeletionRoutes(app: RouteApp): void {
  const deleteSelected = <T, R>(fn: (items: T) => R, items: T, expectedWorkspace: string | null | undefined): R => (
    dataStore.selectedWorkspace(expectedWorkspace ?? null, () => fn(items)) as R
  );

  app.delete('/api/projects/{project_id}/cases/{case_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, (ctx: RouteRequestParams) => (
    deleteSelected(deleteCasesPayload, [{
      project_id: String(ctx.request.path_params?.project_id ?? ''),
      case_id: String(ctx.request.path_params?.case_id ?? ''),
    }], ctx.expected_workspace)
  ));

  setExecuteCaseSubmitHandler((async (request: CaseHttpRequest, rawBody: JsonRecord, { suppressAutoClose = false } = {}) => {
    const body: JsonRecord = { ...rawBody };
    const isTrusted = getHeader(request, 'x-autoskill-bridge') === '1' || getHeader(request, 'x-autoskill-host') === 'dsh';
    if (!isTrusted || getHeader(request, 'origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的提交请求');
    }
    const { hostSessionId, taskSessionId, agentId, bindingId } = extractRequestIdentity(asReqParam(request));
    const rawPid = String(body.project_id || '').trim();
    const fallbackDraftForPid = asDraft(browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    } as unknown as Parameters<typeof browserDraft.findDraftForHostSession>[1]));
    const projectId = resolveOrAutoBindProject({
      projectId: rawPid,
      hostSessionId,
      taskSessionId,
      browserSession: String(body.browser_session || fallbackDraftForPid?.session || ''),
      targetUrl: String(body.start_url || fallbackDraftForPid?.start_url || ''),
      dshHost: getHeader(request, 'x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('case.submit 需要提供有效的 project_id（或先用 autoskill_browser 打开被测网址自动建项）');
    const DESIGN_CASE_INHERIT_FIELDS = [
      'title', 'module', 'preconditions', 'steps', 'expected', 'case_id', 'feature_id', 'scenario_id',
      'covers', 'boundary_ids', 'equivalence_ids', 'requirement_ids',
    ];
    const resolveFrozenDesignEntry = (candidateCaseId: unknown): JsonRecord | null => {
      const targetId = String(candidateCaseId || '').trim();
      if (!targetId) return null;
      const scopeItems: unknown[] = testScope.readScope(scopeKey(projectId, hostSessionId, taskSessionId))?.items ?? [];
      const fromScope = scopeItems.find((it: unknown) => asRecord(it) && String(it.case_id || '').trim() === targetId);
      if (asRecord(fromScope)) return fromScope;
      const candidateSessions = [
        taskSessionId,
        resolveBoundTaskSession(hostSessionId, '', String(body.browser_session || fallbackDraftForPid?.session || ''), projectId),
        hostSessionId,
        'default',
      ].filter(Boolean);
      for (const sess of new Set(candidateSessions)) {
        const design: unknown = testingMod.getDesignPlan(projectId, { taskId: sess, session: sess });
        const designCases = asRecord(design) && Array.isArray(design.cases) ? design.cases : [];
        const hit = designCases.find((it) => asRecord(it) && String(it.case_id ?? it.id ?? '').trim() === targetId);
        if (asRecord(hit)) return hit;
      }
      return null;
    };

    // A checklist item or frozen case_id supplies whatever the call leaves out, so `item: N` or `case_id` saves the planned case directly.
    if (body.item !== undefined && body.item !== null && !body.as_login) {
      const entryRaw: unknown = testScope.readScope(scopeKey(projectId, hostSessionId, taskSessionId))?.items[Number(body.item) - 1];
      const entry = asRecord(entryRaw) ? entryRaw : null;
      if (!entry) throw new Error(`清单里没有第 ${body.item} 条；条目编号见状态栏“下一步”`);
      for (const field of DESIGN_CASE_INHERIT_FIELDS) {
        if (body[field] === undefined && entry[field] !== undefined) body[field] = entry[field];
      }
    } else if (!body.as_login && body.cases === undefined && body.case === undefined && body.payload === undefined && typeof body.title !== 'string') {
      const entry = resolveFrozenDesignEntry(body.case_id ?? body.plan ?? fallbackDraftForPid?.design_id ?? '');
      if (entry) {
        for (const field of DESIGN_CASE_INHERIT_FIELDS) {
          if (body[field] === undefined && entry[field] !== undefined) body[field] = entry[field];
        }
      }
    }
    let payload: unknown = body.cases ?? body.case ?? body.payload;
    if ((payload === undefined || payload === null) && typeof body.title === 'string') {
      payload = Object.fromEntries(Object.entries(body).filter(([k]) => !SUBMIT_ENVELOPE_KEYS.has(k)));
    }
    if (!payload || typeof payload !== 'object') {
      throw new Error('case.submit 需要提供 case 对象或 cases 数组');
    }

    let apiRequest: JsonRecord | undefined;
    const mergeEnvelopeFields = (item: unknown): unknown => {
      if (!asRecord(item)) return item;
      const inherited: JsonRecord = {};
      if (body.as_login !== undefined && item.as_login === undefined) inherited.as_login = Boolean(body.as_login);
      if (body.no_login !== undefined && item.no_login === undefined) inherited.no_login = Boolean(body.no_login);
      if (typeof body.bug === 'string' && body.bug.trim() && item.bug === undefined) inherited.bug = body.bug.trim();
      for (const devKey of ['deviation', 'requirement_deviation', 'deviation_type', 'req_id', 'req_expected', 'observed_actual', 'evidence_ref'] as const) {
        if (body[devKey] !== undefined && item[devKey] === undefined) inherited[devKey] = body[devKey];
      }
      if (body.module !== undefined && item.module === undefined) inherited.module = body.module;
      if (body.category !== undefined && item.category === undefined) inherited.category = body.category;
      for (const linkKey of ['feature_id', 'scenario_id', 'covers', 'boundary_ids', 'equivalence_ids', 'requirement_ids']) {
        if (body[linkKey] !== undefined && item[linkKey] === undefined) inherited[linkKey] = body[linkKey];
      }
      // Hash the caller's API request before enriching it with frozen design defaults.
      if (item.kind === 'api') apiRequest = { ...item, ...inherited };
      if (!body.as_login && !item.as_login) {
        const entry = resolveFrozenDesignEntry(item.case_id ?? item.plan ?? body.case_id ?? body.plan ?? fallbackDraftForPid?.design_id ?? '');
        if (entry) {
          for (const field of DESIGN_CASE_INHERIT_FIELDS) {
            if (item[field] === undefined && inherited[field] === undefined && entry[field] !== undefined) inherited[field] = entry[field];
          }
        }
      }
      return Object.keys(inherited).length ? { ...item, ...inherited } : item;
    };
    let topPlanCase: unknown = body.plan ?? null;
    if (Array.isArray(payload)) {
      const len = payload.length;
      payload = payload.map((item, idx) => {
        let merged = mergeEnvelopeFields(item);
        if (len === 1 && idx === 0 && topPlanCase && asRecord(merged) && !merged.plan) {
          merged = { ...merged, plan: topPlanCase };
          topPlanCase = null;
        }
        return merged;
      });
    } else {
      payload = mergeEnvelopeFields(payload);
    }

    let draftSession: string | null = typeof body.browser_session === 'string' && body.browser_session.trim()
      ? body.browser_session.trim()
      : null;
    let draft: DraftLike | null = draftSession
      ? asDraft(browserDraft.readDraft(draftSession))
      : asDraft(browserDraft.findDraftForHostSession(hostSessionId, {
          taskSessionId,
          projectId,
          ...(agentId ? { agentId } : {}),
          ...(bindingId ? { bindingId } : {}),
        } as unknown as Parameters<typeof browserDraft.findDraftForHostSession>[1]));
    if (!draft && !hostSessionId) {
      const fallbackSess = sessionNameFallback();
      const fallbackDraft = asDraft(browserDraft.readDraft(fallbackSess));
      const sameProj = !fallbackDraft?.project_id || fallbackDraft.project_id === projectId;
      const stepsLen = Array.isArray(fallbackDraft?.steps) ? fallbackDraft.steps.length : 0;
      if (fallbackDraft && sameProj && (stepsLen > 0 || fallbackDraft.start_url)) draft = fallbackDraft;
    }
    if (draft && !draftSession && typeof draft.session === 'string') draftSession = draft.session;

    const compileIntoItem = (item: JsonRecord, srcDraft: JsonRecord): JsonRecord => {
      const itemAuto = asRecord(item.automation) ? item.automation : null;
      const explicitAssertions = Array.isArray(item.assertions)
        ? item.assertions
        : (Array.isArray(itemAuto?.assertions) ? itemAuto.assertions : null);
      const effectiveCaseId = item.case_id ?? body.plan ?? (srcDraft.design_id || undefined);
      const compiled = browserDraft.compileDraftSteps(srcDraft as Parameters<typeof browserDraft.compileDraftSteps>[0], {
        caseId: effectiveCaseId ? String(effectiveCaseId) : undefined,
        startUrl: String(item.start_url || itemAuto?.start_url || ''),
        explicitAssertions,
      } as Parameters<typeof browserDraft.compileDraftSteps>[1]);
      return {
        ...item,
        ...(effectiveCaseId && !item.case_id && !body.plan ? { case_id: effectiveCaseId } : {}),
        ...(srcDraft.scenario_id && !item.scenario_id ? { scenario_id: srcDraft.scenario_id } : {}),
        ...(compiled.start_url && !item.start_url ? { start_url: compiled.start_url } : {}),
        actions: compiled.actions,
        ...(compiled.assertions.length ? { assertions: compiled.assertions } : {}),
      };
    };

    const needsDraft = (item: unknown): item is JsonRecord => {
      if (!asRecord(item)) return false;
      const auto = asRecord(item.automation) ? item.automation : null;
      return String(item.kind ?? 'ui').trim().toLowerCase() === 'ui'
        && (!Array.isArray(item.actions) || item.actions.length === 0)
        && (!Array.isArray(auto?.actions) || auto.actions.length === 0);
    };

    const deriveLoginAssertion = (loginDraft: { landed_url?: string; start_url?: string } | null | undefined): JsonRecord | null => {
      try {
        if (!loginDraft?.landed_url || loginDraft.landed_url === loginDraft.start_url) return null;
        const landed = new URL(loginDraft.landed_url);
        const startHash = loginDraft.start_url ? new URL(loginDraft.start_url).hash : '';
        if (landed.hash && landed.hash !== startHash && landed.hash.length > 1) {
          return { assertion: 'url_contains', expected: landed.hash };
        }
        if (landed.pathname && landed.pathname !== '/') {
          return { assertion: 'url_contains', expected: landed.pathname };
        }
      } catch { /* ignore invalid URLs */ }
      return null;
    };

    const buildLoginItemFromStashed = (
      baseItem: JsonRecord,
      loginDraft: { start_url?: string; landed_url?: string; steps?: unknown[] },
    ): JsonRecord => {
      let item = compileIntoItem(baseItem, { start_url: loginDraft.start_url, steps: loginDraft.steps });
      if (!Array.isArray(item.assertions) || item.assertions.length === 0) {
        const inferred = deriveLoginAssertion(loginDraft);
        if (inferred) item = { ...item, assertions: [inferred] };
      }
      return item;
    };

    const payloadObj = !Array.isArray(payload) && asRecord(payload) ? payload : null;
    const isSingleUi = Boolean(payloadObj && String(payloadObj.kind ?? 'ui').trim().toLowerCase() === 'ui');
    const stashedLogin = draft?.login_draft;
    const hasStashedLogin = Boolean(stashedLogin?.steps?.length);
    const draftStepsLen = Array.isArray(draft?.steps) ? draft.steps.length : 0;
    const hasNonEmptyDraft = Boolean(draft && (draftStepsLen > 0 || draft.start_url || (payloadObj?.as_login && hasStashedLogin)));
    const useDraft = body.from_browser_draft !== undefined
      ? Boolean(body.from_browser_draft)
      : (isSingleUi && hasNonEmptyDraft && needsDraft(payload));
    let usedStashedLogin = false;

    if (useDraft) {
      if (Array.isArray(payload)) {
        const targets = payload.map((item, idx) => (needsDraft(item) ? idx : -1)).filter((idx) => idx >= 0);
        if (targets.length > 1) {
          throw new Error(
            'from_browser_draft:true 只能把当前浏览器会话录到的操作放进 1 条用例；'
            + '批量提交多条用例时，请在 cases[] 每条对象中显式提供 actions 与 assertions，或每执行完 1 条单独调用 case.submit',
          );
        }
        if (targets.length === 1) {
          if (!draftSession || !draft) {
            throw new Error('缺少活跃浏览器会话，无法读取 from_browser_draft；请先用 autoskill_browser 交互或显式传入 actions');
          }
          if (!draftStepsLen) {
            throw new Error(`浏览器会话 ${draftSession} 还没有录到任何操作；请先用 autoskill_browser 执行交互（open/snapshot/click/fill/captcha）或显式传入 actions`);
          }
          const targetIdx = targets[0];
          const activeDraft = draft;
          payload = payload.map((item, idx) => (idx === targetIdx && asRecord(item) ? compileIntoItem(item, activeDraft) : item));
        }
      } else if (isSingleUi && payloadObj && (body.from_browser_draft === true || needsDraft(payloadObj))) {
        if (body.from_browser_draft === true && (!draftSession || !draft)) {
          throw new Error('缺少活跃浏览器会话，无法读取 from_browser_draft；请先用 autoskill_browser 交互或显式传入 actions');
        }
        let existingLoginId = '';
        if (payloadObj.as_login && !body.update && !payloadObj.update) {
          const curAuth = projects.auth(projectId);
          const activeIds = new Set(projects.cases(projectId).map((c: unknown) => (asRecord(c) ? String(c.id ?? '') : '')));
          const curUiCase = typeof curAuth?.ui_case === 'string' ? curAuth.ui_case : '';
          const publishedLoginId = curUiCase && activeIds.has(curUiCase) ? curUiCase : '';
          existingLoginId = publishedLoginId || String(candidatePublication.findStagedLogin(projectId, 'ui')?.case_id || '');
        }
        if (existingLoginId && draft && draftStepsLen > 0 && !browserDraft.looksLikeLoginDraft(draft as Parameters<typeof browserDraft.looksLikeLoginDraft>[0])) {
          throw new Error(`项目已有登录用例（${existingLoginId}），当前录到的是业务步骤：请去掉 as_login 后重新提交本条业务用例`);
        }
        if (payloadObj.as_login && !existingLoginId && !draftStepsLen && stashedLogin && hasStashedLogin) {
          payload = buildLoginItemFromStashed(payloadObj, stashedLogin);
          usedStashedLogin = true;
        } else if (payloadObj.as_login && existingLoginId && !body.upsert && !payloadObj.upsert) {
          // Delegate login reuse to the unified submission kernel instead of keeping a single-branch shortcut here.
          if (draft && draftStepsLen > 0) payload = compileIntoItem(payloadObj, draft);
        } else {
          if (body.from_browser_draft === true && !draftStepsLen) {
            throw new Error(`浏览器会话 ${draftSession} 还没有录到任何操作；请先用 autoskill_browser 执行交互（open/snapshot/click/fill/captcha）或显式传入 actions`);
          }
          if (draft) payload = compileIntoItem(payloadObj, draft);
        }
      }
    }

    // A case recorded with a failing expectation is a finding: it must never become a setup stage for later cases.
    const recordedFailure = Boolean(
      useDraft && Array.isArray(draft?.steps) && draft.steps.some((step) => {
        if (!asRecord(step)) return false;
        const recRes = asRecord(step.recording_result) ? step.recording_result : null;
        return recRes?.passed === false;
      }),
    );
    const isDshHost = getHeader(request, 'x-autoskill-host') === 'dsh';
    const declaredBugPresent = hasDeclaredBug(body, payload);
    const declaredDeviation = hasDeclaredDeviation(body, payload);
    if (recordedFailure && isDshHost && !declaredBugPresent && !declaredDeviation) {
      throw new Error('本条有断言未通过，不能当作通过的用例保存。页面行为其实正常：按原需求校正定位后重新 ["assert",...] 后再提交；确认是产品缺陷：在 payload 里加 "bug":"实际现象" 后重新提交；若是需求偏差：加 "deviation":true,"req_id":"...","req_expected":"...","observed_actual":"..."');
    }
    const declaredBugText = String(
      body.bug ?? (asRecord(payload) && !Array.isArray(payload) ? payload.bug : '') ?? '',
    ).trim();
    if (isDshHost && declaredBugText && asRecord(payload) && !Array.isArray(payload)) {
      payload = { ...payload, recorded_defect: declaredBugText.slice(0, 500) };
    }
    // Leave deviation normalization to applyMetadata() so real current, fallbackExpected, and fallbackReqId are preserved.

    let joinsDataChain = false;
    const isAuthRouteKey = (rk: unknown): boolean => /(?:^|[/#])(?:login|signin|sign-in|auth)(?:$|[/?#])/i.test(String(rk || ''));
    const isLogoutPayload = (p: unknown): boolean => {
      const rec = asRecord(p) ? p : null;
      return /(?:退出登录|退出账号|登出|注销|logout|sign[\s_-]*out)/i.test(JSON.stringify([rec?.title, rec?.steps, rec?.actions]));
    };
    const pathCompatibleWithLoginMode = (pathEntry: PathStageLike | null | undefined): boolean => {
      const srcCase = pathEntry?.case_id ? projects.findCase(projectId, pathEntry.case_id) : null;
      if (!srcCase) return true;
      if (isLogoutPayload(srcCase)) return false;
      const curPayload = asRecord(payload) && !Array.isArray(payload) ? payload : null;
      if (!curPayload?.no_login) return true;
      const uiLogin = projects.auth(projectId)?.ui_case || '';
      return !uiLogin || (srcCase.id !== uiLogin && !projects.dependsOn(srcCase).includes(String(uiLogin)));
    };

    if (
      isDshHost && useDraft && draftSession && draft
      && asRecord(payload) && !Array.isArray(payload) && !payload.as_login && !payload.no_login && Array.isArray(payload.actions)
    ) {
      const chain = Array.isArray(draft.chain) ? draft.chain : [];
      const usesToken = /\{\{(?:timestamp|timestamp_ms|random(?::\d+)?|uuid)(?:_head:\d+)?\}\}/.test(JSON.stringify([payload.actions, payload.assertions ?? []]));
      joinsDataChain = chain.length > 0 || usesToken;
      if (chain.length > 0) {
        const lead = draft.start_url_explicit && payload.start_url ? [{ action: 'goto', url: payload.start_url }] : [];
        const existingAuto = asRecord(payload.automation) ? payload.automation : {};
        payload = {
          ...payload,
          actions: [...lead, ...payload.actions],
          automation: { ...existingAuto, setup_cases: structuredClone(chain) },
        };
      }
    }
    if (
      isDshHost && useDraft && draftSession && !draft?.path
      && asRecord(payload) && !Array.isArray(payload) && !payload.as_login && Array.isArray(payload.actions) && payload.start_url
    ) {
      const startRoute = observedTestIds.routeKey(String(payload.start_url));
      if (!isAuthRouteKey(startRoute) && !(payload.no_login && startRoute === '/')) {
        const firstFrame = caseFrameKeys(payload as CaseLike)[0] || '';
        const restoredPath = firstFrame && !navigatesIntoFrame(payload.actions, firstFrame)
          ? findHistoricalNavigationPath(projectId, startRoute, { viaFrame: true, frameKey: firstFrame })
          : (!firstFrame ? findHistoricalNavigationPath(projectId, startRoute, { viaFrame: false }) : null);
        if (restoredPath && pathCompatibleWithLoginMode(asPathStage(restoredPath))) {
          browserDraft.setPath(draftSession, restoredPath as unknown as Parameters<typeof browserDraft.setPath>[1]);
          draft = asDraft(browserDraft.readDraft(draftSession));
        }
      }
    }

    let attachedPath = false;
    let attachedPathStage: PathStageLike | null = null;
    let attachedFrameKey = '';
    const draftPath = asPathStage(draft?.path);
    if (
      isDshHost && useDraft && draftSession && draftPath
      && asRecord(payload) && !Array.isArray(payload) && !payload.as_login && Array.isArray(payload.actions)
      && payload.start_url && !isAuthRouteKey(observedTestIds.routeKey(String(payload.start_url)))
      && !(payload.no_login && observedTestIds.routeKey(String(payload.start_url)) === '/')
      && pathCompatibleWithLoginMode(draftPath)
      && observedTestIds.routeKey(String(payload.start_url)) === draftPath.route
    ) {
      const payloadFrames = caseFrameKeys(payload as CaseLike);
      const firstFrameKey = payloadFrames[0] || '';
      const frameMatches = !draftPath.via_frame || !firstFrameKey || !draftPath.frame_key || firstFrameKey === draftPath.frame_key;
      if (frameMatches) {
        const { case_id, revision, content_hash, automation } = draftPath;
        const pathStage: PathStageLike = { case_id, revision, content_hash, automation };
        const existingAuto = asRecord(payload.automation) ? payload.automation : {};
        const chainStages = asRecordArray(existingAuto.setup_cases);
        const setup: JsonRecord[] = [...chainStages];
        for (const stage of [...(draftPath.prerequisites ?? []), pathStage]) {
          if (!setup.some((prior) => prior.case_id === stage.case_id && prior.revision === stage.revision && prior.content_hash === stage.content_hash)) {
            setup.push(structuredClone(stage) as unknown as JsonRecord);
          }
        }
        payload = {
          ...payload,
          automation: { ...existingAuto, setup_cases: setup },
        };
        attachedPath = true;
        attachedPathStage = pathStage;
        attachedFrameKey = firstFrameKey;
      } else if (draftPath.via_frame && firstFrameKey && draftPath.frame_key && firstFrameKey !== draftPath.frame_key) {
        browserDraft.clearPath(draftSession);
      }
    }

    const singlePayload = asRecord(payload) && !Array.isArray(payload) ? payload : null;
    const recordedActions = singlePayload && Array.isArray(singlePayload.actions) ? singlePayload.actions : null;
    let appliedLeadIn = false;
    if (
      isDshHost && useDraft && draftSession && draft?.entry && recordedActions && singlePayload
      && !singlePayload.as_login
      && !(asRecord(singlePayload.automation) && Array.isArray(singlePayload.automation.setup_cases) && singlePayload.automation.setup_cases.length)
      && asRecord(recordedActions[0]) && recordedActions[0].action === 'frame_enter'
      && singlePayload.start_url && observedTestIds.routeKey(String(singlePayload.start_url)) === draft.entry.route
    ) {
      let depth = 0;
      while (asRecord(recordedActions[depth]) && (recordedActions[depth] as JsonRecord).action === 'frame_enter') {
        depth += 1;
      }
      const lead = frameLeadIn(draft.entry.actions ?? [], extractFrameHintKey(recordedActions[depth - 1]));
      if (lead.length) {
        payload = { ...singlePayload, actions: [...lead, ...recordedActions] };
        appliedLeadIn = true;
      }
    }
    const curSingleForPrefix = asRecord(payload) && !Array.isArray(payload) ? payload : null;
    if (
      isDshHost && useDraft && !attachedPath && !appliedLeadIn && recordedActions && curSingleForPrefix
      && !curSingleForPrefix.as_login
      && !(asRecord(curSingleForPrefix.automation) && Array.isArray(curSingleForPrefix.automation.setup_cases) && curSingleForPrefix.automation.setup_cases.length)
      && curSingleForPrefix.start_url
    ) {
      const startUrlStr = String(curSingleForPrefix.start_url);
      const startRoute = observedTestIds.routeKey(startUrlStr);
      if (!isAuthRouteKey(startRoute)) {
        const kbRules = callKnowledgeSync('lookupRuntimeRules', projectId, { url: startUrlStr, route: startRoute }, null);
        const navPrefixes = extractRulesByKind(kbRules, 'nav_prefix');
        const firstFrame = caseFrameKeys(curSingleForPrefix as CaseLike)[0] || '';
        const matched = navPrefixes.find((rule) => {
          const rawPrefix = rule.prefix_actions ?? rule.prefixActions;
          const actions = Array.isArray(rawPrefix)
            ? rawPrefix.filter((s) => asRecord(s) && typeof s.action === 'string')
            : [];
          if (!actions.length) return false;
          const rRoute = rule.route ? observedTestIds.routeKey(String(rule.route)) : '';
          if (rRoute && rRoute !== startRoute) return false;
          if (firstFrame) return !navigatesIntoFrame(recordedActions, firstFrame);
          return asRecord(recordedActions[0]) && recordedActions[0].action === 'frame_enter';
        }) || null;
        if (matched) {
          const rawPrefix = matched.prefix_actions ?? matched.prefixActions;
          const prefixActions = Array.isArray(rawPrefix)
            ? rawPrefix.filter((s) => asRecord(s) && typeof s.action === 'string')
            : [];
          const firstPrefixJson = JSON.stringify(prefixActions[0]);
          const alreadyStarts = JSON.stringify(recordedActions[0]) === firstPrefixJson;
          if (!alreadyStarts) {
            const entryUrl = String(matched.entry_url || matched.entryUrl || '').trim();
            const sameEntryOrigin = entryUrl && originOfParts(entryUrl)[0] === originOfParts(startUrlStr)[0];
            payload = {
              ...curSingleForPrefix,
              ...(sameEntryOrigin ? { start_url: entryUrl } : {}),
              actions: [...structuredClone(prefixActions), ...recordedActions],
            };
          }
        }
      }
    }
    const curSingleForPrecond = asRecord(payload) && !Array.isArray(payload) ? payload : null;
    if (
      isDshHost && !body.plan && curSingleForPrecond
      && String(curSingleForPrecond.kind ?? 'ui').trim().toLowerCase() === 'ui' && !curSingleForPrecond.preconditions
    ) {
      const auto = asRecord(curSingleForPrecond.automation) ? curSingleForPrecond.automation : null;
      const stages = asRecordArray(auto?.setup_cases);
      const dataStages = attachedPathStage
        ? stages.filter((stage) => stage.case_id !== attachedPathStage.case_id
          || stage.revision !== attachedPathStage.revision || stage.content_hash !== attachedPathStage.content_hash)
        : stages;
      payload = { ...curSingleForPrecond, preconditions: directPreconditions(projectId, curSingleForPrecond, dataStages, attachedPathStage) };
    }

    const curSingleForLogin = asRecord(payload) && !Array.isArray(payload) ? payload : null;
    if (
      curSingleForLogin
      && String(curSingleForLogin.kind ?? 'ui').trim().toLowerCase() === 'ui'
      && !curSingleForLogin.as_login
      && !curSingleForLogin.no_login
      && stashedLogin
      && hasStashedLogin
    ) {
      const curAuth = projects.auth(projectId);
      const activeIds = new Set(projects.cases(projectId).map((c: unknown) => (asRecord(c) ? String(c.id ?? '') : '')));
      if (typeof curAuth?.ui_case !== 'string' || !curAuth.ui_case || !activeIds.has(curAuth.ui_case)) {
        const autoLogin = buildLoginItemFromStashed({
          title: '账号登录前置',
          kind: 'ui',
          as_login: true,
          preconditions: '已有可用的测试账号',
          steps: ['1. 打开登录页，输入账号和密码（页面要求验证码时一并输入）后登录'],
          expected: ['1. 登录成功，进入系统'],
        }, stashedLogin);
        if (Array.isArray(autoLogin.actions) && autoLogin.actions.length > 0 && Array.isArray(autoLogin.assertions) && autoLogin.assertions.length > 0) {
          let bizItem = curSingleForLogin;
          if (topPlanCase && !bizItem.plan) {
            bizItem = { ...bizItem, plan: topPlanCase };
            topPlanCase = null;
          }
          payload = [autoLogin, bizItem];
          usedStashedLogin = true;
        }
      }
    }

    const declaredBug = declaredBugText;
    const loginPublished = (): boolean => {
      const auth = projects.auth(projectId);
      return Boolean(auth?.ui_case && projects.findCase(projectId, auth.ui_case));
    };
    const submitted = (Array.isArray(payload) ? payload : [payload]).filter(asRecord);
    const carriesLogin = submitted.some((item) => Boolean(item.as_login));
    const needsLogin = submitted.some((item) => String(item.kind ?? 'ui').trim().toLowerCase() === 'ui' && !item.no_login);
    const plannedSubmit = Boolean(body.plan);
    const waitsForLogin = isDshHost && !plannedSubmit && needsLogin && !carriesLogin && !loginPublished()
      && Boolean(candidatePublication.findStagedLogin(projectId, 'ui'));
    const deferVerify = body.defer_verify !== undefined ? Boolean(body.defer_verify) : waitsForLogin;

    const waitSeconds = body.wait_seconds !== undefined
      ? body.wait_seconds
      : (typeof body.wait === 'number' ? body.wait : 180);
    const shouldWait = body.wait !== false && Number(waitSeconds) > 0;
    if (draftSession) cancelAbandonTimer(draftSession);
    if (draftSession && agent.controllerPid(draftSession) !== null) cancelBrowserIdleTimer(draftSession);
    let receipt: JsonRecord;
    try {
      const rawReceipt: unknown = await caseSubmission.submit(
        projectId,
        payload as Parameters<typeof caseSubmission.submit>[1],
        {
          planCase: topPlanCase as Parameters<typeof caseSubmission.submit>[2] extends { planCase?: infer P } ? P : never,
          apiRequest: (apiRequest ?? null) as unknown as null,
          updateCaseId: (body.update ?? null) as unknown as null,
          updateExpected: Boolean(body.update_expected),
          upsert: Boolean(body.upsert),
          fromBrowserDraft: Boolean(useDraft),
          headed: (body.headed ?? null) as unknown as null,
          waitSeconds: shouldWait ? Number(waitSeconds) : null,
          allowInProcessFallback: true,
          deferVerify,
          idempotencyKey: (body.idempotency_key ?? body.request_id ?? null) as unknown as null,
          hostSessionId,
          taskSessionId,
        } as Parameters<typeof caseSubmission.submit>[2],
      );
      receipt = asRecord(rawReceipt) ? { ...rawReceipt } : {};
    } catch (error) {
      if (draftSession && agent.controllerPid(draftSession) !== null) touchBrowserIdleTimer(draftSession);
      throw error;
    }
    if (receipt.status === 'reused') {
      // Clear browser draft steps when an existing case/login was reused so they never leak into the next business case.
      if (draftSession && draftStepsLen > 0) browserDraft.clearDraft(draftSession, { keepContext: true, projectId });
      const stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
      return {
        project_id: projectId,
        ...receipt,
        ...(stepStatus ? { step_status: stepStatus } : {}),
      };
    }
    const publishedIds = Array.isArray(receipt.published_ids) ? receipt.published_ids : [];
    const publishedCount = publishedIds.length;
    if (publishedCount > 0 && asRecord(receipt.plan_progress) && (receipt.plan_progress as JsonRecord).gate === 'UNPUBLISHED_PASSES') {
      const runIdsList = Array.isArray(receipt.run_ids) ? receipt.run_ids.map(String) : [];
      const refreshedProgress = await readPlanProgressSafe(projectId, {
        sync: true,
        runId: runIdsList.at(-1) ?? null,
      });
      if (refreshedProgress) receipt.plan_progress = refreshedProgress;
    }
    const deferred = Boolean(receipt.deferred_verify);
    const caseIdsArr = Array.isArray(receipt.case_ids) ? receipt.case_ids : [];
    const stagedId = String(receipt.case_id ?? caseIdsArr.at(-1) ?? '');
    let verdict: SubmitVerdictResult | null = null;
    let redo = false;
    let loginHeld = false;
    if (isDshHost && !plannedSubmit && !deferred && typeof receipt.candidate_id === 'string' && receipt.candidate_id && stagedId) {
      verdict = submitVerdict(receipt, stagedId, declaredBug, declaredDeviation);
      if (carriesLogin && !loginPublished()) {
        const next = candidatePublication.restage(receipt.candidate_id);
        if (next) receipt.candidate_id = next.id;
        loginHeld = true;
        verdict = { kind: 'pending', reason: `登录用例回放没通过：${verdict.reason || '原因见运行记录'}` };
      }
      const tries = draftSession ? (replayRetries.get(draftSession) ?? 0) : 1;
      redo = verdict.kind === 'broken' && useDraft && draftStepsLen > 0 && tries < 1;
      if (redo && draftSession) {
        setBoundedMap(replayRetries, draftSession, tries + 1);
        candidatePublication.discard(String(receipt.candidate_id));
        if (verdict.category === 'assertion_failed') browserDraft.failClosingAsserts(draftSession, verdict.actual == null ? undefined : String(verdict.actual));
      } else if (draftSession) {
        replayRetries.delete(draftSession);
      }
      receipt.verdict = verdictNote(verdict, { redo });
      const rawDiagnostics = asRecordArray(receipt.diagnostics);
      Reflect.deleteProperty(receipt, 'runs');
      if (verdict.kind === 'pass') {
        Reflect.deleteProperty(receipt, 'diagnostics');
      } else {
        const curSingle = asRecord(payload) && !Array.isArray(payload) ? payload : null;
        const submitRoute = observedTestIds.routeKey(String(curSingle?.start_url || draft?.last_url || ''));
        const activeFrameUrl = String(draft?.active_frames?.at(-1)?.frame_url || recentFrameContext.get(draftSession || '')?.frameUrlPattern || '').trim();
        const compactDiags: JsonRecord[] = rawDiagnostics.slice(0, 3).map((d) => ({
          ...(d.case_id ? { case_id: d.case_id } : {}),
          ...(d.category ? { category: d.category } : {}),
          ...(d.reason ? { reason: String(d.reason).slice(0, 240) } : {}),
          ...(d.actual ? { actual_text: String(d.actual).slice(0, 200) } : {}),
          ...(d.mask ? { mask: d.mask } : {}),
          ...(d.active_frame_url ? { active_frame_url: d.active_frame_url } : (activeFrameUrl ? { active_frame_url: activeFrameUrl } : {})),
        }));
        if (!compactDiags.length && (verdict.reason || verdict.actual || activeFrameUrl)) {
          compactDiags.push({
            ...(verdict.category ? { category: verdict.category } : {}),
            ...(verdict.reason ? { reason: String(verdict.reason).slice(0, 240) } : {}),
            ...(verdict.actual ? { actual_text: String(verdict.actual).slice(0, 200) } : {}),
            ...(activeFrameUrl ? { active_frame_url: activeFrameUrl } : {}),
          });
        }
        if (compactDiags.length) receipt.diagnostics = compactDiags;
        else {
          Reflect.deleteProperty(receipt, 'diagnostics');
        }
        const submitQuirks = callKnowledgeSync('queryErrorQuirks', projectId, {
          route: submitRoute,
          errorCode: verdict.category || 'replay_failed',
          target: stagedId,
          limit: 2,
        }, []);
        if (Array.isArray(submitQuirks) && submitQuirks.length) receipt.known_quirks = submitQuirks;
      }
    } else if (isDshHost && plannedSubmit && !deferred && publishedCount === 0) {
      const curSingle = asRecord(payload) && !Array.isArray(payload) ? payload : null;
      const submitRoute = observedTestIds.routeKey(String(curSingle?.start_url || draft?.last_url || ''));
      const rawDiagnostics = asRecordArray(receipt.diagnostics);
      const firstCat = String(rawDiagnostics[0]?.category || '');
      const submitQuirks = callKnowledgeSync('queryErrorQuirks', projectId, {
        route: submitRoute,
        errorCode: firstCat || 'replay_failed',
        target: stagedId,
        limit: 2,
      }, []);
      if (Array.isArray(submitQuirks) && submitQuirks.length) receipt.known_quirks = submitQuirks;
    }
    if (!body.as_login && !redo) {
      try {
        const submittedItems = Array.isArray(payload)
          ? payload.filter(asRecord)
          : (asRecord(payload) ? [payload] : []);
        const runIdsVal = (Array.isArray(receipt.run_ids) ? receipt.run_ids : []) as unknown as never[];
        const publishedList = Array.isArray(receipt.published_ids)
          ? receipt.published_ids.map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const targetScopeKey = scopeKey(projectId, hostSessionId, taskSessionId);
        if (submittedItems.length > 0) {
          submittedItems.forEach((subItem, idx) => {
            const coversVal = Array.isArray(subItem.covers)
              ? subItem.covers
              : (Array.isArray(body.covers) ? body.covers : []);
            testScope.tickScope(targetScopeKey, {
              item: (subItem.item ?? (idx === 0 ? body.item : null) ?? null) as unknown as null,
              title: String(subItem.title ?? (idx === 0 ? body.title : '') ?? ''),
              designCaseId: String(subItem.case_id ?? subItem.plan ?? (idx === 0 ? (body.case_id ?? body.plan ?? draft?.design_id) : '') ?? ''),
              scenarioId: String(subItem.scenario_id ?? (idx === 0 ? (body.scenario_id ?? draft?.scenario_id) : '') ?? ''),
              featureId: String(subItem.feature_id ?? (idx === 0 ? body.feature_id : '') ?? ''),
              covers: coversVal as unknown as never[],
              caseId: publishedList[idx] || stagedId,
              runIds: runIdsVal,
            });
          });
        } else {
          const coversVal = Array.isArray(body.covers) ? body.covers : [];
          testScope.tickScope(targetScopeKey, {
            item: (body.item ?? null) as unknown as null,
            title: String(body.title ?? ''),
            designCaseId: String(body.case_id ?? body.plan ?? draft?.design_id ?? ''),
            scenarioId: String(body.scenario_id ?? draft?.scenario_id ?? ''),
            featureId: String(body.feature_id ?? ''),
            covers: coversVal as unknown as never[],
            caseId: stagedId,
            runIds: runIdsVal,
          });
        }
      } catch { /* the checklist is bookkeeping: it must never fail a case that is already saved */ }
    }
    if (joinsDataChain && draftSession && typeof receipt.candidate_id === 'string' && receipt.candidate_id && !redo && (deferred || verdict)) {
      const staged = stagedId ? candidatePublication.getCandidateCase(receipt.candidate_id, stagedId).case_obj : null;
      const stageAutomation = chainStageAutomation(staged as CaseLike | null, recordedFailure);
      const stageValid = Boolean(stageAutomation);
      const stagedRec = asRecord(staged) ? (staged as Record<string, unknown>) : null;
      const stagedExt = stagedRec && asRecord(stagedRec.extensions) ? (stagedRec.extensions as Record<string, unknown>) : null;
      const stagedAuto = stagedExt && asRecord(stagedExt.automation) ? (stagedExt.automation as Record<string, unknown>) : null;
      const prerequisites = Array.isArray(stagedAuto?.setup_cases) ? stagedAuto.setup_cases : [];
      const chainLength = prerequisites.length + 1;
      const stagedCrud = stagedExt && asRecord(stagedExt.crud) ? (stagedExt.crud as Record<string, unknown>) : null;
      const stagedCrudOps = Array.isArray(stagedCrud?.ops) ? stagedCrud.ops : [];
      if (!stageValid || !staged || stagedCrudOps.includes('delete') || chainLength >= MAX_DATA_CHAIN_STAGES) {
        browserDraft.endChain(draftSession);
        receipt.data_chain = { ended: true, reason: !stageValid ? 'stage_not_replayable' : (chainLength >= MAX_DATA_CHAIN_STAGES ? 'max_stages' : 'data_deleted') };
      } else {
        browserDraft.extendChain(draftSession, {
          case_id: String(stagedRec?.id ?? ''), revision: stagedRec?.revision, content_hash: executionInputs.contentHash(staged), automation: stageAutomation,
        }, { prerequisites });
        receipt.data_chain = { ended: false, stages: chainLength };
      }
    }
    let curUrlRead: string | null = null;
    const currentUrl = async (): Promise<string> => {
      if (curUrlRead === null && draftSession) {
        curUrlRead = await agent.callAsync(draftSession, ['get', 'url'], { check: false, timeout: 2 })
          .then((r: unknown) => (asRecord(r) && typeof r.url === 'string' && /^https?:/i.test(r.url) ? r.url : ''))
          .catch(() => '');
      }
      return curUrlRead ?? '';
    };
    const submitPassedForPath = Boolean(verdict ? verdict.kind === 'pass' : publishedCount > 0);
    if (isDshHost && (verdict || plannedSubmit) && !redo && useDraft && draftSession && asRecord(payload) && !Array.isArray(payload)) {
      const landedUrl = await currentUrl();
      const rawPathCandidate = recordedActions ? { ...payload, actions: recordedActions } : payload;
      const startUrlStr = String(payload.start_url || '');
      if (!isAuthRouteKey(observedTestIds.routeKey(landedUrl)) && !isLogoutPayload(rawPathCandidate) && isPathCase(rawPathCandidate, startUrlStr, landedUrl, draftPath)) {
        const saved = submitPassedForPath ? projects.findCase(projectId, stagedId) : null;
        const stageAutomation = saved ? chainStageAutomation(saved as CaseLike, false) : null;
        const route = observedTestIds.routeKey(landedUrl);
        const viaFrame = route === observedTestIds.routeKey(startUrlStr);
        const frameKey = viaFrame ? (caseFrameKeys(payload as CaseLike).at(-1) || '') : '';
        if (saved && stageAutomation) {
          const pathObj = {
            case_id: saved.id,
            revision: saved.revision,
            content_hash: executionInputs.contentHash(saved),
            automation: stageAutomation,
            route,
            prerequisites: (saved.extensions && asRecord(saved.extensions.automation) ? (saved.extensions.automation as Record<string, unknown>).setup_cases : undefined) as unknown[] ?? [],
            ...(viaFrame ? { via_frame: true, frame_key: frameKey } : {}),
          };
          browserDraft.setPath(draftSession, pathObj as unknown as Parameters<typeof browserDraft.setPath>[1]);
          saveProjectNavigationPath(projectId, {
            case_id: saved.id,
            title: saved.title,
            start_route: observedTestIds.routeKey(startUrlStr),
            route,
            via_frame: viaFrame,
            frame_key: frameKey,
            prerequisites: pathObj.prerequisites,
          });
          receipt.path = { case_id: saved.id, route, ...(viaFrame && frameKey ? { frame_key: frameKey } : {}) };
        } else if (draftPath && (draftPath.route !== route || (viaFrame && draftPath.via_frame && draftPath.frame_key && draftPath.frame_key !== frameKey))) {
          browserDraft.clearPath(draftSession);
        }
      } else if (attachedPath && submitPassedForPath && draftPath?.via_frame && !draftPath.frame_key && attachedFrameKey) {
        const refined = { ...draftPath, frame_key: attachedFrameKey };
        browserDraft.setPath(draftSession, refined as unknown as Parameters<typeof browserDraft.setPath>[1]);
        saveProjectNavigationPath(projectId, {
          case_id: refined.case_id,
          route: refined.route,
          via_frame: true,
          frame_key: attachedFrameKey,
          prerequisites: refined.prerequisites ?? [],
        });
      }
    }
    const settled = deferred || (Boolean(verdict) && !redo);
    let shouldResetDraft = publishedCount > 0 && !body.as_login;
    if (redo) shouldResetDraft = false;
    else if (useDraft) shouldResetDraft = settled || shouldResetDraftAfterSubmit(receipt, { hasPlanBinding: Boolean(body.plan) });
    if (draftSession && (shouldResetDraft || ((usedStashedLogin || body.as_login) && (publishedCount > 0 || deferred || loginHeld)))) {
      const curUrl = await currentUrl();
      browserDraft.resetAfterSubmit(draftSession, {
        consumedSteps: (shouldResetDraft ? (draftStepsLen || null) : 0) as unknown as null,
        nextStartUrl: curUrl || draft?.last_url || pageViews.get(draftSession)?.url || '',
        clearLoginDraft: Boolean((usedStashedLogin || body.as_login) && (publishedCount > 0 || deferred || loginHeld)),
        savedCase: isDshHost && settled,
      });
      if (curUrl) browserDraft.updateSnapshot(draftSession, { url: curUrl, projectId });
      const curPayload = asRecord(payload) && !Array.isArray(payload) ? payload : null;
      if (isDshHost && shouldResetDraft && curPayload && !curPayload.as_login && Array.isArray(curPayload.actions)) {
        const startRoute = curPayload.start_url ? observedTestIds.routeKey(String(curPayload.start_url)) : '';
        const landedRoute = startRoute ? observedTestIds.routeKey(curUrl || draft?.last_url || String(curPayload.start_url)) : '';
        const replayed = startRoute && landedRoute === startRoute ? replayedActions(curPayload) : [];
        if (!startRoute || landedRoute !== startRoute) browserDraft.setEntry(draftSession, null);
        else if (caseFrameKeys({ actions: replayed }).length) browserDraft.setEntry(draftSession, { route: startRoute, actions: replayed });
      }
    }
    await knowledgeSync.syncCaseKnowledge(projectId, {
      submitted: submitted as unknown as never[],
      publishedIds: publishedIds as unknown as never[],
      landedUrl: (await currentUrl().catch(() => '')) || draft?.last_url || '',
      pathInfo: (receipt.path ?? null) as unknown as null,
      declaredBug,
      stagedId,
    });
    const computedSubmitStepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
    let stepStatus: JsonRecord | null = asRecord(computedSubmitStepStatus) ? computedSubmitStepStatus : null;
    const pendingInvFeatures = projectId
      ? (inventoryMod.getInventory(projectId)?.summary?.pending_features ?? 0)
      : 0;
    const unscannedEntries = projectId
      ? (inventoryMod.getProjectEntryLedger(projectId)?.unscanned_count ?? 0)
      : 0;
    const designCasesCount = Number(stepStatus?.design_cases ?? 0);
    const executedCasesCount = Number(stepStatus?.executed_cases ?? 0);
    if (
      !suppressAutoClose
      && draftSession
      && stepStatus
      && !stepStatus.unplanned_route
      && designCasesCount > 0
      && stepStatus.gate === 'VERIFIED'
      && executedCasesCount >= designCasesCount
      && pendingInvFeatures === 0
      && unscannedEntries === 0
    ) {
      cancelBrowserIdleTimer(draftSession);
      await agent.callAsync(draftSession, ['close'], { check: false, timeout: 10 }).catch(() => { /* ignore auto-close error */ });
      clearBrowserMode(draftSession);
      stepStatus = { ...stepStatus, browser_open: false, browser_auto_closed: true };
    } else if (draftSession && agent.controllerPid(draftSession) !== null) {
      touchBrowserIdleTimer(draftSession);
    }
    return stepStatus ? { ...receipt, step_status: stepStatus } : receipt;
  }) as unknown as Parameters<typeof setExecuteCaseSubmitHandler>[0]);

  app.post('/api/cases/submit', { body: { required: true } }, (ctx: RouteRequestParams) => {
    if (!executeCaseSubmitHandler) throw new HttpException(500, 'case.submit 处理器尚未初始化');
    return executeCaseSubmitHandler(ctx.request, ctx.body ?? {});
  });

  app.post('/api/scope/set', { body: { required: true } }, async (ctx: RouteRequestParams) => {
    const request = ctx.request;
    const body = ctx.body ?? {};
    const isTrusted = getHeader(request, 'x-autoskill-bridge') === '1' || getHeader(request, 'x-autoskill-host') === 'dsh';
    if (!isTrusted || getHeader(request, 'origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的清单登记请求');
    }
    const { hostSessionId, taskSessionId, agentId, bindingId } = extractRequestIdentity(asReqParam(request));
    const fallbackDraft = asDraft(browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    } as unknown as Parameters<typeof browserDraft.findDraftForHostSession>[1]));
    const draftSession = String(body.browser_session || fallbackDraft?.session || '');
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || '').trim(),
      hostSessionId,
      taskSessionId,
      browserSession: draftSession,
      targetUrl: String(body.start_url || fallbackDraft?.start_url || ''),
      dshHost: getHeader(request, 'x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('scope.set 之前先用 autoskill_browser 打开被测网址（自动建项）');
    let items: unknown[] = Array.isArray(body.items) ? body.items : [];
    let source = 'items';
    if (!items.length && body.file) {
      const reqOffset = Number(body.offset) || 0;
      const read: unknown = testScope.readScopeSource(String(body.file), {
        offset: reqOffset,
        full: reqOffset === 0,
      });
      const readRec = asRecord(read) ? read : {};
      if (readRec.kind === 'text') {
        const fullText = String(readRec.text ?? '');
        let reqIngestSummary: JsonRecord | null = null;
        if (reqOffset === 0 && fullText.trim()) {
          const ext = String(readRec.source_ext ?? '').toLowerCase();
          const fmt = ext === '.json' ? 'json' : (ext === '.md' ? 'markdown' : 'auto');
          try {
            const parsedReqs = parseRequirements(fullText, { raw: true, format: fmt });
            if (parsedReqs.requirements.length > 0) {
              reqIngestSummary = withProjectLock(projectId, () => {
                const existingRaw = readRequirementRecords(projectId) ?? [];
                const mergedById = new Map<string, JsonRecord>();
                for (const rawItem of existingRaw) {
                  if (!asRecord(rawItem)) continue;
                  const cid = String(rawItem.id ?? rawItem.req_id ?? rawItem.requirement_id ?? '').trim();
                  if (!cid) continue;
                  mergedById.set(cid, { ...rawItem, id: cid });
                }
                for (const rec of parsedReqs.requirements) {
                  const prev = mergedById.get(rec.id) ?? {};
                  mergedById.set(rec.id, { ...prev, ...rec, id: rec.id });
                }
                const mergedList = [...mergedById.values()];
                const analysisDir = join(projects.path(projectId), 'analysis');
                atomicWrite(join(analysisDir, 'requirements.json'), `${JSON.stringify(mergedList, null, 2)}\n`);
                const reconciled = reconcileSources({
                  dom: inventoryMod.getInventory(projectId),
                  requirement: mergedList,
                });
                atomicWrite(join(analysisDir, 'reconcile.json'), `${JSON.stringify(reconciled, null, 2)}\n`);
                return {
                  requirements_ingested: parsedReqs.requirements.length,
                  requirements_total: mergedList.length,
                  reconcile_summary: reconciled.summary,
                };
              });
            }
          } catch {
            // Keep document paging resilient even if free-form text cannot be parsed as JSON/structured requirements.
          }
        }
        const DOCUMENT_PAGE_PREVIEW_CHARS = 6000;
        const pageText = reqOffset === 0 ? fullText.slice(0, DOCUMENT_PAGE_PREVIEW_CHARS) : fullText;
        const nextOff = reqOffset === 0
          ? (pageText.length < fullText.length ? pageText.length : undefined)
          : readRec.next_offset;
        return {
          ok: true,
          project_id: projectId,
          status: 'document',
          kind: 'text',
          text: pageText,
          total_chars: readRec.total_chars ?? fullText.length,
          ...(nextOff ? { next_offset: nextOff } : {}),
          ...(reqIngestSummary ?? {}),
          message: (nextOff ? `文档还没读完：再调 scope.set（换一个 request_id），payload 带同一个 file 和 offset:${nextOff} 读下一段。` : '')
            + '读完后把要验证的功能点列成标题数组，调 scope.set 并在 payload.items 里登记（每个功能点一条正常、一条异常）。',
        };
      }
      items = Array.isArray(readRec.items) ? readRec.items : [];
      source = 'cases';
    }
    const key = scopeKey(projectId, hostSessionId, taskSessionId);
    const isDshScope = getHeader(request, 'x-autoskill-host') === 'dsh';
    const effectiveAppend = Boolean(body.append);
    if (isDshScope && source === 'items' && body.append === undefined && body.replace !== true) {
      const prevScope = testScope.readScope(key);
      if (prevScope?.items?.some((it: unknown) => Boolean(asRecord(it) && it.done))) {
        const normTitle = (v: unknown) => String(v ?? '').trim().toLowerCase();
        const incomingTitles = new Set(
          items.map((raw) => normTitle(typeof raw === 'string' ? raw : (asRecord(raw) ? (raw.title ?? raw.name) : ''))),
        );
        const retainedDone = prevScope.items.filter(
          (it: unknown) => asRecord(it) && Boolean(it.done) && !incomingTitles.has(normTitle(it.title)),
        );
        if (retainedDone.length > 0) {
          items = [...retainedDone, ...items];
        }
      }
    }
    const setResult = testScope.setScope(key, items, { source, append: effectiveAppend });
    const scope = asRecord(projectScope(key, 10)) ? (projectScope(key, 10) as JsonRecord) : null;
    const stepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession || '', agentId);
    const lifecycleFrozen = setResult?.lifecycle_frozen !== false;
    return {
      ok: true,
      project_id: projectId,
      status: 'registered',
      lifecycle_frozen: lifecycleFrozen,
      ...(!lifecycleFrozen
        ? {
            requires_design_review: true,
            ...(setResult?.freeze_blocked_reason
              ? { freeze_blocked_reason: setResult.freeze_blocked_reason }
              : {}),
          }
        : {}),
      scope,
      message: lifecycleFrozen
        ? `清单已登记 ${scope?.total ?? 0} 条，其中 ${scope?.done ?? 0} 条已有保存的用例。按编号逐条测，每条断言后调 case.submit 并带 item:<编号>；全部测完调 report.build。`
        : `清单已登记 ${scope?.total ?? 0} 条，但因当前项目已有盘点或处于全覆盖模式，scope.set 未自动冻结设计。请先通过 design.append（如需覆盖或精简传 replace:true 或 remove_case_ids）+ design.review(freeze:true) 冻结后再执行 case.submit。`,
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/reports/build', { body: { required: true } }, async (ctx: RouteRequestParams) => {
    const request = ctx.request;
    const body = ctx.body ?? {};
    const isTrusted = getHeader(request, 'x-autoskill-bridge') === '1' || getHeader(request, 'x-autoskill-host') === 'dsh';
    if (!isTrusted || getHeader(request, 'origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的报告生成请求');
    }
    const { hostSessionId, taskSessionId, agentId, bindingId } = extractRequestIdentity(asReqParam(request));
    const fallbackDraft = asDraft(browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    } as unknown as Parameters<typeof browserDraft.findDraftForHostSession>[1]));
    const draftSession = String(body.browser_session || fallbackDraft?.session || '');
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || '').trim(),
      hostSessionId,
      taskSessionId,
      browserSession: draftSession,
      targetUrl: String(body.start_url || fallbackDraft?.start_url || ''),
      dshHost: getHeader(request, 'x-autoskill-host') === 'dsh',
    });
    if (!projectId) throw new Error('report.build 需要提供有效的 project_id（或先用 autoskill_browser 打开被测网址自动建项）');
    const isDshHost = getHeader(request, 'x-autoskill-host') === 'dsh';
    const coverageReason = String(body.reason ?? '').trim();
    const resolvedTaskId = resolveBoundTaskSession(hostSessionId, taskSessionId, draftSession || '', projectId);
    const key = scopeKey(projectId, hostSessionId, taskSessionId);
    const checklist = isDshHost ? testScope.readScope(key) : null;
    const scopeBefore = asRecord(testScope.scopeProgress(checklist, { next: 8 }))
      ? (testScope.scopeProgress(checklist, { next: 8 }) as JsonRecord)
      : null;
    const baseChecklistIds = checklistIds(checklist as unknown as Parameters<typeof checklistIds>[0]);
    let caseIds = baseChecklistIds;
    if (baseChecklistIds && checklist?.source !== 'cases') {
      const sameTaskPublished = projects
        .cases(projectId)
        .filter((c: unknown) => {
          const rec = asRecord(c) ? c : null;
          const ext = rec && asRecord(rec.extensions) ? rec.extensions : null;
          const binding = ext && asRecord(ext.design_binding) ? ext.design_binding : null;
          const bTask = String(binding?.task_id || '').trim();
          return Boolean(bTask && (bTask === resolvedTaskId || (hostSessionId && bTask === hostSessionId)));
        })
        .map((c: unknown) => (asRecord(c) ? String(c.id ?? '') : ''));
      if (sameTaskPublished.length > 0) {
        caseIds = new Set([...baseChecklistIds, ...sameTaskPublished]);
      }
    }
    const scopeOpen = scopeBefore ? Number(scopeBefore.total ?? 0) - Number(scopeBefore.done ?? 0) : 0;
    const activePage = fallbackDraft?.last_url ? observedTestIds.routeKey(fallbackDraft.last_url) : '';
    const gapsBefore = isDshHost && crudApplies(projectId, activePage) ? projectCrud(projectId).gaps : [];
    const pagesBefore = isDshHost
      ? projectPageGaps(projectId, resolvedTaskId, fallbackDraft?.last_url || '').slice(0, 3)
      : [];
    const liveDraft = fallbackDraft || (draftSession ? asDraft(browserDraft.readDraft(draftSession)) : null);
    const draftBlocked = Boolean(liveDraft?.blocker);
    if (isDshHost && liveDraft && !draftBlocked && browserDraft.gateOfDraft(liveDraft as Parameters<typeof browserDraft.gateOfDraft>[0]).write_ops > 0) {
      const unsavedStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'unsaved_steps',
        message: '浏览器里还有没保存的操作：这条测完了就先断言再 case.submit 保存；不打算保存就先 ["restart"] 清掉，然后再调 report.build。',
        ...(unsavedStatus ? { step_status: unsavedStatus } : {}),
      };
    }
    if (isDshHost && body.verify !== false && !draftBlocked && !coverageReason && businessCaseCount(projectId) === 0) {
      const hasAnySaved = savedCases(projectId).length > 0;
      const untested = projectPageGaps(projectId, resolvedTaskId, fallbackDraft?.last_url || '').slice(0, 3);
      const zeroStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'no_business_cases',
        untested_controls: untested,
        message: (hasAnySaved ? '目前只保存了登录用例，' : '目前') + '还没有任何业务功能用例：进入目标页面并验证业务结果，按功能逐条 case.submit，测完再调 report.build。'
          + (untested.length ? `页面上没用过的功能：${pageGapText(untested)}。` : '')
          + '若确有外部阻塞无法继续，请在 payload.reason 中注明客观阻塞原因（报告将标为 incomplete，不会标为 complete）。',
        ...(zeroStatus ? { step_status: zeroStatus } : {}),
      };
    }

    const uncoveredEntries: string[] = [];
    if (isDshHost && body.verify !== false && checklist?.source !== 'cases') {
      const ledger = inventoryMod.getProjectEntryLedger(projectId);
      if (Number(ledger.total ?? 0) > 0) {
        const ledgerStatuses = asRecord(ledger.statuses) ? (ledger.statuses as Record<string, unknown>) : {};
        const coveredPaths = new Set<string>();
        const addUrlPath = (raw: unknown) => {
          const text = String(raw || '').trim();
          if (!text) return;
          try {
            const u = text.startsWith('http://') || text.startsWith('https://')
              ? new URL(text)
              : new URL(text.startsWith('/') ? text : `/${text}`, String(ledger.origin || 'http://localhost'));
            const base = u.pathname ? u.pathname : '/';
            const hashRoute = /^#!?\/[^#\s]*$/.test(u.hash || '') ? u.hash : '';
            coveredPaths.add(hashRoute ? `${base}${hashRoute}` : base);
            if (hashRoute.includes('?')) coveredPaths.add(`${base}${hashRoute.split('?')[0]}`);
          } catch { /* ignore */ }
        };
        const allCases = [
          ...projects.cases(projectId),
          ...candidatePublication.listUnpublished({ projectIds: [projectId] as unknown as null }).map((m) => {
            try { return candidatePublication.getCandidateCase(String(m.candidate_id), String(m.case_id))?.case_obj; } catch { return null; }
          }).filter(Boolean),
        ];
        for (const c of allCases) {
          if (!asRecord(c)) continue;
          const ext = asRecord(c.extensions) ? c.extensions : null;
          const auto = ext && asRecord(ext.automation) ? ext.automation : null;
          addUrlPath(auto?.start_url || c.start_url);
          for (const act of Array.isArray(auto?.actions) ? auto.actions : []) {
            if (asRecord(act) && act.action === 'goto' && act.url) addUrlPath(act.url);
          }
        }
        const dp: unknown = testingMod.getDesignPlan(projectId, { taskId: resolvedTaskId, session: resolvedTaskId });
        const oosRaw = asRecord(dp) && Array.isArray(dp.out_of_scope) ? dp.out_of_scope : [];
        const approvedOosRules: Array<{ kind: 'exact' | 'prefix'; value: string }> = [];
        for (const o of oosRaw) {
          if (!asRecord(o)) continue;
          if (o.user_approved !== true) continue;
          const reason = String(o.reason ?? '').trim();
          if (!isValidOutOfScopeReason(reason)) continue;
          const target = String(o.target ?? o.route ?? o.id ?? '').trim().toLowerCase();
          if (!target) continue;
          if (target.startsWith('prefix:')) {
            const pfx = target.slice('prefix:'.length).trim();
            if (pfx && pfx !== '/' && pfx.length >= 2) approvedOosRules.push({ kind: 'prefix', value: pfx });
          } else {
            approvedOosRules.push({ kind: 'exact', value: target });
          }
        }
        let cfgStartPath = '';
        try {
          const cfg = projects.config(projectId);
          if (cfg?.base_url) cfgStartPath = new URL(String(cfg.base_url)).pathname;
        } catch { /* ignore */ }
        for (const [pathname, fullUrl] of Object.entries((asRecord(ledger.entries) ? ledger.entries : {}) as Record<string, unknown>)) {
          if (coveredPaths.has(pathname)) continue;
          const entryStatusObj = asRecord(ledgerStatuses[pathname]) ? (ledgerStatuses[pathname] as JsonRecord) : null;
          const entryStatus = String(entryStatusObj?.status ?? '').toLowerCase();
          if (entryStatus === 'unreachable' || entryStatus === 'error' || entryStatus === 'external' || entryStatus === 'duplicate') {
            continue;
          }
          if (pathname === cfgStartPath || /\/index\.html?$/i.test(pathname) || pathname === '/') continue;
          const pathLower = pathname.toLowerCase();
          const matchedOos = approvedOosRules.some((rule) =>
            rule.kind === 'exact'
              ? pathLower === rule.value
              : (pathLower === rule.value || pathLower.startsWith(rule.value.endsWith('/') ? rule.value : `${rule.value}/`)),
          );
          if (matchedOos) continue;
          uncoveredEntries.push(String(fullUrl));
        }
      }
    }

    const remainingBefore = Array.isArray(scopeBefore?.remaining) ? scopeBefore.remaining : [];
    if (
      isDshHost
      && body.verify !== false
      && !coverageReason
      && (pagesBefore.length || uncoveredEntries.length || scopeOpen || gapsBefore.length)
    ) {
      const gapText = [
        ...(uncoveredEntries.length
          ? [`站点还有 ${uncoveredEntries.length} 个已发现但尚未覆盖的同源页面入口（下一批待测：${uncoveredEntries.slice(0, 10).join('、')}${uncoveredEntries.length > 10 ? ' 等' : ''}）`]
          : []),
        ...(scopeOpen ? [`清单还有 ${scopeOpen} 条没测：${remainingBefore.map(scopeLine).join('；')}${scopeOpen > remainingBefore.length ? ' 等' : ''}`] : []),
        ...gapsBefore.map((row) => `${row.module} 未测 ${row.missing.join('、')}`),
        ...(pagesBefore.length ? [`页面上没用过的功能（状态切换、各项配置都算）：${pageGapText(pagesBefore)}`] : []),
      ].join('；');
      const bounceStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
      return {
        ok: false,
        project_id: projectId,
        status: 'coverage_incomplete',
        missing: gapsBefore,
        ...(uncoveredEntries.length
          ? {
              untested_entries: {
                remaining_count: uncoveredEntries.length,
                next_urls: uncoveredEntries.slice(0, 25),
              },
            }
          : {}),
        ...(pagesBefore.length ? { untested_controls: pagesBefore } : {}),
        ...(scopeOpen ? { scope: scopeBefore } : {}),
        message: `还没测完：${gapText}。请继续按批盘点（inventory.scan 传 urls）、冻结并执行多步功能用例，全部清零后再调 report.build；`
          + '若某些入口确实受外部条件阻塞无法测试，请在 report.build 传 payload.reason 说明客观依据（报告将被标记为 incomplete）。',
        ...(bounceStatus ? { step_status: bounceStatus } : {}),
      };
    }
    const deliveryDir = validateSafeDeliveryDir(body.delivery_dir);
    const sessionBlocker = asRecord(fallbackDraft?.blocker) ? fallbackDraft.blocker : null;
    if (draftSession) cancelAbandonTimer(draftSession);
    if (draftSession && agent.controllerPid(draftSession) !== null) cancelBrowserIdleTimer(draftSession);
    const verification = body.verify !== false
      ? await caseSubmission.verifyPending(projectId, {
        caseIds: caseIds as unknown as null,
        headed: (body.headed ?? null) as unknown as null,
        waitSeconds: Number(body.wait_seconds ?? 300),
        allowInProcessFallback: true,
      })
      : null;
    const effectiveChecklist = checklist && caseIds && caseIds.size > (baseChecklistIds?.size ?? 0)
      ? {
          ...checklist,
          items: [
            ...checklist.items,
            ...[...caseIds]
              .filter((id) => !baseChecklistIds?.has(id))
              .map((id, idx) => ({ n: checklist.items.length + idx + 1, title: id, done: id })),
          ],
        }
      : checklist;
    const report = await taskReports.forProject(projectId, {
      requirement: (body.requirement ?? null) as unknown as null,
      deliveryDir: deliveryDir as unknown as null,
      verificationRunIds: verificationIds(verification, effectiveChecklist as unknown as Parameters<typeof verificationIds>[1], hostSessionId, agentId) as unknown as never[],
      checklist: effectiveChecklist as unknown as null,
      coverageReason,
      blocker: sessionBlocker as unknown as null,
    });
    const leftovers = candidatePublication.listUnpublished({ projectIds: [projectId] as unknown as null }).filter((item) => !caseIds || caseIds.has(String(item.case_id)));
    const crudAfter = projectCrud(projectId);
    const scopeAfterRaw = projectScope(key, 8);
    const scopeAfter = asRecord(scopeAfterRaw) ? scopeAfterRaw : null;
    const scopeLeft = scopeAfter ? Number(scopeAfter.total ?? 0) - Number(scopeAfter.done ?? 0) : 0;
    const remainingAfter = Array.isArray(scopeAfter?.remaining) ? scopeAfter.remaining : [];
    const inLibrary = projects.cases(projectId).filter((c: unknown) => !caseIds || (asRecord(c) && caseIds.has(String(c.id ?? '')))).length;
    let matrixTruth: JsonRecord | null = null;
    try {
      const covRaw: unknown = buildProjectCoverage(projectId, { session: resolvedTaskId, hostSessionId });
      matrixTruth = asRecord(covRaw) ? covRaw : null;
    } catch { /* ignore if coverage cannot evaluate */ }
    const matrixCanStop = matrixTruth ? matrixTruth.can_stop !== false : true;
    const matrixGate = matrixTruth ? String(matrixTruth.gate ?? '') : '';
    const qaDepthObj = matrixTruth && asRecord(matrixTruth.qa_depth_audit) ? matrixTruth.qa_depth_audit : null;
    const qaDepthFailed = qaDepthObj?.passed === false;
    const incompleteReasons = [
      ...(inLibrary + leftovers.length === 0 ? ['no_cases：尚未提交任何用例'] : []),
      ...(verification?.timed_out ? ['verification_timeout：冷启验真仍在进行，请稍后再调一次 report.build 等待结果'] : []),
      ...(leftovers.some((item) => item.candidate_status === 'blocked') ? ['cases_blocked：有用例受阻未能验真，详见测试报告'] : []),
      ...(!verification?.timed_out && leftovers.some((item) => item.candidate_status === 'pending') ? ['cases_not_verified：有用例尚未验真'] : []),
      ...(scopeLeft ? [`scope_remaining：清单还有 ${scopeLeft} 条没测（${remainingAfter.map(scopeLine).join('；')}${scopeLeft > remainingAfter.length ? ' 等' : ''}）`] : []),
      ...(uncoveredEntries.length ? [`uncovered_entries：仍有 ${uncoveredEntries.length} 个已发现入口未覆盖`] : []),
      ...(inLibrary + leftovers.length > 0 && businessCaseCount(projectId) === 0 ? ['no_business_cases：只保存了登录用例'] : []),
      ...(crudAfter.gaps.length && crudApplies(projectId, activePage) ? [`crud_gaps：${crudAfter.gaps.map((row) => `${row.module} 未测 ${row.missing.join('、')}`).join('；')}`] : []),
      ...(pagesBefore.length ? [`page_gaps：${pageGapText(pagesBefore)}`] : []),
      ...(qaDepthFailed ? ['qa_depth_failed：QA 深度审计未通过'] : []),
      ...(!matrixCanStop && matrixGate ? [`coverage_gate_${matrixGate.toLowerCase()}：覆盖门禁尚未清零（${matrixGate}）`] : []),
      ...(sessionBlocker ? [`environment_blocker：${String(sessionBlocker.reason || sessionBlocker.category || '')}`] : []),
      ...(report.status !== 'ready' ? ['report_not_ready：报告文件未生成'] : []),
    ];
    let closedBrowser = false;
    if (draftSession) {
      if (agent.controllerPid(draftSession) !== null) {
        await agent.callAsync(draftSession, ['close'], { check: false, timeout: 10 }).catch(() => { /* ignore auto-close error */ });
        clearBrowserMode(draftSession);
        closedBrowser = true;
      }
      browserDraft.clearDraft(draftSession, { keepContext: false, projectId });
      pageViews.delete(draftSession);
    } else if (agentId) {
      browserDraft.clearProjectDrafts(projectId, {
        hostSessionId,
        taskSessionId,
        agentId,
        ...(bindingId ? { bindingId } : {}),
      } as unknown as Parameters<typeof browserDraft.clearProjectDrafts>[1]);
    }
    const computedReportStepStatus = await computeDshStepStatus(hostSessionId, projectId, draftSession, agentId);
    let stepStatus: JsonRecord | null = asRecord(computedReportStepStatus) ? computedReportStepStatus : null;
    if (closedBrowser && stepStatus) {
      stepStatus = { ...stepStatus, browser_open: false, browser_auto_closed: true };
    }
    const reportOutcome = report.outcome;
    const isDeviationItem = (item: { candidate_id: string; case_id: string }): boolean => {
      try {
        const obj: unknown = candidatePublication.getCandidateCase(item.candidate_id, item.case_id).case_obj;
        const ext = asRecord(obj) && asRecord(obj.extensions) ? obj.extensions : null;
        const dev = ext && asRecord(ext.requirement_deviation) ? ext.requirement_deviation : null;
        return dev?.flagged === true;
      } catch {
        return false;
      }
    };
    const isDefect = (item: { candidate_id: string; case_id: string }): boolean => {
      try {
        const obj: unknown = candidatePublication.getCandidateCase(item.candidate_id, item.case_id).case_obj;
        const ext = asRecord(obj) && asRecord(obj.extensions) ? obj.extensions : null;
        const dev = ext && asRecord(ext.requirement_deviation) ? ext.requirement_deviation : null;
        if (dev?.flagged === true) return false;
        const rr = ext && asRecord(ext.recording_result) ? ext.recording_result : null;
        if (rr?.status !== 'Fail') return false;
        return !isScriptLocatorError(rr.reason);
      } catch {
        return false;
      }
    };
    const deviationsFromCandidates = reportOutcome ? [] : leftovers.filter((item) => isDeviationItem(item as unknown as Parameters<typeof isDeviationItem>[0]));
    const defectsFromCandidates = reportOutcome ? [] : leftovers.filter((item) => isDefect(item as unknown as Parameters<typeof isDefect>[0]));
    const deferredPending = leftovers.filter(
      (item) =>
        item.candidate_status === 'pending'
        && !deviationsFromCandidates.includes(item)
        && !defectsFromCandidates.includes(item),
    );
    const deviationIds = reportOutcome
      ? [...reportOutcome.requirement_deviations]
      : deviationsFromCandidates.map((item) => String(item.case_id));
    const productBugIds = reportOutcome
      ? [...reportOutcome.product_bugs]
      : defectsFromCandidates.map((item) => String(item.case_id));
    const needsFixIds = reportOutcome
      ? [...reportOutcome.needs_fix]
      : leftovers
          .filter(
            (item) =>
              !deviationsFromCandidates.includes(item)
              && !defectsFromCandidates.includes(item)
              && !deferredPending.includes(item),
          )
          .map((item) => String(item.case_id));
    const deferVerifyCount = reportOutcome ? reportOutcome.defer_verify : deferredPending.length;
    const outcome = {
      in_library: inLibrary,
      ...(scopeAfter ? { checklist: { total: scopeAfter.total, submitted: scopeAfter.done, remaining: scopeLeft } } : {}),
      product_bugs: productBugIds,
      requirement_deviations: deviationIds,
      defer_verify: deferVerifyCount,
      deferred_pending: deferredPending.map((item) => item.case_id),
      needs_fix: needsFixIds,
      message: `已入用例库 ${inLibrary} 条（可重复回放）；需求偏差 ${deviationIds.length} 条${deviationIds.length ? '（见功能测试用例备注与 Bug 清单）' : ''}；产品缺陷 ${productBugIds.length} 条${productBugIds.length ? '（见 Bug 清单）' : ''}；待验真/延后回放 ${deferVerifyCount} 条${deferredPending.length ? `（${deferredPending.map((item) => item.case_id).join('、')}，尚未执行回放，不计为失败）` : ''}；没通过回放的用例 ${needsFixIds.length} 条${needsFixIds.length ? `（${needsFixIds.join('、')}，不是产品缺陷，原因见测试报告）` : ''}。向用户汇报时照这组数字说${needsFixIds.length || deviationIds.length || productBugIds.length ? '，不要说成全部通过' : ''}。`,
    };
    if (stepStatus && leftovers.length) stepStatus = { ...stepStatus, unpublished_cases: leftovers.length };
    return {
      ok: true,
      project_id: projectId,
      status: incompleteReasons.length ? 'incomplete' : 'complete',
      ...(incompleteReasons.length && coverageReason ? { blocked_reason: coverageReason } : {}),
      incomplete_reasons: incompleteReasons,
      outcome,
      failed_cases: leftovers.filter((item) => item.candidate_status === 'failed').map((item) => item.case_id),
      crud: { modules: crudAfter.modules, ...(coverageReason ? { reason: coverageReason } : {}) },
      report_id: report.report_id,
      report_task_id: report.task_id ?? `project-${projectId}`,
      verification,
      report,
      delivery: report.delivery ?? null,
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  const resolvePlanRequestScope = (request: CaseHttpRequest, body: JsonRecord, opLabel: string) => {
    const isTrusted = getHeader(request, 'x-autoskill-bridge') === '1' || getHeader(request, 'x-autoskill-host') === 'dsh';
    if (!isTrusted || getHeader(request, 'origin')) {
      throw new HttpException(403, '只接受本地受信任宿主或命令行的计划写入请求');
    }
    const { hostSessionId, taskSessionId, agentId, bindingId } = extractRequestIdentity(asReqParam(request));
    const explicitBrowserSession = String(body.browser_session || '').trim();
    const fallbackDraft = asDraft(browserDraft.findDraftForHostSession(hostSessionId, {
      taskSessionId,
      ...(agentId ? { agentId } : {}),
      ...(bindingId ? { bindingId } : {}),
    } as unknown as Parameters<typeof browserDraft.findDraftForHostSession>[1]));
    let foundDraft = explicitBrowserSession ? asDraft(browserDraft.readDraft(explicitBrowserSession)) : fallbackDraft;
    if (foundDraft && !foundDraft.last_url && !foundDraft.start_url && fallbackDraft) {
      foundDraft = fallbackDraft;
    }
    const browserSession = explicitBrowserSession || foundDraft?.session || '';
    const draftUrl = foundDraft?.last_url || foundDraft?.start_url || '';
    const projectId = resolveOrAutoBindProject({
      projectId: String(body.project_id || ''),
      hostSessionId,
      taskSessionId,
      browserSession,
      targetUrl: String(body.base_url || draftUrl || ''),
      dshHost: getHeader(request, 'x-autoskill-host') === 'dsh',
    });
    if (!projectId) {
      throw new Error(`${opLabel} 无法确定目标项目；请先用 autoskill_browser 打开被测网址或传入 project_id`);
    }
    let effectiveSess = taskSessionId;
    if (!effectiveSess && hostSessionId) {
      try {
        const listed = hostBindings.listBindings('dsh', hostSessionId);
        const selId = listed.selection?.binding_id;
        const items = Array.isArray(listed.bindings?.items) ? listed.bindings.items : [];
        const bound = items.find((b: unknown) => asRecord(b) && b.id === selId);
        if (asRecord(bound) && typeof bound.task_session_id === 'string' && bound.task_session_id) {
          effectiveSess = bound.task_session_id;
        }
      } catch { /* ignore */ }
    }
    if (!effectiveSess) effectiveSess = browserSession || `task-${projectId}`;
    const currentRoute = planMod.normalizeRoutePath(String(body.route || draftUrl || body.base_url || ''));
    return { hostSessionId, taskSessionId, agentId, bindingId, projectId, browserSession, effectiveSess, currentRoute };
  };

  app.post('/api/plans/write', { body: { required: true } }, async (ctx: RouteRequestParams) => {
    const body = ctx.body ?? {};
    const { hostSessionId, taskSessionId, agentId, bindingId, projectId, browserSession, effectiveSess, currentRoute } = resolvePlanRequestScope(
      ctx.request,
      body,
      'plan.write',
    );
    if (browserSession && agent.controllerPid(browserSession) !== null) touchBrowserIdleTimer(browserSession);
    const designPayload: JsonRecord = asRecord(body.plan) ? body.plan : {
      features: body.features,
      cases: body.cases,
      ...(body.out_of_scope ? { out_of_scope: body.out_of_scope } : {}),
      ...(body.visited_routes ? { visited_routes: body.visited_routes } : {}),
      ...(body.route ? { route: body.route } : {}),
    };
    coverageMod.normalizeDesign(designPayload, { strictStructure: true });

    const writtenRaw: unknown = await taskContext.withSession(effectiveSess, () => planMod.write(projectId, designPayload, {
      delivery: body.draft_markdown !== true,
      requirement: body.requirement != null ? String(body.requirement) : null,
      strictStructure: true,
      ...(currentRoute ? { visitedRoutes: [currentRoute] } : {}),
    }));
    const written = asRecord(writtenRaw) ? writtenRaw : {};
    const activePlaybooks = getDiscoveredPlaybooks(browserSession, (written.visited_routes ?? null) as unknown as never[]);
    const playbookAudit = activePlaybooks.length > 0 ? evaluatePlaybookCoverage(designPayload, activePlaybooks as unknown as Parameters<typeof evaluatePlaybookCoverage>[1]) : null;
    if (agentId) {
      browserDraft.clearProjectDrafts(projectId, {
        session: browserSession || effectiveSess,
        hostSessionId,
        taskSessionId,
        agentId,
        ...(bindingId ? { bindingId } : {}),
      } as unknown as Parameters<typeof browserDraft.clearProjectDrafts>[1]);
    }
    const stepStatus = attachPlaybookHintToStepStatus(
      await computeDshStepStatus(hostSessionId, projectId, browserSession, agentId),
      playbookAudit,
    );
    return {
      ...written,
      project_id: projectId,
      ...(playbookAudit ? { playbook_audit: playbookAudit } : {}),
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/plans/append', { body: { required: true } }, async (ctx: RouteRequestParams) => {
    const body = ctx.body ?? {};
    const { hostSessionId, agentId, projectId, browserSession, effectiveSess, currentRoute } = resolvePlanRequestScope(
      ctx.request,
      body,
      'plan.append',
    );
    if (browserSession && agent.controllerPid(browserSession) !== null) touchBrowserIdleTimer(browserSession);
    const deltaPayload: JsonRecord = asRecord(body.plan) ? body.plan : {
      ...(body.features !== undefined ? { features: body.features } : {}),
      ...(body.cases !== undefined ? { cases: body.cases } : {}),
      ...(body.out_of_scope !== undefined ? { out_of_scope: body.out_of_scope } : {}),
      ...(body.visited_routes !== undefined ? { visited_routes: body.visited_routes } : {}),
      ...(body.route !== undefined ? { route: body.route } : {}),
    };

    const appendedRaw: unknown = await taskContext.withSession(effectiveSess, () => planMod.append(projectId, deltaPayload, {
      delivery: body.draft_markdown !== true,
      requirement: body.requirement != null ? String(body.requirement) : null,
      strictStructure: true,
      ...(currentRoute ? { visitedRoutes: [currentRoute] } : {}),
    }));
    const appended = asRecord(appendedRaw) ? appendedRaw : {};
    if (browserSession) {
      browserDraft.clearDraft(browserSession, { keepContext: true, projectId });
    }
    const activePlaybooks = getDiscoveredPlaybooks(browserSession, (appended.visited_routes ?? null) as unknown as never[]);
    const mergedDesign = activePlaybooks.length > 0
      ? (await taskContext.withSession(effectiveSess, () => planMod.readSourceDesign(projectId))) || deltaPayload
      : null;
    const playbookAudit = activePlaybooks.length > 0 ? evaluatePlaybookCoverage(mergedDesign ?? deltaPayload, activePlaybooks as unknown as Parameters<typeof evaluatePlaybookCoverage>[1]) : null;
    const stepStatus = attachPlaybookHintToStepStatus(
      await computeDshStepStatus(hostSessionId, projectId, browserSession, agentId),
      playbookAudit,
    );
    return {
      ...appended,
      project_id: projectId,
      ...(playbookAudit ? { playbook_audit: playbookAudit } : {}),
      ...(stepStatus ? { step_status: stepStatus } : {}),
    };
  });

  app.post('/api/cases/delete', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, (ctx: RouteRequestParams) => {
    const items = ctx.body?.items;
    if (!Array.isArray(items)) throw new Error('items 必须是包含 project_id、case_id 的数组');
    return deleteSelected(deleteCasesPayload, items as DeleteCaseItemInput[], ctx.expected_workspace);
  });

  app.delete('/api/runs/{run_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
  }, (ctx: RouteRequestParams) => (
    deleteSelected(deleteRunsPayload, [String(ctx.request.path_params?.run_id ?? '')], ctx.expected_workspace)
  ));

  app.post('/api/runs/delete', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, (ctx: RouteRequestParams) => {
    const runIds = ctx.body?.run_ids;
    if (!Array.isArray(runIds)) throw new Error('run_ids 必须是运行标识数组');
    return deleteSelected(deleteRunsPayload, runIds.map(String), ctx.expected_workspace);
  });
}
