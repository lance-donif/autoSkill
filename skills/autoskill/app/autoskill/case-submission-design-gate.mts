// Login prerequisites, plan sheet resolution, formal design gate, and candidate case construction.
import { textOrEmpty } from './core/text.mts';
import { dirname } from 'node:path';
import * as builder from './builder.mts';
import * as candidatePublication from './candidate-publication.mts';
import * as caseDocument from './case-document.mts';
import { computeCaseKey, isPositiveLoginFlow, resolveAnchorNodeId } from './case-key.mts';
import { crudProfile } from './control-playbooks.mts';
import * as database from './database.mts';
import { isRecord } from './files.mts';
import { withWorkspace, workspace } from './paths.mts';
import { readRequirementRecords } from './project-files.mts';
import * as projects from './projects.mts';
import { buildPlanCaseDocument } from './recorder/session.mts';
import { warn as logWarn } from './runtime-log.mts';
import * as taskContext from './task-context.mts';
import * as testScope from './test-scope.mts';
import {
  assertNoExploratoryPackaging,
  buildFormalDesignBinding,
  getDesignPlan,
  getLifecycle,
  shouldBlockScopeAutoFreeze,
  validateDesignBinding,
} from './testing/index.mts';
import {
  applyMetadata,
  checkOracleSafety,
  maybeSynthesizeUiCaseProse,
  normalizeApiFields,
  normalizeUiAutomation,
  resolveDependsOn,
} from './case-submission-normalize.mts';
import {
  asErrorWithMessage,
  asString,
  getRec,
  makeCodedError,
  type CandidateEntry,
  type CaseAuth,
  type CaseRecord,
  type DesignBinding,
  type FrozenDesign,
  type JsonRecord,
  type LoadedPlan,
  type ParsedSubmitItem,
  type PlanCaseRow,
  type PlanExecLike,
  type PlanLike,
  type PlanSheet,
  type RunnerLike,
} from './case-submission-types.mts';

export function assertLoginPrerequisite(
  projectId: string,
  parsedItems: readonly ParsedSubmitItem[],
  { root = workspace() }: { root?: string } = {},
): void {
  const uiItems = parsedItems.filter((entry) => entry.kind === 'ui');
  if (!uiItems.length) return;
  const auth = projects.auth(projectId, root) as CaseAuth;
  const activeCases = projects.cases(projectId, { root }) as CaseRecord[];
  const activeIds = new Set(activeCases.map((item) => item.id));
  if (auth.ui_case && activeIds.has(auth.ui_case)) return;
  if (candidatePublication.findStagedLogin(projectId, 'ui', root)) return;
  if (uiItems.some((entry) => Boolean(entry.item.as_login))) return;
  if (uiItems.some((entry) => !entry.item.no_login)) {
    throw new Error(
      '项目尚未绑定登录前置用例：请在同批提交 as_login:true 的登录用例（密码可直接明文填写）。'
      + '用户说“不测登录”只表示不设计登录功能场景，登录前置仍必须入库；确实免登录的站点请对该用例显式写 no_login:true',
    );
  }
}

export async function readPlanProgressSafe(
  projectId: string,
  { folder = null, sync = false, runId = null, planMod = null, root = workspace() }: {
    folder?: string | null;
    sync?: boolean;
    runId?: string | null;
    planMod?: PlanLike | null;
    root?: string;
  } = {},
): Promise<unknown> {
  try {
    const plan = (planMod ?? await import('./plan.mts')) as unknown as PlanLike;
    const activeFolder = folder ?? (typeof plan.resolveProjectPlanFolder === 'function'
      ? plan.resolveProjectPlanFolder(projectId, { root })
      : null);
    let syncError: unknown = null;
    if (sync && activeFolder && typeof plan.sync === 'function') {
      try {
        const res = withWorkspace(root, () => plan.sync?.({
          quiet: true,
          folder: activeFolder,
          root,
          ...(runId ? { runId } : {}),
        }));
        if (isRecord(res) && res.error) {
          syncError = res.error;
          logWarn('task', 'plan.sync_failed', {
            project_id: projectId,
            ...(runId ? { run_id: runId } : {}),
            meta: { folder: activeFolder, error: res.error },
          });
        }
      } catch (err) {
        syncError = asErrorWithMessage(err).message;
        logWarn('task', 'plan.sync_failed', {
          project_id: projectId,
          ...(runId ? { run_id: runId } : {}),
          meta: { folder: activeFolder, error: syncError },
        });
      }
    }
    const progress = typeof plan.projectProgress === 'function'
      ? plan.projectProgress(projectId, { folder: activeFolder, root })
      : null;
    if (isRecord(progress)) {
      const judged = typeof progress.judged === 'number' && Number.isFinite(progress.judged)
        ? progress.judged
        : 0;
      const executed = typeof progress.executed === 'number' && Number.isFinite(progress.executed)
        ? progress.executed
        : 0;
      if (judged > 0 && executed < judged) {
        logWarn('task', 'plan.progress_invariant_corrected', {
          project_id: projectId,
          ...(runId ? { run_id: runId } : {}),
          meta: { folder: activeFolder, executed, judged },
        });
        return {
          ...progress,
          executed: judged,
          ...(syncError ? { sync_error: syncError } : {}),
        };
      }
      if (syncError) return { ...progress, sync_error: syncError };
    }
    return progress;
  } catch {
    return null;
  }
}

export function ensureRequirementRecords(projectId: string, c: CaseRecord, root = workspace()): void {
  const rawReqs = readRequirementRecords(projects.path(projectId, root)) as unknown[];
  const existingReqs = new Set(
    rawReqs
      .filter((r): r is JsonRecord => isRecord(r) && Boolean((r as JsonRecord).id))
      .map((r) => asString(r.id)),
  );
  const missing = (c.requirement_ids ?? [])
    .filter((rid) => !existingReqs.has(rid))
    .map((rid) => ({ id: rid, module: c.module || '未分组', title: c.title || rid, source: 'autoskill case submit' }));
  if (missing.length) projects.syncRequirementRecords(projectId, missing, { candidateCases: [c], root });
}

export function allocateCaseId(
  projectId: string,
  kind: string,
  reservedIds: Set<string> | null = null,
  root = workspace(),
): string {
  const prefix = kind === 'ui' ? 'TC-UI-' : 'TC-API-';
  let number = Number.parseInt(candidatePublication.nextCaseId(projectId, kind, root).slice(prefix.length), 10);
  if (reservedIds) {
    while (reservedIds.has(`${prefix}${String(number).padStart(3, '0')}`)) {
      number += 1;
    }
  }
  const allocated = `${prefix}${String(number).padStart(3, '0')}`;
  if (reservedIds) reservedIds.add(allocated);
  return allocated;
}

export function parseOptionalStr(payload: JsonRecord, key: string): string | null {
  if (!Object.hasOwn(payload, key) || payload[key] === null || payload[key] === undefined) return null;
  const raw = payload[key];
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`${key} 必须是非空字符串`);
  return raw.trim();
}

export function validateCaseHeader(payload: unknown, index: number | null = null): [string, 'ui' | 'api'] {
  const prefix = index !== null ? `第 ${index} 条` : '';
  if (!isRecord(payload)) throw new Error(`${prefix}用例输入必须是 JSON 对象`);
  const rec = payload as JsonRecord;
  const title = textOrEmpty(rec.title).trim();
  if (!title) throw new Error(`${prefix}用例缺少有效的 title`);
  const kind = String(rec.kind ?? 'ui').trim().toLowerCase();
  if (kind !== 'ui' && kind !== 'api') throw new Error(`${prefix}用例 kind 只能是 ui 或 api`);
  return [title, kind];
}

export async function loadProjectPlanSheet(
  projectId: string,
  { planMod = null, planExecMod = null, root = workspace() }: {
    planMod?: PlanLike | null;
    planExecMod?: PlanExecLike | null;
    root?: string;
  } = {},
): Promise<LoadedPlan> {
  const plan = (planMod ?? await import('./plan.mts')) as unknown as PlanLike;
  const planExec = (planExecMod ?? await import('./plan-execution.mts')) as unknown as PlanExecLike;
  let directError: string | null = null;
  try {
    const sheet = typeof plan.show === 'function' ? plan.show({ recording: true, projectId, root }) : null;
    if (sheet && (!sheet.project || sheet.project === projectId)) return { sheet, plan, planExec, error: null };
    if (sheet?.project && sheet.project !== projectId) directError = '用例设计表属于其他项目，未将其功能描述套用到本次提交';
  } catch (error) {
    directError = asErrorWithMessage(error).message;
  }
  try {
    if (typeof planExec.registered === 'function' && typeof plan.useFolder === 'function' && typeof plan.show === 'function') {
      const [chosen, matches] = planExec.registered(projectId, String(taskContext.sessionId() || ''), { root });
      const uniqueTasks = [...new Map((matches ?? []).map((m) => [m.task_id, m])).values()];
      const picked = chosen ?? (uniqueTasks.length === 1 ? uniqueTasks[0] : null);
      if (picked && typeof picked.folder === 'string' && picked.folder) {
        const regSheet = plan.useFolder(picked.folder, () => plan.show?.({ recording: true, root }) ?? null);
        if (regSheet && (!regSheet.project || regSheet.project === projectId)) return { sheet: regSheet, plan, planExec, error: null };
      }
    }
  } catch { /* Keep original lookup error when fallback registry cannot resolve. */ }
  return { sheet: null, plan, planExec, error: directError || '当前会话没有活动用例设计表' };
}

export function inferPlanCaseFromSheet(
  sheet: PlanSheet | null,
  payload: JsonRecord,
  usedPlanIds: Set<string>,
): string | null {
  if (!sheet || !Array.isArray(sheet.cases) || !sheet.cases.length) return null;
  const rows = sheet.cases.filter((r) => r?.id && !usedPlanIds.has(r.id));
  if (!rows.length) return null;
  const unexecuted = rows.filter((r) => !r.status || r.status === '未执行' || r.status === 'NotRun');
  const norm = (s: unknown): string => String(s || '').trim().toLowerCase();
  const titleNorm = norm(payload.title);
  const explicitIdNorm = norm(payload.id || payload.case_id || '');
  const matchesIdOrTitle = (row: PlanCaseRow): boolean => {
    const rid = norm(row.id);
    if (explicitIdNorm && rid === explicitIdNorm) return true;
    return Boolean(titleNorm) && (
      rid === titleNorm
      || norm(row.title) === titleNorm
      || titleNorm.startsWith(`${rid} `)
      || titleNorm.startsWith(`${rid}:`)
      || titleNorm.startsWith(`${rid}：`)
    );
  };
  const exactUnexec = unexecuted.filter(matchesIdOrTitle);
  if (exactUnexec.length === 1 && exactUnexec[0]?.id) return exactUnexec[0].id;
  if (!payload.as_login && titleNorm.length >= 4) {
    const subUnexec = unexecuted.filter((row) => {
      const rt = norm(row.title);
      return rt.length >= 4 && (rt.includes(titleNorm) || titleNorm.includes(rt));
    });
    if (subUnexec.length === 1 && subUnexec[0]?.id) return subUnexec[0].id;
  }
  if (!payload.as_login && sheet.cases.length === 1 && unexecuted.length === 1 && unexecuted[0]?.id) {
    return unexecuted[0].id;
  }
  return null;
}

async function resolvePlanDocument(
  projectId: string,
  planCase: string,
  { loadedPlan = null, planMod = null, planExecMod = null, runnerMod = null, root = workspace() }: {
    loadedPlan?: LoadedPlan | null;
    planMod?: PlanLike | null;
    planExecMod?: PlanExecLike | null;
    runnerMod?: RunnerLike | null;
    root?: string;
  } = {},
): Promise<[JsonRecord | null, string | null, string | null, string[]]> {
  try {
    const { sheet, plan, planExec, error } = loadedPlan ?? await loadProjectPlanSheet(projectId, { planMod, planExecMod, root });
    if (!sheet) throw new Error(error || '当前会话没有活动用例设计表');
    const row = (sheet.cases ?? []).find((item) => item.id === planCase);
    if (!row) throw new Error(`设计表中未找到用例 ${planCase}`);
    const buildDoc = buildPlanCaseDocument as unknown as (
      pid: string,
      s: PlanSheet,
      r: PlanCaseRow,
      p: PlanLike,
      pe: PlanExecLike,
      rt: string,
    ) => unknown;
    const document = buildDoc(projectId, sheet, row, plan, planExec, root) as JsonRecord;
    const excelPath = asString(sheet.excel);
    const folder = runnerMod?.planFolder ? dirname(runnerMod.planFolder(excelPath)) : dirname(excelPath);
    const rowCovers = Array.isArray(row.covers) ? row.covers.filter(Boolean) : [];
    return [document, folder, null, rowCovers];
  } catch (error) {
    return [null, null, `功能设计未能关联：${asErrorWithMessage(error).message}`, []];
  }
}

function resolveTaskLifecycleFrozen(
  projectId: string,
  payload: JsonRecord,
  root: string,
  { hostSessionId = '', taskSessionId = '' }: { hostSessionId?: string; taskSessionId?: string } = {},
): FrozenDesign | null {
  const payloadBinding = getRec(payload.design_binding);
  const explicitTask = String(
    payload.task_id
      ?? payload.taskId
      ?? payloadBinding.task_id
      ?? payload.task_session_id
      ?? payload.session_id
      ?? (taskSessionId || taskContext.sessionId() || ''),
  ).trim();
  const hostId = String(payload.host_session_id || hostSessionId || '').trim();

  const readForKey = (tid: string): FrozenDesign | null => {
    const lc = getLifecycle(projectId, { taskId: tid, session: tid, root }) as unknown as JsonRecord;
    if (!lc.design_hash || !lc.design_version) return null;
    if (!lc.frozen_at && !['READY', 'EXECUTING', 'VERIFYING', 'AUDITING'].includes(asString(lc.phase))) return null;
    const dp = getDesignPlan(projectId, { taskId: tid, session: tid, root }) as unknown as JsonRecord;
    return {
      project_id: projectId,
      task_id: asString(lc.task_id),
      design_version: lc.design_version,
      design_hash: asString(lc.design_hash),
      active_case_id: lc.active_case_id ? asString(lc.active_case_id) : null,
      cases: Array.isArray(dp.cases) ? (dp.cases as JsonRecord[]) : [],
      scenarios: Array.isArray(dp.scenarios) ? (dp.scenarios as JsonRecord[]) : [],
    };
  };

  const hasInventoryOrFullCoverage = (): boolean => {
    const checkLc = (tid: string): boolean => {
      try {
        const lc = getLifecycle(projectId, { taskId: tid, session: tid, root }) as unknown as JsonRecord;
        return lc.coverage_mode === 'full_coverage';
      } catch {
        return false;
      }
    };
    if ((explicitTask && checkLc(explicitTask)) || (hostId && checkLc(hostId)) || checkLc('default')) {
      return true;
    }
    try {
      const invExists = database.withConnection((conn) => {
        const hasPages = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_pages'").get();
        if (hasPages && conn.prepare('SELECT 1 AS ok FROM inventory_pages WHERE project_id = ? LIMIT 1').get(projectId)) {
          return true;
        }
        const hasSrc = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='inventory_sources'").get();
        return Boolean(hasSrc && conn.prepare('SELECT 1 AS ok FROM inventory_sources WHERE project_id = ? LIMIT 1').get(projectId));
      }, { root, readOnly: true });
      return Boolean(invExists);
    } catch {
      return false;
    }
  };

  if (explicitTask) {
    const exact = readForKey(explicitTask);
    if (exact) return exact;
    if (hostId) {
      const byHost = readForKey(hostId);
      if (byHost) return byHost;
    }
    if (hasInventoryOrFullCoverage()) return null;
    const scoped = testScope.readScope(testScope.taskKey(projectId, hostId, explicitTask), { root }) as JsonRecord | null;
    if (Array.isArray(scoped?.items) && scoped.items.length) {
      return {
        project_id: projectId,
        task_id: explicitTask,
        design_version: 1,
        design_hash: `scope-${explicitTask}`,
        active_case_id: null,
        cases: scoped.items as JsonRecord[],
        scenarios: [],
      };
    }
    return null;
  }

  for (const candidate of [hostId, 'default'].filter(Boolean)) {
    const hit = readForKey(candidate);
    if (hit) return hit;
  }
  const dbOne = database.one as unknown as (sql: string, params: unknown[], r: string) => unknown;
  const latestRow = dbOne(
    "SELECT session_id FROM task_lifecycles WHERE project_id = ? AND design_hash != '' ORDER BY updated_at DESC LIMIT 1",
    [projectId],
    root,
  ) as JsonRecord | null;
  if (latestRow?.session_id) {
    const hit = readForKey(asString(latestRow.session_id));
    if (hit) return hit;
  }
  if (hasInventoryOrFullCoverage()) return null;
  const directScope = testScope.readScope(projectId, { root }) as JsonRecord | null;
  if (Array.isArray(directScope?.items) && directScope.items.length) {
    return {
      project_id: projectId,
      task_id: 'default',
      design_version: 1,
      design_hash: 'scope-default',
      active_case_id: null,
      cases: directScope.items as JsonRecord[],
      scenarios: [],
    };
  }
  return null;
}

function resolveSheetFrozen(projectId: string, loadedPlan: LoadedPlan | null): FrozenDesign | null {
  const sheet = loadedPlan?.sheet;
  if (!sheet || (sheet.project && sheet.project !== projectId)) return null;
  if (!sheet.design_hash && (!Array.isArray(sheet.cases) || !sheet.cases.length)) return null;
  return {
    project_id: projectId,
    task_id: asString(sheet.task_id || sheet.draft_task_id || taskContext.sessionId() || 'default'),
    design_version: sheet.design_version ?? 1,
    design_hash: asString(sheet.design_hash || 'sheet-frozen'),
    active_case_id: null,
    cases: Array.isArray(sheet.cases) ? sheet.cases : [],
    scenarios: [],
  };
}

function matchDesignEntry(frozen: FrozenDesign, payload: JsonRecord, planCase: string | null): JsonRecord | null {
  const norm = (s: unknown): string => String(s || '').trim().toLowerCase();
  const payloadBinding = getRec(payload.design_binding);
  const explicitCase = textOrEmpty(planCase
      ?? payload.case_id
      ?? payload.design_id
      ?? payloadBinding.case_id
      ?? payloadBinding.design_id).trim();
  const explicitScenario = textOrEmpty(payload.scenario_id
      ?? payload.scenario
      ?? payloadBinding.scenario_id).trim();
  const itemIdx = Number(payload.item);
  if (Number.isInteger(itemIdx) && itemIdx >= 1 && itemIdx <= frozen.cases.length) {
    return frozen.cases[itemIdx - 1] ?? null;
  }
  if (explicitCase) {
    const byId = frozen.cases.find((item) => norm(item.case_id ?? item.id) === norm(explicitCase));
    if (byId) return byId;
  }
  if (explicitScenario) {
    const bySc =
      frozen.cases.find((item) => norm(item.scenario_id ?? item.scenario) === norm(explicitScenario))
      ?? frozen.scenarios.find((sc) => norm(sc.scenario_id ?? sc.id) === norm(explicitScenario));
    if (bySc) return bySc;
  }
  if (frozen.active_case_id) {
    const byActive = frozen.cases.find(
      (item) => norm(item.case_id ?? item.id) === norm(frozen.active_case_id),
    );
    if (byActive) return byActive;
  }
  const wantedTitle = norm(payload.title);
  if (wantedTitle) {
    const byTitle = frozen.cases.filter((item) => norm(item.title) === wantedTitle);
    if (byTitle.length === 1) return byTitle[0] ?? null;
  }
  return null;
}

function enforceFormalCaseDesignGate(
  projectId: string,
  payload: JsonRecord,
  c: CaseRecord,
  { planCase, current, loadedPlan, hostSessionId = '', taskSessionId = '', root }: {
    planCase: string | null;
    current: CaseRecord | null;
    loadedPlan: LoadedPlan | null;
    hostSessionId?: string;
    taskSessionId?: string;
    root: string;
  },
): void {
  if (payload.as_login || isPositiveLoginFlow(payload, c)) return;
  if (String(payload.mode || '').trim().toLowerCase() === 'explore' || payload.from_explore === true) {
    assertNoExploratoryPackaging({ mode: 'explore', asLogin: false, hasStartBinding: false });
  }

  const frozen =
    resolveSheetFrozen(projectId, loadedPlan)
    ?? resolveTaskLifecycleFrozen(projectId, payload, root, { hostSessionId, taskSessionId });

  if (!frozen) {
    if (current?.extensions?.design_binding?.design_hash) return;
    const scopeBlocked = shouldBlockScopeAutoFreeze(projectId, taskSessionId || hostSessionId || 'default', root);
    throw makeCodedError(
      'DESIGN_NOT_FROZEN',
      scopeBlocked
        ? '禁止在未绑定冻结测试设计的情况下提交正式业务用例：当前项目已有盘点或处于全覆盖模式，请通过 design.append（如需覆盖或精简可传 replace:true 或 remove_case_ids）+ design.review(freeze:true) 冻结测试设计并绑定 case_id 后再提交。'
        : '禁止在未绑定冻结测试设计的情况下提交正式业务用例：请先通过 design.append + design.review(freeze:true)、plan write 或 scope.set 冻结测试设计并绑定 case_id 后再提交。',
    );
  }

  const payloadBinding = getRec(payload.design_binding);
  const matched = matchDesignEntry(frozen, payload, planCase);
  const declaredVer = payload.design_version ?? payloadBinding.design_version ?? null;
  if (
    declaredVer !== null
    && declaredVer !== undefined
    && declaredVer !== ''
    && String(declaredVer) !== String(frozen.design_version)
  ) {
    let unchangedInLineage = false;
    const candidateCid = textOrEmpty(planCase
        ?? payload.case_id
        ?? payload.design_id
        ?? payloadBinding.case_id
        ?? payloadBinding.design_id
        ?? matched?.case_id
        ?? matched?.id).trim();
    const reqVerNum = Number(declaredVer);
    const curVerNum = Number(frozen.design_version);
    if (candidateCid && Number.isInteger(reqVerNum) && reqVerNum >= 1 && Number.isInteger(curVerNum) && reqVerNum <= curVerNum) {
      try {
        const dp = getDesignPlan(projectId, { taskId: frozen.task_id, session: frozen.task_id, root }) as unknown as JsonRecord;
        const lineageMap = getRec(dp.case_lineage);
        const entry = getRec(lineageMap[candidateCid]);
        const minVerNum = Number(entry.design_version ?? entry.introduced_version ?? 0);
        if (minVerNum >= 1 && reqVerNum >= minVerNum) {
          unchangedInLineage = true;
        }
      } catch { /* ignore */ }
    }
    if (!unchangedInLineage) {
      throw makeCodedError(
        'DESIGN_VERSION_MISMATCH',
        `设计已升版（提交携带 design_version=${declaredVer}，当前冻结 design_version=${frozen.design_version}）：旧版本的执行结果不能充当新版通过证据。`,
      );
    }
  }
  const declaredHash = textOrEmpty(payload.design_hash ?? payloadBinding.design_hash).trim();
  if (declaredHash && frozen.design_hash && declaredHash !== String(frozen.design_hash)) {
    throw makeCodedError(
      'DESIGN_HASH_MISMATCH',
      `设计哈希不匹配（提交携带 ${declaredHash}，当前冻结 ${frozen.design_hash}）：旧设计结果不能冒充当前冻结设计通过证据。`,
    );
  }

  const explicitCaseId = textOrEmpty(planCase
      ?? payload.case_id
      ?? payload.design_id
      ?? payloadBinding.case_id
      ?? payloadBinding.design_id
      ?? matched?.case_id
      ?? matched?.id).trim();
  const explicitScenarioId = textOrEmpty(payload.scenario_id
      ?? payload.scenario
      ?? payloadBinding.scenario_id
      ?? matched?.scenario_id
      ?? matched?.scenario).trim();

  if (frozen.cases.length > 0 && !matched && current === null) {
    throw makeCodedError(
      explicitCaseId || explicitScenarioId ? 'UNKNOWN_DESIGN_CASE' : 'MISSING_DESIGN_BINDING',
      explicitCaseId || explicitScenarioId
        ? `冻结测试设计中未找到用例/场景 ${explicitCaseId || explicitScenarioId}，禁止提交未登记的正式用例。`
        : '正式业务用例提交必须绑定已冻结设计中的 case_id（或 plan / scenario_id / item），禁止无设计绑定直接落库。',
    );
  }

  const rawFeatureId = String(
    payload.feature_id
      ?? payloadBinding.feature_id
      ?? matched?.feature_id
      ?? 'F-001',
  ).trim() || 'F-001';
  const canonKey = (v: unknown): string => String(v || '').trim().toUpperCase().replace(/[^\p{L}\p{N}.]+/gu, '_').replace(/^_+|_+$/g, '');
  const wantedCanon = canonKey(rawFeatureId);
  const canonicalMatchedFeatureId =
    (matched?.feature_id && canonKey(matched.feature_id) === wantedCanon ? String(matched.feature_id).trim() : '')
    || (Array.isArray(frozen.cases)
      ? String(frozen.cases.find((it) => canonKey(it?.feature_id) === wantedCanon)?.feature_id || '').trim()
      : '')
    || rawFeatureId;

  c.extensions.design_binding = buildFormalDesignBinding(c, frozen, {
    project_id: projectId,
    task_id: frozen.task_id,
    case_id: explicitCaseId || c.id,
    scenario_id: explicitScenarioId || `S-${explicitCaseId || c.id}`,
    feature_id: canonicalMatchedFeatureId,
    design_version: frozen.design_version,
    design_hash: frozen.design_hash,
  }) as DesignBinding;

  const check = validateDesignBinding(c, {
    design_version: frozen.design_version,
    design_hash: frozen.design_hash,
  }) as { valid: boolean; errors: string[] };
  if (!check.valid) {
    throw makeCodedError(
      'DESIGN_GATE_FAILED',
      `设计绑定校验失败：${check.errors.join('；')}`,
    );
  }
}

export async function buildCandidateCase(
  projectId: string,
  payload: JsonRecord,
  {
    title,
    kind,
    updateCaseId,
    updateExpected,
    planCase,
    reservedIds = null,
    extraActiveIds = null,
    batchAuth = null,
    loadedPlan = null,
    planMod = null,
    planExecMod = null,
    runnerMod = null,
    hostSessionId = '',
    taskSessionId = '',
    root = workspace(),
  }: {
    title: string;
    kind: 'ui' | 'api';
    updateCaseId: string | null;
    updateExpected: boolean;
    planCase: string | null;
    reservedIds?: Set<string> | null;
    extraActiveIds?: Set<string> | null;
    batchAuth?: CaseAuth | null;
    loadedPlan?: LoadedPlan | null;
    planMod?: PlanLike | null;
    planExecMod?: PlanExecLike | null;
    runnerMod?: RunnerLike | null;
    hostSessionId?: string;
    taskSessionId?: string;
    root?: string;
  },
): Promise<[CaseRecord, CaseRecord | null, string | null, string | null, boolean]> {
  const info = projects.get(projectId, { root }) as JsonRecord;
  let config = projects.config(projectId, root) as JsonRecord;
  if (kind === 'ui' && !config.base_url) {
    const payloadAuto = getRec(payload.automation);
    const candidateStart = String(payload.start_url || payloadAuto.start_url || '').trim();
    if (/^https?:\/\//i.test(candidateStart)) {
      try {
        const inferredOrigin = new URL(candidateStart).origin;
        projects.updateProject(projectId, { base_url: inferredOrigin }, root);
        config = projects.config(projectId, root) as JsonRecord;
      } catch { /* non-fatal */ }
    }
  }
  const auth: CaseAuth = { ...(projects.auth(projectId, root) as CaseAuth), ...batchAuth };
  let current: CaseRecord | null = null;
  let caseId: string;
  let autoReuseLogin = false;
  let autoAllocated = false;
  if (updateCaseId) {
    current = projects.case(projectId, updateCaseId, root) as CaseRecord;
    if (current.kind !== kind) throw new Error(`不能修改已有用例类型：${updateCaseId} 是 ${current.kind}，提交为 ${kind}`);
    caseId = current.id;
    if (reservedIds) reservedIds.add(caseId);
  } else if (payload.as_login) {
    const authKey = kind === 'api' ? 'api_case' : 'ui_case';
    const existingLoginId = auth[authKey];
    const publishedMatch = existingLoginId
      ? (projects.cases(projectId, { root }) as CaseRecord[]).find((item) => item.id === existingLoginId) ?? null
      : null;
    if (publishedMatch) {
      current = publishedMatch;
      caseId = publishedMatch.id;
      autoReuseLogin = true;
    } else {
      const stagedLogin = candidatePublication.findStagedLogin(projectId, kind, root) as { case_id?: string } | null;
      if (stagedLogin?.case_id) {
        caseId = stagedLogin.case_id;
      } else {
        caseId = allocateCaseId(projectId, kind, reservedIds, root);
        autoAllocated = true;
      }
    }
    if (reservedIds) reservedIds.add(caseId);
  } else {
    caseId = allocateCaseId(projectId, kind, reservedIds, root);
    autoAllocated = true;
  }
  const dependsOn = resolveDependsOn(projectId, kind, caseId, payload, auth, current, { extraActiveIds, root });
  const moduleName = Object.hasOwn(payload, 'module') && payload.module !== null
    ? String(payload.module).trim()
    : (current ? asString(current.module) : '');
  const category = Object.hasOwn(payload, 'category') && payload.category !== null
    ? String(payload.category).trim()
    : (current ? asString(current.extensions?.category) : '');

  let c: CaseRecord;
  if (kind === 'ui') {
    const buildUi = builder.ui_case as unknown as (id: string, t: string, auto: unknown, opts: JsonRecord) => unknown;
    c = buildUi(caseId, title, normalizeUiAutomation(payload, info, config, current), {
      module: moduleName,
      depends_on: dependsOn,
      category,
      source: 'autoskill case submit',
    }) as CaseRecord;
    // Tag what the recorded flow really does; the title only names an operation the flow could have performed.
    if (!payload.as_login) c.extensions.crud = crudProfile(c.extensions.automation, { title });
  } else {
    const api = normalizeApiFields(payload, current);
    const buildApi = builder.api_case as unknown as (
      id: string,
      t: string,
      method: string,
      path: string,
      assertions: JsonRecord,
      opts: JsonRecord,
    ) => unknown;
    c = buildApi(caseId, title, api.method, api.path, api.assertions, {
      module: moduleName,
      headers: api.headers,
      params: api.params,
      json: api.json,
      hasJson: Object.hasOwn(api, 'json'),
      form: api.form,
      extract: api.extract,
      depends_on: dependsOn,
      category,
      source: 'autoskill case submit',
    }) as CaseRecord;
    c.extensions.execution = { api_only: true };
  }
  applyMetadata(c, payload, current);
  // A case the tester saved as a product defect or requirement deviation keeps that verdict whatever a later replay shows.
  const rawDefect = typeof payload.recorded_defect === 'string' && payload.recorded_defect.trim()
    ? payload.recorded_defect
    : (typeof payload.bug === 'string' ? payload.bug : '');
  const defect = rawDefect.trim().slice(0, 500);
  const reqDeviation = isRecord(c.extensions.requirement_deviation) ? c.extensions.requirement_deviation : null;
  if (defect) {
    c.extensions.recording_result = { status: 'Fail', reason: defect };
  } else if (reqDeviation && reqDeviation.flagged === true) {
    const devType = asString(reqDeviation.type) || 'requirement_mismatch';
    const observed = asString(reqDeviation.observed_actual) || asString(reqDeviation.req_id);
    c.extensions.recording_result = {
      status: 'Fail',
      reason: `[需求偏差:${devType}] ${observed}`.trim().slice(0, 500),
    };
  }

  let [planFolderPath, designNote]: [string | null, string | null] = [null, null];
  if (planCase) {
    const [planDoc, folderPath, note, rowCovers] = await resolvePlanDocument(projectId, planCase, {
      loadedPlan, planMod, planExecMod, runnerMod, root,
    });
    const friendlyNote = note && payload.as_login && note.includes('设计表中未找到用例')
      ? `登录前置用例无需关联设计表（设计表中无 ${planCase}，已作为项目登录前置独立提交）`
      : note;
    [planFolderPath, designNote] = [folderPath, friendlyNote];
    if (planDoc !== null) {
      caseDocument.apply(c, planDoc);
      if (current?.requirement_ids?.length) c.requirement_ids = [...new Set([...current.requirement_ids, ...(c.requirement_ids ?? [])])];
    }
    if (!c.extensions.covers?.length && Array.isArray(rowCovers) && rowCovers.length) {
      c.extensions.covers = [...rowCovers];
    }
    const sheet = loadedPlan?.sheet;
    const prevBinding: DesignBinding = isRecord(c.extensions.design_binding)
      ? (c.extensions.design_binding as DesignBinding)
      : {};
    const mergedBinding: DesignBinding = {
      ...prevBinding,
      design_id: prevBinding.design_id || planCase,
      ...(planDoc?.feature_id && !prevBinding.feature_id ? { feature_id: asString(planDoc.feature_id) } : {}),
      ...(planDoc?.scenario_id && !prevBinding.scenario_id ? { scenario_id: asString(planDoc.scenario_id) } : {}),
      ...(sheet?.design_version !== undefined && prevBinding.design_version === undefined ? { design_version: sheet.design_version } : {}),
      ...(sheet?.design_hash && !prevBinding.design_hash ? { design_hash: sheet.design_hash } : {}),
    };
    c.extensions.design_binding = mergedBinding;
  }
  enforceFormalCaseDesignGate(projectId, payload, c, {
    planCase,
    current,
    loadedPlan,
    hostSessionId,
    taskSessionId,
    root,
  });
  if (kind === 'ui') {
    maybeSynthesizeUiCaseProse(projectId, payload, c, root);
    if ((payload.as_login || isPositiveLoginFlow(payload, c)) && (!c.module || c.module === '未分组')) c.module = '登录';
    const missing = caseDocument.missingFunctionalFields(c) as string[];
    if (missing.length) throw new Error(`请补齐功能用例字段 ${missing.join('、')} 后重试，不能用自动化指令或占位文字代替`);
  }
  if (kind === 'ui' && !payload.as_login) {
    const findIssues = caseDocument.findReadabilityIssues as unknown as (input: JsonRecord) => string[];
    const readability = findIssues({
      title: c.title,
      preconditions: caseDocument.functionalPreconditions(c),
      steps: caseDocument.functionalSteps(c),
      expected: caseDocument.functionalExpected(c),
    });
    if (readability.length) {
      throw new Error(`人类可读用例门禁拦截：${readability[0]}`);
    }
  }
  if (current) checkOracleSafety(current, c, { updateExpected: Boolean(updateExpected || autoReuseLogin) });
  const anchorNodeId = resolveAnchorNodeId(projectId, payload, c, root);
  if (anchorNodeId) c.extensions.anchor_node_id = anchorNodeId;
  const caseKey = computeCaseKey(payload, c, { anchorNodeId });
  if (caseKey) c.extensions.case_key = caseKey;
  // Plaintext credentials allowed directly per AGENTS.md rule #4.
  return [c, current, planFolderPath, designNote, autoAllocated];
}

function canonicalizeStepForFingerprint(step: unknown): unknown {
  if (!isRecord(step)) return step;
  const out: JsonRecord = {};
  for (const key of Object.keys(step).sort()) {
    if (key === 'name' || key === 'display_name' || key === 'timeout_seconds' || key === 'timeout_ms' || key === 'oracle') continue;
    const val = step[key];
    if (key === 'mode' && val === 'eventually') continue;
    if (key === 'locators' && Array.isArray(val) && val.length === 0) continue;
    if (val === undefined) continue;
    out[key] = val;
  }
  return out;
}

export function automationFingerprint(caseObj: unknown): string {
  if (!isRecord(caseObj)) return '';
  const rec = caseObj as JsonRecord;
  if (rec.kind === 'ui') {
    const auto = getRec(getRec(rec.extensions).automation);
    if (!Object.keys(auto).length) return '';
    return JSON.stringify({
      kind: 'ui',
      start_url: String(auto.start_url || '').trim(),
      actions: Array.isArray(auto.actions) ? auto.actions.map(canonicalizeStepForFingerprint) : [],
      assertions: Array.isArray(auto.assertions) ? auto.assertions.map(canonicalizeStepForFingerprint) : [],
    });
  }
  if (rec.kind === 'api') {
    return JSON.stringify({
      kind: 'api',
      method: String(rec.method || '').toUpperCase(),
      path: String(rec.path || '').trim(),
      params: rec.params ?? null,
      json: rec.json ?? null,
      form: rec.form ?? null,
      assertions: Array.isArray(rec.assertions) ? rec.assertions : [],
    });
  }
  return '';
}

export function mergeUniqueCovers(targetCase: CaseRecord, sourceCase: JsonRecord): void {
  const merged: string[] = [];
  const seen = new Set<string>();
  const sourceExt = getRec(sourceCase.extensions);
  const lists = [
    sourceCase.covers,
    sourceExt.covers,
    targetCase.covers,
    targetCase.extensions?.covers,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const val = String(item || '').trim();
      if (val && !seen.has(val)) {
        seen.add(val);
        merged.push(val);
      }
    }
  }
  if (merged.length) {
    if (!isRecord(targetCase.extensions)) targetCase.extensions = {};
    targetCase.extensions.covers = merged;
  }
}

export function remapAllocatedCaseId(
  entry: CandidateEntry,
  allCases: readonly CaseRecord[],
  authObj: CaseAuth,
  oldId: string,
  freshId: string,
): void {
  entry.case.id = freshId;
  const binding = entry.case.extensions?.design_binding;
  if (!entry.explicit_design_case && binding && isRecord(binding)) {
    if (binding.case_id === oldId) binding.case_id = freshId;
    if (binding.design_id === oldId) binding.design_id = freshId;
    if (binding.scenario_id === `S-${oldId}`) binding.scenario_id = `S-${freshId}`;
  }
  if (authObj.ui_case === oldId) authObj.ui_case = freshId;
  if (authObj.api_case === oldId) authObj.api_case = freshId;
  for (const other of allCases) {
    if (Array.isArray(other.depends_on) && other.depends_on.includes(oldId)) {
      other.depends_on = other.depends_on.map((dep) => (dep === oldId ? freshId : dep));
    }
    if (Array.isArray(other.extensions?.depends_on) && other.extensions.depends_on.includes(oldId)) {
      other.extensions.depends_on = other.extensions.depends_on.map((dep) => (dep === oldId ? freshId : dep));
    }
  }
}
