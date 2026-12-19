// Inventory scan orchestration, agent claim leasing, deterministic design generation,
// multi-step prose synthesis, design review/freeze, and idempotent design.append handlers.
import * as browserDraft from '../browser-draft.mts';
import * as coverageEngine from '../coverage/index.mts';
import * as database from '../database.mts';
import * as designEngine from '../design/index.mts';
import { environmentOf, withEnvironment } from '../environments.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as knowledgeSync from '../knowledge-sync.mts';
import * as planMod from '../plan.mts';
import * as projects from '../projects.mts';
import * as ir from '../replay/ir.mts';
import * as sessions from '../sessions.mts';
import * as testScope from '../test-scope.mts';
import * as testingMod from '../testing/index.mts';
import {
  buildProjectCoverage,
  compactMatrixGaps,
  supplementMissingObligationScenarios,
} from './coverage-routes-matrix.mts';
import {
  asRecord,
  asRecordArray,
  buildKnowledgeEnvelope,
  isJsonRecord,
  latestExecutionsForProject,
  type JsonRecord,
  type RuntimeRules,
} from './coverage-routes-shared.mts';

const INVENTORY_CLAIM_TTL_MS = 10 * 60 * 1000;

interface InventoryClaimLease {
  agentKey: string;
  expiresAt: number;
}

export interface AgentClaimMeta {
  agent_key: string;
  claimed_feature_ids: string[];
  claimed_count: number;
  peer_claimed_count: number;
  unclaimed_remaining: number;
  lease_ttl_seconds: number;
  all_claimed_by_peers: boolean;
}

interface InventoryLike extends JsonRecord {
  pages: JsonRecord[];
  features: JsonRecord[];
  controls: JsonRecord[];
  transitions?: unknown[];
}

interface ScenarioContextEntry {
  ctrl: JsonRecord | null;
  feat?: JsonRecord;
  page: JsonRecord | null;
}

interface DesignPlanRecord {
  task_id?: string;
  features: JsonRecord[];
  scenarios: JsonRecord[];
  cases: JsonRecord[];
  out_of_scope: unknown[];
}

interface FreezeResult {
  phase: unknown;
  design_version: unknown;
  design_hash: unknown;
  frozen_at: unknown;
  design: unknown;
}

interface AppendResult extends JsonRecord {
  appended: number;
  updated: number;
  idempotent_replay?: boolean;
  frozen_at?: unknown;
  design_version?: unknown;
  design_hash?: unknown;
}

const inventoryClaimPool = new Map<string, Map<string, InventoryClaimLease>>();

export function allocateAgentInventoryBatch(
  projectId: string,
  openFeatures: JsonRecord[],
  batchLimit: number,
  agentKey: string,
  { claimMore = false }: { claimMore?: boolean } = {},
): { next_feature: JsonRecord | null; next_batch: JsonRecord[]; claimMeta: AgentClaimMeta | null } {
  const scopeKey = `${database.databasePath()}::${projectId}`;
  const nowMs = Date.now();
  let table = inventoryClaimPool.get(scopeKey);
  if (!table) {
    table = new Map<string, InventoryClaimLease>();
    inventoryClaimPool.set(scopeKey, table);
  }
  const openIds = new Set(openFeatures.map((f) => String(f.feature_id ?? '')));
  for (const [fid, lease] of table.entries()) {
    if (!openIds.has(fid) || lease.expiresAt <= nowMs) table.delete(fid);
  }
  if (!agentKey) {
    if (table.size === 0) inventoryClaimPool.delete(scopeKey);
    const batch = openFeatures.slice(0, batchLimit);
    return {
      next_feature: batch[0] ?? null,
      next_batch: batch,
      claimMeta: null,
    };
  }
  const myActive = openFeatures.filter(
    (f) => table.get(String(f.feature_id ?? ''))?.agentKey === agentKey,
  );
  const unclaimed = openFeatures.filter((f) => !table.has(String(f.feature_id ?? '')));
  let chosen: JsonRecord[];
  if (myActive.length > 0 && !claimMore) {
    chosen = myActive.slice(0, batchLimit);
    for (const f of chosen) {
      table.set(String(f.feature_id ?? ''), { agentKey, expiresAt: nowMs + INVENTORY_CLAIM_TTL_MS });
    }
  } else {
    const needed = Math.max(0, batchLimit - (claimMore ? 0 : myActive.length));
    const newlyClaimed = unclaimed.slice(0, needed || batchLimit);
    for (const f of newlyClaimed) {
      table.set(String(f.feature_id ?? ''), { agentKey, expiresAt: nowMs + INVENTORY_CLAIM_TTL_MS });
    }
    chosen = claimMore ? newlyClaimed : [...myActive, ...newlyClaimed].slice(0, batchLimit);
  }
  let peerClaimedCount = 0;
  for (const f of openFeatures) {
    const lease = table.get(String(f.feature_id ?? ''));
    if (lease && lease.agentKey !== agentKey) peerClaimedCount += 1;
  }
  const stillUnclaimed = openFeatures.filter((f) => !table.has(String(f.feature_id ?? ''))).length;
  if (table.size === 0) inventoryClaimPool.delete(scopeKey);
  return {
    next_feature: chosen[0] ?? null,
    next_batch: chosen,
    claimMeta: {
      agent_key: agentKey,
      claimed_feature_ids: chosen.map((f) => String(f.feature_id ?? '')),
      claimed_count: chosen.length,
      peer_claimed_count: peerClaimedCount,
      unclaimed_remaining: stillUnclaimed,
      lease_ttl_seconds: Math.round(INVENTORY_CLAIM_TTL_MS / 1000),
      all_claimed_by_peers: openFeatures.length > 0 && chosen.length === 0 && peerClaimedCount > 0,
    },
  };
}

function resolveScanBrowserOptions(projectId: string, body: JsonRecord): JsonRecord {
  let effectiveConfig: JsonRecord = {};
  try {
    const cfg = projects.config(projectId);
    effectiveConfig = asRecord(withEnvironment(cfg, environmentOf(cfg)));
  } catch {
    effectiveConfig = {};
  }
  const explicitTls = typeof body.ignore_https_errors === 'boolean'
    ? body.ignore_https_errors
    : (typeof body.insecure_tls === 'boolean' ? body.insecure_tls : null);
  const firstUrl = Array.isArray(body.urls) ? (body.urls[0] || null) : null;
  const ignoreHttpsErrors = explicitTls !== null
    ? explicitTls
    : Boolean(ir.ignore_https_errors(effectiveConfig, firstUrl));

  let storageState: unknown = body.storage_state ?? body.storageState ?? null;
  if (!storageState) {
    try {
      const saved = asRecord(sessions.load(projectId));
      if (isJsonRecord(saved.ui)) storageState = saved.ui;
    } catch {
      storageState = null;
    }
  }
  return {
    concurrency: body.concurrency,
    module: body.module ?? '',
    source: body.source ?? 'dom',
    insecureTls: ignoreHttpsErrors,
    ignore_https_errors: ignoreHttpsErrors,
    ...(storageState ? { storageState } : {}),
  };
}

const scanUrlsInBrowserStrict = inventoryMod.scanUrlsInBrowser as unknown as (
  projectId: string,
  urls: unknown[],
  opts: JsonRecord,
) => Promise<unknown>;
const recordDiscoveredEntriesStrict = inventoryMod.recordDiscoveredEntries as unknown as (
  projectId: string,
  entries: unknown[],
  opts: JsonRecord,
) => unknown;
const syncInventoryKnowledgeStrict = knowledgeSync.syncInventoryKnowledge as unknown as (
  projectId: string,
  body: JsonRecord,
  inventory: InventoryLike,
) => unknown;
const syncOutOfScopeKnowledgeStrict = knowledgeSync.syncOutOfScopeKnowledge as unknown as (
  projectId: string,
  outOfScope: unknown[],
) => unknown;
const generateDeterministicScenariosStrict =
  designEngine.generateDeterministicScenarios as unknown as (
    sourceInput: unknown,
    opts: JsonRecord,
  ) => unknown;

export async function handleInventoryScan(
  projectId: string,
  body: unknown,
): Promise<JsonRecord> {
  const reqBody = asRecord(body);
  projects.get(projectId);
  if (Array.isArray(reqBody.urls) && reqBody.urls.length > 0) {
    const scanOpts = resolveScanBrowserOptions(projectId, reqBody);
    const batchOut = asRecord(await scanUrlsInBrowserStrict(projectId, reqBody.urls, scanOpts));
    const inventory = inventoryMod.getInventory(projectId, { includeTransitions: true }) as InventoryLike;
    syncInventoryKnowledgeStrict(projectId, reqBody, inventory);
    const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, {
      url: String(reqBody.urls[0] || ''),
    });
    const errors = Array.isArray(batchOut.errors) ? batchOut.errors : [];
    return {
      project_id: projectId,
      scanned_count: batchOut.scanned_count,
      scanned: batchOut.scanned,
      ...(batchOut.risk_summary ? { risk_summary: batchOut.risk_summary } : {}),
      ...(errors.length ? { errors } : {}),
      entry_ledger: batchOut.entry_ledger,
      summary: {
        pages: inventory.pages.length,
        features: inventory.features.length,
        controls: inventory.controls.length,
        transitions: (inventory.transitions ?? []).length,
      },
      ...knowledgeEnvelope,
    };
  }
  const payload = isJsonRecord(reqBody.discovery) ? reqBody.discovery : reqBody;
  const targetUrl = String(reqBody.url ?? payload.url ?? '');
  const ingested = asRecord(
    inventoryMod.ingestDiscovery(projectId, payload, {
      url: targetUrl,
      title: String(reqBody.title ?? payload.title ?? ''),
      module: String(reqBody.module ?? payload.module ?? ''),
      source: String(reqBody.source ?? 'dom'),
    }),
  );
  if (targetUrl) {
    recordDiscoveredEntriesStrict(projectId, [], { scannedUrls: [targetUrl] });
  }
  const inventory = inventoryMod.getInventory(projectId, { includeTransitions: true }) as InventoryLike;
  syncInventoryKnowledgeStrict(projectId, reqBody, inventory);
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, { url: targetUrl });
  return {
    project_id: projectId,
    revision_id: ingested.revision_id ?? null,
    ingested,
    summary: {
      pages: inventory.pages.length,
      features: inventory.features.length,
      controls: inventory.controls.length,
      transitions: (inventory.transitions ?? []).length,
    },
    ...knowledgeEnvelope,
  };
}

function buildScenarioContextLookup(targetInv: unknown): {
  byFeature: Map<string, ScenarioContextEntry>;
  pageById: Map<unknown, JsonRecord>;
} {
  const byFeature = new Map<string, ScenarioContextEntry>();
  const pageById = new Map<unknown, JsonRecord>();
  if (!isJsonRecord(targetInv)) return { byFeature, pageById };
  for (const page of asRecordArray(targetInv.pages)) {
    if (page.page_id) pageById.set(page.page_id, page);
  }
  for (const ctrl of asRecordArray(targetInv.controls)) {
    if (!ctrl.feature_id) continue;
    const normFid = String(designEngine.normalizeFeatureId(ctrl.feature_id));
    const page = pageById.get(ctrl.page_id) ?? null;
    if (!byFeature.has(normFid)) byFeature.set(normFid, { ctrl, page });
  }
  for (const feat of asRecordArray(targetInv.features)) {
    if (!feat.feature_id) continue;
    const normFid = String(designEngine.normalizeFeatureId(feat.feature_id));
    if (!byFeature.has(normFid)) {
      byFeature.set(normFid, { ctrl: null, feat, page: pageById.get(feat.page_id) ?? null });
    }
  }
  return { byFeature, pageById };
}

export function formatScenarioOptionValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
    return String(raw).trim();
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => formatScenarioOptionValue(item)).filter(Boolean).join('、');
  }
  if (isJsonRecord(raw)) {
    for (const key of ['label', 'text', 'name', 'value', 'title', 'id']) {
      const candidate = formatScenarioOptionValue(raw[key]);
      if (candidate) return candidate;
    }
    return Object.values(raw).map((item) => formatScenarioOptionValue(item)).filter(Boolean).join(' / ');
  }
  return '';
}

function synthesizeMultiStepProse(
  sc: JsonRecord,
  ctxEntry: ScenarioContextEntry | null,
): { steps: string[]; expected: string[] } {
  const fid = String(sc.feature_id || '目标功能').trim();
  const title = String(sc.title || sc.name || fid).trim();
  const ctrl = ctxEntry?.ctrl ?? null;
  const page = ctxEntry?.page ?? null;
  const pageName = String(page?.title || page?.route_pattern || '目标页面').trim();
  const ctrlLabel = String(ctrl?.label || ctrl?.name || sc.feature_name || fid).trim();
  const pageMeta = asRecord(page?.metadata);
  const profile = String(pageMeta.interaction_profile || '');
  const pKey = String(sc.partition_key || '').toLowerCase();
  const isReject = sc.expect_outcome === 'reject';

  if (profile === 'static_or_blank' || ctrl?.control_kind === 'display') {
    const anchors = asRecord(pageMeta.display_anchors);
    if (anchors.empty_document) {
      return {
        steps: [
          `1. 打开 ${pageName} 并等待主文档加载完成`,
          '2. 检查页面根节点与正文容器的渲染状态',
        ],
        expected: [
          '1. 主文档返回正常响应且无异常报错弹窗',
          '2. 页面符合预期空文档结构，未出现错误占位或崩溃文本',
        ],
      };
    }
    const tableCells = asRecordArray(anchors.table_cells);
    const imagesWithAlt = asRecordArray(anchors.images_with_alt);
    const headings = asRecordArray(anchors.headings);
    const firstCellText = tableCells[0]?.text;
    const firstImgAlt = imagesWithAlt[0]?.alt;
    const firstHeadingText = headings[0]?.text;
    const anchorDesc = firstCellText
      ? `表格数据单元格「${String(firstCellText)}」`
      : firstImgAlt
        ? `图片替代文本「${String(firstImgAlt)}」`
        : firstHeadingText
          ? `标题「${String(firstHeadingText)}」`
          : ctrlLabel;
    return {
      steps: [
        `1. 打开 ${pageName} 并等待静态文档与子资源渲染稳态`,
        `2. 核对页面核心展示区与 ${anchorDesc}`,
      ],
      expected: [
        `1. 页面成功加载并渲染 ${pageName} 主体结构`,
        `2. 页面准确呈现 ${anchorDesc} 且内容完整可见`,
      ],
    };
  }

  if (
    pKey.startsWith('toggle_')
    || ctrl?.control_kind === 'switch'
    || ['checkbox', 'radio', 'switch'].includes(String(ctrl?.role || '').toLowerCase())
  ) {
    const turnOn = !pKey.includes('off');
    return {
      steps: [
        `1. 打开 ${pageName} 并检查「${ctrlLabel}」的初始选中状态`,
        `2. 操作「${ctrlLabel}」切换至${turnOn ? '开启/勾选' : '关闭/取消勾选'}状态并核验即时变化`,
        `3. 再次验证「${ctrlLabel}」状态保持或关联界面联动反馈`,
      ],
      expected: [
        `1. 「${ctrlLabel}」在页面中可见且可正常交互`,
        `2. 「${ctrlLabel}」状态准确更新为${turnOn ? '已选中(checked=true)' : '未选中(checked=false)'}`,
        '3. 关联属性或页面反馈与最新开关状态保持一致',
      ],
    };
  }

  if (
    pKey.startsWith('valid_option')
    || ctrl?.control_kind === 'enum'
    || ['combobox', 'listbox', 'select'].includes(String(ctrl?.role || '').toLowerCase())
  ) {
    const optVal =
      formatScenarioOptionValue(sc.option)
      || formatScenarioOptionValue(isJsonRecord(sc.input) ? Object.values(sc.input)[0] : '')
      || '目标选项';
    return {
      steps: [
        `1. 打开 ${pageName} 并核对下拉/枚举控件「${ctrlLabel}」的默认选中项`,
        `2. 在「${ctrlLabel}」中选择枚举项「${optVal}」`,
        `3. 触发确认/提交或核对「${ctrlLabel}」当前选中值及页面联动状态`,
      ],
      expected: [
        `1. 「${ctrlLabel}」展开正常且包含选项「${optVal}」`,
        `2. 「${ctrlLabel}」当前值准确变更为「${optVal}」`,
        '3. 选项切换后关联表单值或联动显示区域同步生效',
      ],
    };
  }

  const inputSummary = isJsonRecord(sc.input)
    ? Object.entries(sc.input).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('，')
    : title;
  const forms = asRecordArray(pageMeta.forms);
  const submitForm = forms.find((f) => Boolean(f.submit_selector));
  if (submitForm) {
    const submitLabel = String(submitForm.submit_label || '提交按钮');
    return {
      steps: [
        `1. 打开 ${pageName} 并核对「${ctrlLabel}」及关联表单控件的初始默认值与可编辑状态`,
        `2. 在「${ctrlLabel}」输入/设置测试数据（${inputSummary}），并补齐必要的关联前置字段`,
        `3. 点击「${submitLabel}」触发表单提交或前端校验，核验后态结果`,
      ],
      expected: [
        `1. 表单初始加载正常，「${ctrlLabel}」处于可输入状态`,
        `2. 「${ctrlLabel}」准确接收输入数据或触发约束校验`,
        isReject
          ? '3. 系统拦截无效/越界提交，显示校验提示或保持在原表单未发生错误入库'
          : '3. 表单成功提交并跳转/更新结果区域，回显参数与提交值一致',
      ],
    };
  }

  return {
    steps: [
      `1. 打开 ${pageName} 并确认控件「${ctrlLabel}」初始状态`,
      `2. 对「${ctrlLabel}」执行目标操作（${inputSummary}）`,
      `3. 核验操作后「${ctrlLabel}」取值、DOM 状态变化或结果区回显`,
    ],
    expected: [
      `1. 页面加载完成且「${ctrlLabel}」可交互`,
      '2. 交互动作正常响应且无未捕获脚本异常',
      isReject
        ? `3. 系统按约束拦截异常输入（${title}）并给出对应状态反馈`
        : `3. 页面产生明确的后态变化，结果满足「${String(sc.expected || title)}」`,
    ],
  };
}

function routeMatchesRule(pageRoute: string, ruleRoute: string | undefined): boolean {
  if (!ruleRoute) return true;
  if (!pageRoute) return false;
  const cleanPage = String(pageRoute).toLowerCase();
  const cleanRule = String(ruleRoute).toLowerCase();
  return cleanPage === cleanRule || cleanPage.includes(cleanRule) || cleanRule.includes(cleanPage);
}

function appendKnowledgePreconditions(
  baseText: string,
  pageRoute: string,
  projectRules: RuntimeRules | null,
): string {
  if (!projectRules) return baseText;
  const hints: string[] = [];
  const modal = (projectRules.modal_dismissals || []).find((m) => routeMatchesRule(pageRoute, m.route));
  if (modal) {
    const act = modal.dismiss_text
      ? `点击「${modal.dismiss_text}」`
      : (modal.dismiss_selector || '关闭弹窗');
    hints.push(`弹窗处理：${act}`);
  }
  const frame = (projectRules.frame_maps || []).find((f) => routeMatchesRule(pageRoute, f.route));
  if (frame) {
    hints.push(`目标子帧：${frame.frame_selector || frame.frame_url_pattern}`);
  }
  const prefix = (projectRules.nav_prefixes || []).find((p) => routeMatchesRule(pageRoute, p.route));
  if (prefix && Array.isArray(prefix.prefix_actions) && prefix.prefix_actions.length > 0) {
    hints.push(`可复用导航前缀：${prefix.prefix_actions.length} 步`);
  }
  if (!hints.length) return baseText;
  return `${baseText}；${hints.join('；')}`;
}

function synthesizeCasesFromScenarios(
  scenarios: unknown,
  targetInventory: unknown = null,
  projectRules: RuntimeRules | null = null,
): JsonRecord[] {
  const { byFeature } = buildScenarioContextLookup(targetInventory);
  return asRecordArray(scenarios).map((sc, idx): JsonRecord => {
    const num = String(idx + 1).padStart(3, '0');
    const sid = String(sc.scenario_id ?? sc.id ?? `S-${num}`).trim();
    const fid = String(sc.feature_id ?? `F-${num}`).trim();
    const title = String(sc.title ?? sc.name ?? sid).trim();
    const normFid = String(designEngine.normalizeFeatureId(fid));
    const ctxEntry = byFeature.get(normFid) ?? null;
    const pageModule = String(sc.module || ctxEntry?.page?.module || '默认模块').trim();
    const pageRoute = String(ctxEntry?.page?.sample_url || ctxEntry?.page?.route_pattern || '');
    const rich = synthesizeMultiStepProse(sc, ctxEntry);
    const hasCustomSteps = Array.isArray(sc.steps) && sc.steps.length >= 2;
    const hasCustomExpected = Array.isArray(sc.expected) && sc.expected.length >= 1;
    const basePreconditions = String(
      sc.preconditions
      || (pageRoute ? `目标服务可访问，已打开 ${pageRoute}` : '已进入目标测试模块'),
    ).trim();
    return {
      case_id: `TC-${num}`,
      feature_id: fid,
      scenario_id: sid,
      module: pageModule,
      title,
      ...(pageRoute ? { page: pageRoute } : {}),
      preconditions: appendKnowledgePreconditions(basePreconditions, pageRoute, projectRules),
      steps: hasCustomSteps ? sc.steps : rich.steps,
      expected: hasCustomExpected ? sc.expected : rich.expected,
    };
  });
}

function syncPersistedDesignArtifacts(
  projectId: string,
  session: string,
  hostSessionId = '',
): DesignPlanRecord {
  const persisted = testingMod.getDesignPlan(projectId, {
    taskId: session,
    session,
  }) as DesignPlanRecord;
  if (typeof planMod.persistTaskDesignSnapshot === 'function') {
    planMod.persistTaskDesignSnapshot(projectId, persisted, { session, taskId: session });
  }
  if (persisted.cases.length > 0 && (hostSessionId || (session && session !== 'default'))) {
    const key = testScope.taskKey(
      projectId,
      hostSessionId,
      session === 'default' ? '' : session,
    );
    testScope.setScope(key, persisted.cases, {
      source: 'design',
      append: false,
      syncLifecycle: false,
    });
  }
  return persisted;
}

export function handleDesignGenerate(
  projectId: string,
  body: unknown,
  session: string,
  hostSessionId = '',
): JsonRecord {
  const reqBody = asRecord(body);
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true }) as JsonRecord[];
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, {
    url: String(reqBody.url || ''),
    route: String(reqBody.route || ''),
  });
  const hasExplicitDesign =
    (Array.isArray(reqBody.features) && reqBody.features.length > 0)
    || (Array.isArray(reqBody.scenarios) && reqBody.scenarios.length > 0)
    || (Array.isArray(reqBody.cases) && reqBody.cases.length > 0)
    || (Array.isArray(reqBody.out_of_scope) && reqBody.out_of_scope.length > 0);
  if (hasExplicitDesign) {
    handleDesignAppend(projectId, reqBody, session, hostSessionId);
    const persisted = testingMod.getDesignPlan(projectId, {
      taskId: session,
      session,
    }) as DesignPlanRecord;
    const validation = designEngine.validateDesign(persisted.scenarios, {
      inventory,
      cases: [...existingCases, ...persisted.cases],
    });
    const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session }) as unknown as JsonRecord;
    return {
      project_id: projectId,
      task_id: lifecycle.task_id,
      lifecycle_phase: lifecycle.phase,
      scenarios: persisted.scenarios,
      cases: persisted.cases,
      summary: {
        total: persisted.scenarios.length,
        synthesized_cases: persisted.cases.length,
      },
      validation,
      ...knowledgeEnvelope,
    };
  }
  const sourceInput = reqBody.inventory ?? reqBody.controls ?? inventory;
  const generated = asRecord(
    generateDeterministicScenariosStrict(sourceInput, {
      existingCases,
      rules: Array.isArray(reqBody.rules) ? reqBody.rules : [],
      states: Array.isArray(reqBody.states) ? reqBody.states : [],
      parameters: Array.isArray(reqBody.parameters) ? reqBody.parameters : [],
    }),
  );
  const targetInv = isJsonRecord(reqBody.inventory)
    ? reqBody.inventory
    : (Array.isArray(reqBody.controls) ? null : inventory);
  const outOfScope = Array.isArray(reqBody.out_of_scope) ? reqBody.out_of_scope : [];
  const scenarios = targetInv
    ? supplementMissingObligationScenarios(generated.scenarios ?? [], targetInv, outOfScope)
    : asRecordArray(generated.scenarios);
  const projectRules =
    knowledgeEnvelope.runtime_rules
    ?? (knowledgeSync.lookupRuntimeRules(projectId) as RuntimeRules);
  const synthesizedCases = synthesizeCasesFromScenarios(
    scenarios,
    targetInv ?? inventory,
    projectRules,
  );
  const validation = designEngine.validateDesign(scenarios, {
    inventory: targetInv ?? inventory,
    cases: [...existingCases, ...synthesizedCases],
  });
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session }) as unknown as JsonRecord;
  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    scenarios,
    cases: synthesizedCases,
    summary: {
      ...asRecord(generated.summary),
      total: scenarios.length,
      synthesized_cases: synthesizedCases.length,
    },
    validation,
    ...knowledgeEnvelope,
  };
}

function resolveDesignGateReady(
  validationPassed: boolean,
  coverage: JsonRecord,
  inventory: InventoryLike,
  body: JsonRecord,
  hasDesignContent: boolean,
): boolean {
  if (!validationPassed) return false;
  if (body.require_inventory === false) return true;
  const emptyInventory = inventory.features.length === 0 && inventory.controls.length === 0;
  if (emptyInventory && hasDesignContent) return true;
  const designGate = isJsonRecord(coverage.design_gate) ? coverage.design_gate : null;
  return designGate?.passed !== false;
}

export function handleDesignReview(
  projectId: string,
  body: unknown,
  session: string,
  hostSessionId = '',
  { dshHost = false }: { dshHost?: boolean } = {},
): JsonRecord {
  const reqBody = asRecord(body);
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId) as InventoryLike;
  const existingCases = projects.cases(projectId, { activeOnly: true }) as JsonRecord[];
  const persisted = testingMod.getDesignPlan(projectId, {
    taskId: session,
    session,
  }) as DesignPlanRecord;
  const hasExplicitScenarios = Array.isArray(reqBody.scenarios) && reqBody.scenarios.length > 0;
  const hasExplicitCases = Array.isArray(reqBody.cases) && reqBody.cases.length > 0;
  const autoGenerated = !Array.isArray(reqBody.scenarios) && persisted.scenarios.length === 0;
  const rawScenarios = Array.isArray(reqBody.scenarios)
    ? asRecordArray(reqBody.scenarios)
    : persisted.scenarios.length > 0
      ? persisted.scenarios
      : asRecordArray(
          asRecord(generateDeterministicScenariosStrict(inventory, { existingCases })).scenarios,
        );
  const outOfScopeForSup = Array.isArray(reqBody.out_of_scope)
    ? reqBody.out_of_scope
    : (persisted.out_of_scope ?? []);
  const scenarios = autoGenerated
    ? supplementMissingObligationScenarios(rawScenarios, inventory, outOfScopeForSup)
    : rawScenarios;
  const needsSynthesizedCases =
    !hasExplicitCases && persisted.cases.length === 0 && scenarios.length > 0;
  const synthesizedCases = needsSynthesizedCases
    ? synthesizeCasesFromScenarios(scenarios, inventory)
    : [];
  const casesForValidation = hasExplicitCases
    ? asRecordArray(reqBody.cases)
    : persisted.cases.length > 0
      ? persisted.cases
      : [...existingCases, ...synthesizedCases];

  const normFid = (v: unknown): string => String(designEngine.normalizeFeatureId(String(v ?? '').trim()));
  const designedFeatureIds = new Set(
    [
      ...asRecordArray(reqBody.features),
      ...asRecordArray(persisted.features),
      ...scenarios,
      ...casesForValidation,
    ]
      .map((item) => {
        const ext = asRecord(item.extensions);
        const binding = asRecord(ext.design_binding);
        return normFid(item.feature_id ?? item.id ?? binding.feature_id);
      })
      .filter(Boolean),
  );
  const functionalInvFeatures = inventory.features.filter(
    (f) => String(f.category || f.kind || '').toLowerCase() !== 'link',
  );
  const isRollingMicroBatch =
    !autoGenerated
    && designedFeatureIds.size > 0
    && reqBody.full_site_gate !== true
    && functionalInvFeatures.some((f) => !designedFeatureIds.has(normFid(f.feature_id)));
  const scopedControls = isRollingMicroBatch
    ? inventory.controls.filter((c) => designedFeatureIds.has(normFid(c.feature_id)))
    : inventory.controls;
  const scopedInventory: InventoryLike = isRollingMicroBatch
    ? {
        ...inventory,
        features: inventory.features.filter((f) => designedFeatureIds.has(normFid(f.feature_id))),
        controls: scopedControls,
      }
    : inventory;
  const customDesignFeatures = [
    ...asRecordArray(persisted.features),
    ...asRecordArray(reqBody.features),
  ];
  const validationInventory: InventoryLike = {
    ...scopedInventory,
    features: [...scopedInventory.features, ...customDesignFeatures],
  };

  const branchQuotaStrict =
    reqBody.strict_branch_quota === true
    || reqBody.branch_quota_gate === true
    || reqBody.quota_mode === 'strict';
  const branchQuotaEnforce =
    typeof reqBody.branch_quota_gate === 'boolean'
      ? reqBody.branch_quota_gate
      : (branchQuotaStrict ? true : (isRollingMicroBatch ? false : undefined));
  const validation = asRecord(
    designEngine.validateDesign(scenarios, {
      inventory: validationInventory,
      controls: scopedControls,
      cases: casesForValidation,
      strictBranchQuota: branchQuotaStrict,
      branchQuotaEnforce,
      autoGenerated,
      ...(typeof reqBody.min_negative_ratio === 'number'
        ? { minNegativeRatio: reqBody.min_negative_ratio }
        : {}),
    }),
  );
  let coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  const needsCandidateGateEval =
    isRollingMicroBatch
    || Array.isArray(reqBody.scenarios)
    || hasExplicitCases
    || Array.isArray(reqBody.features)
    || Array.isArray(reqBody.out_of_scope)
    || needsSynthesizedCases;
  const candidateOutOfScope = Array.isArray(reqBody.out_of_scope)
    ? reqBody.out_of_scope
    : persisted.out_of_scope;
  const gateCoverage = needsCandidateGateEval
    ? asRecord(
        coverageEngine.evaluateCoverageEngine({
          inventory: scopedInventory,
          design: {
            features: Array.isArray(reqBody.features) && reqBody.features.length
              ? reqBody.features
              : persisted.features,
            scenarios,
            cases: casesForValidation,
            out_of_scope: candidateOutOfScope,
          },
          cases: casesForValidation,
          executions: latestExecutionsForProject(projectId),
        }),
      )
    : coverage;
  const gateCoverageGates = asRecord(gateCoverage.gates);
  const effectiveGateView: JsonRecord = needsCandidateGateEval
    ? { ...coverage, design_gate: gateCoverageGates.design ?? coverage.design_gate }
    : coverage;
  const validationPassed = (validation.ok ?? validation.valid) === true;
  const hasDesignContent = scenarios.length > 0 || casesForValidation.length > 0;
  const batchReady = resolveDesignGateReady(
    validationPassed,
    effectiveGateView,
    scopedInventory,
    reqBody,
    hasDesignContent,
  );

  let freeze: FreezeResult | null = null;
  if ((reqBody.freeze === true || reqBody.approved === true) && batchReady) {
    freeze = testingMod.freezeDesignPlan(
      projectId,
      {
        ...(Array.isArray(reqBody.features) && reqBody.features.length > 0
          ? { features: reqBody.features }
          : {}),
        ...(Array.isArray(reqBody.out_of_scope) && reqBody.out_of_scope.length > 0
          ? { out_of_scope: reqBody.out_of_scope }
          : {}),
        ...(hasExplicitScenarios || (persisted.scenarios.length === 0 && needsSynthesizedCases)
          ? { scenarios }
          : {}),
        ...(hasExplicitCases
          ? { cases: reqBody.cases }
          : needsSynthesizedCases
            ? { cases: synthesizedCases }
            : {}),
        designVersion: reqBody.design_version ?? null,
      },
      { taskId: session, session },
    ) as FreezeResult;
    if (hostSessionId && hostSessionId !== session) {
      testingMod.bindDesignFreeze(projectId, {
        taskId: hostSessionId,
        session: hostSessionId,
        designVersion: freeze.design_version,
        designHash: freeze.design_hash,
        design: freeze.design,
      });
    }
    syncPersistedDesignArtifacts(projectId, session, hostSessionId);
    browserDraft.clearProjectDrafts(projectId, { session, hostSessionId });
    coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  }

  const effectiveGate = asRecord(effectiveGateView.design_gate);
  const fullGatePassed = typeof effectiveGate.passed === 'boolean' ? effectiveGate.passed : null;
  const batchFrozen = Boolean(freeze);
  const ready = fullGatePassed === false ? false : batchReady;
  const gateScope = fullGatePassed === true
    ? 'full'
    : batchFrozen
      ? 'batch_only'
      : 'pending';
  const branchQuota = asRecord(validation.branch_quota);
  const metricsRec = asRecord(coverage.metrics);
  const scenariosCovered = typeof branchQuota.covered === 'number'
    ? branchQuota.covered
    : (typeof metricsRec.scenarios_covered === 'number' ? metricsRec.scenarios_covered : null);
  const scenariosRequired = typeof branchQuota.required === 'number'
    ? branchQuota.required
    : (typeof metricsRec.scenarios_total === 'number' ? metricsRec.scenarios_total : null);
  const scenariosRatio = scenariosCovered !== null && scenariosRequired !== null && scenariosRequired > 0
    ? { covered: scenariosCovered, required: scenariosRequired, ratio: Number((scenariosCovered / scenariosRequired).toFixed(4)) }
    : null;
  const gateReason = fullGatePassed === false
    ? (Array.isArray(effectiveGate.blockers) && effectiveGate.blockers.length > 0
        ? toCompactDesignIssue(effectiveGate.blockers[0]).message
        : (batchFrozen ? 'batch_frozen_partial_coverage' : 'design_gate_failed'))
    : null;

  const response: JsonRecord = {
    project_id: projectId,
    task_id: session,
    ready,
    batch_ready: batchReady,
    batch_approved: batchReady,
    approved: batchReady,
    batch_frozen: batchFrozen,
    design_gate_passed: fullGatePassed,
    full_gate_passed: fullGatePassed,
    gate_scope: gateScope,
    ...(gateReason ? { gate_reason: gateReason } : {}),
    ...(scenariosRatio ? { scenarios_ratio: scenariosRatio } : {}),
    validation,
    ...(validation.branch_quota ? { branch_quota: validation.branch_quota } : {}),
    design_gate: effectiveGateView.design_gate,
    metrics: coverage.metrics,
    gaps: dshHost ? compactMatrixGaps(coverage.gaps) : coverage.gaps,
    freeze,
    ...(freeze
      ? {
          design_version: freeze.design_version,
          design_hash: freeze.design_hash,
          frozen_at: freeze.frozen_at,
          lifecycle: {
            phase: freeze.phase,
            design_version: freeze.design_version,
            design_hash: freeze.design_hash,
          },
        }
      : {}),
  };
  const useCompact = (reqBody.brief === true || reqBody.compact === true) && reqBody.full !== true;
  return useCompact ? projectDesignReviewCompact(response) : response;
}

const DESIGN_REVIEW_COMPACT_CAP = 10;

interface CompactDesignIssue {
  code: string | null;
  message: string;
  scenario_id: string | null;
  case_id: string | null;
  feature_id: string | null;
  severity: string | null;
}

function toCompactDesignIssue(item: unknown, fallbackSeverity: string | null = null): CompactDesignIssue {
  if (isJsonRecord(item)) {
    const code = typeof item.code === 'string' && item.code.trim() ? item.code.trim() : null;
    const rawMessage =
      typeof item.message === 'string' && item.message.trim()
        ? item.message.trim()
        : typeof item.reason === 'string' && item.reason.trim()
          ? item.reason.trim()
          : (code ?? JSON.stringify(item));
    const scenarioId =
      typeof item.scenario_id === 'string' && item.scenario_id.trim()
        ? item.scenario_id.trim()
        : null;
    const caseId =
      typeof item.case_id === 'string' && item.case_id.trim()
        ? item.case_id.trim()
        : null;
    const featureId =
      typeof item.feature_id === 'string' && item.feature_id.trim()
        ? item.feature_id.trim()
        : null;
    const severity =
      typeof item.severity === 'string' && item.severity.trim()
        ? item.severity.trim().toLowerCase()
        : fallbackSeverity;
    return { code, message: rawMessage, scenario_id: scenarioId, case_id: caseId, feature_id: featureId, severity };
  }
  const text = typeof item === 'string' ? item.trim() : String(item ?? '').trim();
  const colonIdx = text.indexOf(':');
  const code = colonIdx > 0 && /^[A-Z0-9_]+$/.test(text.slice(0, colonIdx))
    ? text.slice(0, colonIdx)
    : null;
  return { code, message: text, scenario_id: null, case_id: null, feature_id: null, severity: fallbackSeverity };
}

export function projectDesignReviewCompact(payload: JsonRecord): JsonRecord {
  const validation = asRecord(payload.validation);
  const designGate = asRecord(payload.design_gate);
  const freeze = isJsonRecord(payload.freeze) ? payload.freeze : null;
  const blockers: CompactDesignIssue[] = [];
  const warnings: CompactDesignIssue[] = [];
  const errorIssues: CompactDesignIssue[] = [];
  const warningIssues: CompactDesignIssue[] = [];

  if (Array.isArray(designGate.blockers)) {
    const target = designGate.passed === true ? warnings : blockers;
    const sev = designGate.passed === true ? 'warning' : 'error';
    for (const item of designGate.blockers) {
      target.push(toCompactDesignIssue(item, sev));
    }
  }
  if (Array.isArray(validation.errors)) {
    for (const item of validation.errors) blockers.push(toCompactDesignIssue(item, 'error'));
  }
  if (Array.isArray(validation.blockers)) {
    for (const item of validation.blockers) blockers.push(toCompactDesignIssue(item, 'error'));
  }
  if (Array.isArray(designGate.warnings)) {
    for (const item of designGate.warnings) warnings.push(toCompactDesignIssue(item, 'warning'));
  }
  if (Array.isArray(validation.warnings)) {
    for (const item of validation.warnings) warnings.push(toCompactDesignIssue(item, 'warning'));
  }
  const rawValidationIssues = Array.isArray(validation.issues) ? validation.issues : [];
  if (rawValidationIssues.length > 0) {
    for (const item of rawValidationIssues) {
      const severity = isJsonRecord(item) && typeof item.severity === 'string'
        ? item.severity.trim().toLowerCase()
        : 'warning';
      const compactIssue = toCompactDesignIssue(item, severity);
      if (severity === 'error') {
        blockers.push(compactIssue);
        errorIssues.push(compactIssue);
      } else {
        warnings.push(compactIssue);
        warningIssues.push(compactIssue);
      }
    }
  }
  const orderedIssues = [...errorIssues, ...warningIssues];
  const compactValidationIssues = orderedIssues.slice(0, DESIGN_REVIEW_COMPACT_CAP);
  const validationOk = typeof validation.ok === 'boolean'
    ? validation.ok
    : (typeof validation.valid === 'boolean' ? validation.valid : errorIssues.length === 0);

  const version = payload.design_version ?? freeze?.design_version ?? null;
  const hash = payload.design_hash ?? freeze?.design_hash ?? null;
  const blockerCount = blockers.length;
  const rawFrozen = Boolean(payload.frozen_at || freeze?.frozen_at || freeze);
  const designGatePassed = typeof designGate.passed === 'boolean'
    ? designGate.passed
    : (typeof payload.design_gate_passed === 'boolean' ? payload.design_gate_passed : null);
  const batchFrozen = typeof payload.batch_frozen === 'boolean' ? payload.batch_frozen : rawFrozen;
  const fullGatePassed = typeof payload.full_gate_passed === 'boolean' ? payload.full_gate_passed : designGatePassed;
  const batchReady = typeof payload.batch_ready === 'boolean'
    ? payload.batch_ready
    : (payload.approved === true || batchFrozen);
  const batchApproved = typeof payload.batch_approved === 'boolean'
    ? payload.batch_approved
    : (payload.approved === true);
  const ready = fullGatePassed === false
    ? false
    : (typeof payload.ready === 'boolean' ? payload.ready : (fullGatePassed === true && batchReady));
  const gateScope = typeof payload.gate_scope === 'string' && payload.gate_scope.trim()
    ? payload.gate_scope.trim()
    : (fullGatePassed === true ? 'full' : batchFrozen ? 'batch_only' : 'pending');
  const gateReason = typeof payload.gate_reason === 'string' && payload.gate_reason.trim()
    ? payload.gate_reason.trim()
    : (fullGatePassed === false
        ? (blockers[0]?.message ?? (batchFrozen ? 'batch_frozen_partial_coverage' : 'design_gate_failed'))
        : null);
  return {
    project_id: payload.project_id ?? null,
    task_id: payload.task_id ?? null,
    compact: true,
    version,
    hash,
    frozen: rawFrozen,
    batch_frozen: batchFrozen,
    batch_ready: batchReady,
    batch_approved: batchApproved,
    approved: payload.approved === true,
    ready,
    design_gate_passed: designGatePassed,
    full_gate_passed: fullGatePassed,
    gate_scope: gateScope,
    ...(gateReason ? { gate_reason: gateReason } : {}),
    ...(payload.scenarios_ratio !== undefined && payload.scenarios_ratio !== null ? { scenarios_ratio: payload.scenarios_ratio } : {}),
    validation: {
      ok: validationOk,
      issues: compactValidationIssues,
      issues_total: rawValidationIssues.length,
      ...(rawValidationIssues.length > DESIGN_REVIEW_COMPACT_CAP ? { issues_truncated: true } : {}),
    },
    blocker_count: blockerCount,
    top_blockers: blockers.slice(0, DESIGN_REVIEW_COMPACT_CAP),
    warning_count: warnings.length,
    top_warnings: warnings.slice(0, DESIGN_REVIEW_COMPACT_CAP),
  };
}

export function handleDesignAppend(
  projectId: string,
  body: unknown,
  session: string,
  hostSessionId = '',
): AppendResult {
  const reqBody = asRecord(body);
  projects.get(projectId);
  const appended = testingMod.appendDesignPlan(projectId, reqBody, {
    taskId: session,
    session,
  }) as AppendResult;
  if (Array.isArray(reqBody.out_of_scope) && reqBody.out_of_scope.length > 0) {
    syncOutOfScopeKnowledgeStrict(projectId, reqBody.out_of_scope);
  }
  if ((appended.appended > 0 || appended.updated > 0) && !appended.idempotent_replay) {
    const persisted = syncPersistedDesignArtifacts(projectId, session, hostSessionId);
    if (hostSessionId && hostSessionId !== session && appended.frozen_at) {
      testingMod.bindDesignFreeze(projectId, {
        taskId: hostSessionId,
        session: hostSessionId,
        designVersion: appended.design_version,
        designHash: appended.design_hash,
        design: persisted,
      });
    }
  }
  return appended;
}
