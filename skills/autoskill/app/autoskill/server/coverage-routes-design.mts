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

function persistLedgerOutcomes(
  projectId: string,
  {
    errors,
    externalLinks,
    duplicateTargets,
  }: {
    errors: unknown[];
    externalLinks: unknown[];
    duplicateTargets: unknown[];
  },
): void {
  if (!errors.length && !externalLinks.length && !duplicateTargets.length) return;
  const now = new Date().toISOString();
  database.withConnection((connection) => database.transaction(connection, () => {
    const row = connection
      .prepare('SELECT metadata_json FROM inventory_sources WHERE project_id = ? AND source_id = ?')
      .get(projectId, 'src-entry-ledger') as { metadata_json?: unknown } | undefined;
    let parsed: JsonRecord = {};
    if (typeof row?.metadata_json === 'string' && row.metadata_json.trim()) {
      try {
        const raw: unknown = JSON.parse(row.metadata_json);
        if (isJsonRecord(raw)) parsed = raw;
      } catch {
        parsed = {};
      }
    }
    const entries: Record<string, string> = isJsonRecord(parsed.entries)
      ? { ...(parsed.entries as Record<string, string>) }
      : {};
    const scanned: Record<string, boolean> = isJsonRecord(parsed.scanned)
      ? { ...(parsed.scanned as Record<string, boolean>) }
      : {};
    const statuses: Record<string, JsonRecord> = isJsonRecord(parsed.statuses)
      ? { ...(parsed.statuses as Record<string, JsonRecord>) }
      : {};
    const mergedExternal = new Set<string>(
      Array.isArray(parsed.external_links)
        ? parsed.external_links.map((item) => String(item || '').trim()).filter(Boolean)
        : [],
    );
    const TRACKING_PARAMS = new Set([
      'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'ref_src', '_ga', '_gl', 'msclkid',
    ]);
    const baseOrigin = String(parsed.origin ?? '').trim().toLowerCase();
    const toKey = (rawUrl: string): string => {
      try {
        const u = new URL(rawUrl);
        const kept: Array<[string, string]> = [];
        for (const [k, v] of u.searchParams.entries()) {
          const lower = k.toLowerCase();
          if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue;
          kept.push([k, v]);
        }
        kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
        const query = kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
        const hashRoute = /^#!?\/[^#\s]*$/.test(u.hash || '') ? u.hash : '';
        return `${u.pathname || '/'}${query}${hashRoute}`;
      } catch {
        return rawUrl;
      }
    };
    const isSameOrigin = (rawUrl: string): boolean => {
      if (!baseOrigin) return true;
      try {
        const a = new URL(rawUrl);
        const b = new URL(baseOrigin);
        return a.hostname === b.hostname
          && (a.port || (a.protocol === 'https:' ? '443' : '80')) === (b.port || (b.protocol === 'https:' ? '443' : '80'));
      } catch {
        return false;
      }
    };
    for (const rawErr of errors) {
      const rec = asRecord(rawErr);
      const url = String(rec.url ?? '').trim();
      if (!url) continue;
      const reason = String(rec.error ?? rec.reason ?? 'scan_failed').trim();
      const httpMatch = /\bHTTP\s*(\d{3})\b/i.exec(reason);
      const rawStatus = typeof rec.http_status === 'number'
        ? rec.http_status
        : (typeof rec.status === 'number' ? rec.status : (httpMatch ? Number(httpMatch[1]) : 0));
      const statusKind: 'error' | 'unreachable' = rawStatus >= 400 ? 'error' : 'unreachable';
      const key = toKey(url);
      if (!(key in entries)) entries[key] = url;
      if (!scanned[key]) {
        statuses[key] = {
          status: statusKind,
          http_status: rawStatus,
          reason: reason.slice(0, 180),
          checked_at: now,
        };
      }
    }
    for (const rawExt of externalLinks) {
      const url = String(typeof rawExt === 'string' ? rawExt : (asRecord(rawExt).url ?? '')).trim();
      if (!url) continue;
      if (baseOrigin && isSameOrigin(url)) continue;
      mergedExternal.add(url);
      statuses[url] = { status: 'external', reason: 'external_origin', checked_at: now };
    }
    for (const rawDup of duplicateTargets) {
      const rec = asRecord(rawDup);
      const url = String(rec.requested_url ?? rec.url ?? rec.source_url ?? rec.target ?? '').trim();
      const dupOf = String(rec.duplicate_of ?? rec.canonical_url ?? rec.canonical ?? '').trim();
      if (!url) continue;
      const key = toKey(url);
      if (!(key in entries)) entries[key] = url;
      if (!scanned[key]) {
        statuses[key] = {
          status: 'duplicate',
          ...(dupOf ? { duplicate_of: dupOf } : {}),
          reason: String(rec.reason || 'duplicate_resolved_page'),
          checked_at: now,
        };
      }
    }
    const updated: JsonRecord = {
      origin: String(parsed.origin ?? ''),
      entries,
      scanned,
      statuses,
      external_links: [...mergedExternal].sort(),
    };
    connection.prepare(`
      INSERT INTO inventory_sources (
        project_id, source_id, entity_type, entity_id, source_type,
        provenance, confidence, metadata_json, recorded_at
      ) VALUES (?, 'src-entry-ledger', 'project', ?, 'dom', 'entry-ledger', 1.0, ?, datetime('now'))
      ON CONFLICT(project_id, source_id) DO UPDATE SET
        metadata_json = excluded.metadata_json,
        recorded_at = excluded.recorded_at
    `).run(projectId, projectId, JSON.stringify(updated));
  }));
}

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
    const duplicateTargets = Array.isArray(batchOut.duplicate_targets) ? batchOut.duplicate_targets : [];
    const externalLinks = Array.isArray(batchOut.external_links) ? batchOut.external_links : [];
    if (errors.length || externalLinks.length || duplicateTargets.length) {
      persistLedgerOutcomes(projectId, { errors, externalLinks, duplicateTargets });
    }
    const entryLedger = errors.length || externalLinks.length || duplicateTargets.length
      ? inventoryMod.getProjectEntryLedger(projectId)
      : batchOut.entry_ledger;
    return {
      project_id: projectId,
      scanned_count: batchOut.scanned_count,
      scanned: batchOut.scanned,
      ...(batchOut.risk_summary ? { risk_summary: batchOut.risk_summary } : {}),
      ...(errors.length ? { errors } : {}),
      ...(duplicateTargets.length ? { duplicate_targets: duplicateTargets, duplicate_count: duplicateTargets.length } : {}),
      ...(externalLinks.length ? { external_links: externalLinks } : {}),
      entry_ledger: entryLedger,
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
  const discoveredLinks: string[] = [];
  if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
    let baseOrigin = '';
    try { baseOrigin = new URL(targetUrl).origin.toLowerCase(); } catch { baseOrigin = ''; }
    const pushSameOrigin = (raw: unknown): void => {
      const text = String(raw || '').trim();
      if (!text || !baseOrigin) return;
      try {
        const u = new URL(text, targetUrl);
        if (u.origin.toLowerCase() === baseOrigin && /^https?:$/i.test(u.protocol)) {
          discoveredLinks.push(u.href);
        }
      } catch { /* ignore invalid URL */ }
    };
    for (const rawList of [reqBody.same_origin_links, payload.same_origin_links, reqBody.links, payload.links]) {
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          pushSameOrigin(item);
        }
      }
    }
    for (const ctrl of asRecordArray(payload.visible_controls)) {
      pushSameOrigin(ctrl.href ?? ctrl.url ?? ctrl.target_url);
    }
    recordDiscoveredEntriesStrict(projectId, [...new Set(discoveredLinks)], { scannedUrls: [targetUrl] });
    const rawCtrls = asRecordArray(payload.visible_controls);
    if (rawCtrls.length > 0) {
      const hasInput = rawCtrls.some((c) => ['textbox', 'searchbox', 'combobox', 'listbox', 'textarea', 'input', 'select', 'spinbutton'].includes(String(c.role ?? c.tag ?? '').toLowerCase()));
      const hasAction = rawCtrls.some((c) => ['button', 'menuitem', 'tab', 'checkbox', 'radio', 'switch'].includes(String(c.role ?? c.tag ?? '').toLowerCase()));
      const inferredProfile = hasInput ? 'form_workflow' : (hasAction ? 'stateful_widget' : 'static_display');
      try {
        const routePat = planMod.normalizeRoutePath(targetUrl);
        database.withConnection((conn) => {
          const row = conn.prepare('SELECT page_id, metadata FROM inventory_pages WHERE project_id = ? AND route_pattern = ? ORDER BY last_seen_at DESC LIMIT 1').get(projectId, routePat) as { page_id?: unknown; metadata?: unknown } | undefined;
          if (!row?.page_id) return;
          let meta: JsonRecord = {};
          if (typeof row.metadata === 'string' && row.metadata.trim()) {
            try {
              const p: unknown = JSON.parse(row.metadata);
              if (isJsonRecord(p)) meta = p;
            } catch { meta = {}; }
          }
          if (!meta.interaction_profile) {
            meta.interaction_profile = inferredProfile;
            conn.prepare('UPDATE inventory_pages SET metadata = ? WHERE project_id = ? AND page_id = ?').run(JSON.stringify(meta), projectId, String(row.page_id));
          }
        });
      } catch { /* non-fatal profile backfill */ }
    }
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
      persisted: true,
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
  const persistedPlan = testingMod.getDesignPlan(projectId, { taskId: session, session }) as DesignPlanRecord;
  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    persisted: false,
    ...(persistedPlan.cases.length > 0
      ? {
          preview_notice: `本次无参 design.generate 仅返回预览，未覆盖已持久化的 ${persistedPlan.cases.length} 条设计；如需覆盖请将结果传给 design.append({ replace: true, ... }) 或 design.review({ freeze: true, ... })。`,
        }
      : {}),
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
  hasMappedCases: boolean,
  { coverageMode = 'targeted', hasEntryLedger = false }: { coverageMode?: string; hasEntryLedger?: boolean } = {},
): boolean {
  if (!hasMappedCases) return false;
  if (!validationPassed) return false;
  if (body.require_inventory === false) return true;
  const emptyInventory = inventory.features.length === 0 && inventory.controls.length === 0;
  if (emptyInventory && coverageMode !== 'full_coverage' && !hasEntryLedger) return true;
  const designGate = isJsonRecord(coverage.design_gate) ? coverage.design_gate : null;
  return designGate?.passed === true;
}

function normalizeOutOfScopeKey(item: unknown): string {
  if (typeof item === 'string') return item.trim().toLowerCase();
  const rec = asRecord(item);
  return String(rec.target ?? rec.id ?? rec.feature_id ?? rec.scenario_id ?? rec.route ?? '').trim().toLowerCase();
}

function dedupeOutOfScopeEntries(existing: readonly unknown[], incoming: readonly unknown[]): {
  merged: unknown[];
  novelIncoming: unknown[];
  changed: boolean;
} {
  const byKey = new Map<string, unknown>();
  const orderedKeys: string[] = [];
  let changed = false;
  const put = (item: unknown, isIncoming: boolean): boolean => {
    const key = normalizeOutOfScopeKey(item);
    if (!key) return false;
    if (!byKey.has(key)) {
      byKey.set(key, item);
      orderedKeys.push(key);
      if (isIncoming) changed = true;
      return isIncoming;
    }
    if (isIncoming) {
      const prevJson = JSON.stringify(byKey.get(key));
      const nextJson = JSON.stringify(item);
      if (prevJson !== nextJson) {
        byKey.set(key, item);
        changed = true;
      }
    } else {
      changed = true;
    }
    return false;
  };
  for (const item of existing) {
    put(item, false);
  }
  const novelIncoming: unknown[] = [];
  for (const item of incoming) {
    if (put(item, true)) novelIncoming.push(item);
  }
  return {
    merged: orderedKeys.map((k) => byKey.get(k)),
    novelIncoming,
    changed,
  };
}

function patchLifecycleDesignSnapshot(
  projectId: string,
  session: string,
  mutate: (design: JsonRecord) => boolean,
): void {
  try {
    database.withConnection((connection) => database.transaction(connection, () => {
      const row = connection
        .prepare('SELECT session_id, state_json FROM task_lifecycles WHERE project_id = ? AND (session_id = ? OR session_id LIKE ?) ORDER BY updated_at DESC LIMIT 1')
        .get(projectId, session, `%${session}%`) as { session_id?: string; state_json?: string } | undefined;
      if (!row?.session_id || typeof row.state_json !== 'string' || !row.state_json.trim()) return;
      const parsed: unknown = JSON.parse(row.state_json);
      if (!isJsonRecord(parsed) || !isJsonRecord(parsed.design)) return;
      if (!mutate(parsed.design)) return;
      connection
        .prepare('UPDATE task_lifecycles SET state_json = ?, updated_at = ? WHERE project_id = ? AND session_id = ?')
        .run(JSON.stringify(parsed), new Date().toISOString(), projectId, row.session_id);
    }));
  } catch {
    // Non-fatal fallback when task_lifecycles row is absent in mock tests.
  }
}

function isAutoStubCaseFromScenario(item: unknown, scenarioIds: ReadonlySet<string>): boolean {
  const rec = asRecord(item);
  const sid = String(rec.scenario_id ?? rec.scenario ?? '').trim();
  if (!sid || !scenarioIds.has(sid)) return false;
  const title = String(rec.title ?? '').trim();
  const cid = String(rec.case_id ?? rec.id ?? '').trim();
  const hasExplicitAutomation = isJsonRecord(rec.automation) || (isJsonRecord(rec.extensions) && isJsonRecord(rec.extensions.automation));
  const hasActions = Array.isArray(rec.actions) && rec.actions.length > 0;
  if (hasExplicitAutomation || hasActions) return false;
  return title === sid || cid === sid;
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
      : (branchQuotaStrict ? true : undefined);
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
  const hasMappedCases = casesForValidation.length > 0;
  const currentLc = testingMod.getLifecycle(projectId, { taskId: session, session }) as unknown as JsonRecord;
  const entryLedgerCheck = asRecord(inventoryMod.getProjectEntryLedger(projectId));
  const hasEntryLedger = Number(entryLedgerCheck.total ?? 0) > 0;
  const batchReady = resolveDesignGateReady(
    validationPassed,
    effectiveGateView,
    scopedInventory,
    reqBody,
    hasMappedCases,
    {
      coverageMode: String(currentLc.coverage_mode ?? reqBody.coverage_mode ?? 'targeted'),
      hasEntryLedger,
    },
  );

  let freeze: FreezeResult | null = null;
  if ((reqBody.freeze === true || reqBody.approved === true) && batchReady) {
    const shouldReplaceValidated =
      reqBody.replace === true
      || (reqBody.append !== true && (hasExplicitCases || hasExplicitScenarios));
    freeze = testingMod.freezeDesignPlan(
      projectId,
      {
        ...(shouldReplaceValidated ? { replace: true } : {}),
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
    browserDraft.clearProjectDrafts(projectId, { session, hostSessionId, onlyUnbound: true });
    coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  }

  const effectiveGate = asRecord(effectiveGateView.design_gate);
  const fullGatePassed = isRollingMicroBatch
    ? false
    : (typeof effectiveGate.passed === 'boolean' ? effectiveGate.passed : null);
  const batchFrozen = Boolean(freeze);
  const ready = !hasMappedCases || fullGatePassed === false ? false : batchReady;
  const gateScope = isRollingMicroBatch
    ? 'rolling_partial'
    : (hasMappedCases && fullGatePassed === true
      ? 'full'
      : batchFrozen
        ? 'batch_only'
        : 'pending');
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
  const rawIssues = Array.isArray(validation.issues) ? [...validation.issues] : [];
  const collectedBlockers: CompactDesignIssue[] = [];
  if (!hasMappedCases) {
    collectedBlockers.push({
      code: 'NO_CASES_MAPPED',
      message: '尚未映射任何可执行测试用例（cases 为空），禁止审批通过或冻结',
      scenario_id: null,
      case_id: null,
      feature_id: null,
      severity: 'error',
    });
  }
  if (Array.isArray(effectiveGate.blockers) && effectiveGate.passed !== true) {
    for (const item of effectiveGate.blockers) {
      collectedBlockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  if (Array.isArray(validation.errors)) {
    for (const item of validation.errors) {
      collectedBlockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  if (Array.isArray(validation.blockers)) {
    for (const item of validation.blockers) {
      collectedBlockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  for (const item of rawIssues) {
    if (isJsonRecord(item) && String(item.severity ?? '').toLowerCase() === 'error') {
      collectedBlockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  const topBlockers = collectedBlockers.slice(0, DESIGN_REVIEW_COMPACT_CAP);
  const gateReason = !batchReady || !ready
    ? (topBlockers[0]?.message
        ?? (batchFrozen ? 'batch_frozen_partial_coverage' : (!validationPassed ? 'design_validation_failed' : 'design_gate_failed')))
    : null;
  const enrichedValidation: JsonRecord = !hasMappedCases || (!batchReady && rawIssues.length === 0)
    ? {
        ...validation,
        ok: hasMappedCases ? validation.ok : false,
        issues: [
          ...rawIssues,
          ...(topBlockers.length > 0
            ? topBlockers.map((b) => ({ code: b.code ?? 'DESIGN_GATE_BLOCKED', message: b.message, severity: 'error' }))
            : [{ code: 'DESIGN_GATE_BLOCKED', message: gateReason ?? 'design_gate_failed', severity: 'error' }]),
        ],
      }
    : validation;

  const latestPhase = freeze?.phase ?? (typeof currentLc.phase === 'string' && currentLc.phase ? currentLc.phase : null);
  const response: JsonRecord = {
    project_id: projectId,
    task_id: session,
    phase: latestPhase,
    lifecycle_phase: latestPhase,
    ready,
    batch_ready: batchReady,
    batch_approved: batchReady,
    approved: batchReady,
    batch_frozen: batchFrozen,
    design_gate_passed: fullGatePassed,
    full_gate_passed: fullGatePassed,
    gate_scope: gateScope,
    ...(gateReason ? { gate_reason: gateReason } : {}),
    ...(topBlockers.length > 0 ? { top_blockers: topBlockers } : {}),
    ...(scenariosRatio ? { scenarios_ratio: scenariosRatio } : {}),
    validation: enrichedValidation,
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
    for (const item of validation.errors) {
      blockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  if (Array.isArray(validation.blockers)) {
    for (const item of validation.blockers) {
      blockers.push(toCompactDesignIssue(item, 'error'));
    }
  }
  if (Array.isArray(designGate.warnings)) {
    for (const item of designGate.warnings) {
      warnings.push(toCompactDesignIssue(item, 'warning'));
    }
  }
  if (Array.isArray(validation.warnings)) {
    for (const item of validation.warnings) {
      warnings.push(toCompactDesignIssue(item, 'warning'));
    }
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
  const latestPhase = payload.phase ?? payload.lifecycle_phase ?? freeze?.phase ?? null;
  return {
    project_id: payload.project_id ?? null,
    task_id: payload.task_id ?? null,
    phase: latestPhase,
    lifecycle_phase: latestPhase,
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
  const isReplace = reqBody.replace === true || String(reqBody.mode ?? '').trim().toLowerCase() === 'replace';
  projects.get(projectId);
  const beforePlan = testingMod.getDesignPlan(projectId, {
    taskId: session,
    session,
  }) as DesignPlanRecord;
  const incomingScenarios = Array.isArray(reqBody.scenarios) ? asRecordArray(reqBody.scenarios) : [];
  const incomingCases = Array.isArray(reqBody.cases) ? asRecordArray(reqBody.cases) : [];
  const scenariosOnly = incomingScenarios.length > 0 && incomingCases.length === 0 && !isReplace;
  const priorCaseIds = new Set(
    beforePlan.cases.map((c) => String(c.case_id ?? c.id ?? '').trim()).filter(Boolean),
  );
  const incomingScenarioIds = new Set(
    incomingScenarios.map((s) => String(s.scenario_id ?? s.id ?? '').trim()).filter(Boolean),
  );

  // Merge incoming scenarios with persisted scenarios by scenario_id unless replace:true is requested.
  const mergedScenariosPayload: JsonRecord[] = [];
  if (incomingScenarios.length > 0) {
    if (isReplace) {
      mergedScenariosPayload.push(...incomingScenarios);
    } else {
      const bySid = new Map<string, JsonRecord>();
      const order: string[] = [];
      for (const sc of beforePlan.scenarios) {
        const sid = String(sc.scenario_id ?? sc.id ?? '').trim();
        if (!sid) continue;
        bySid.set(sid, sc);
        order.push(sid);
      }
      for (const sc of incomingScenarios) {
        const sid = String(sc.scenario_id ?? sc.id ?? '').trim();
        if (!sid) {
          mergedScenariosPayload.push(sc);
          continue;
        }
        if (!bySid.has(sid)) {
          bySid.set(sid, sc);
          order.push(sid);
        } else {
          bySid.set(sid, { ...bySid.get(sid), ...sc });
        }
      }
      for (const sid of order) {
        const entry = bySid.get(sid);
        if (entry) mergedScenariosPayload.push(entry);
      }
    }
  }

  // Deduplicate out_of_scope by normalized target before appending so repeated calls never double entries.
  const incomingOos = Array.isArray(reqBody.out_of_scope) ? reqBody.out_of_scope : [];
  const oosDedup = dedupeOutOfScopeEntries(isReplace ? [] : beforePlan.out_of_scope, incomingOos);

  const normalizedPayload: JsonRecord = {
    ...reqBody,
    ...(incomingScenarios.length > 0 ? { scenarios: mergedScenariosPayload } : {}),
    ...(incomingOos.length > 0 ? { out_of_scope: isReplace ? oosDedup.merged : oosDedup.novelIncoming } : {}),
  };

  const appended = testingMod.appendDesignPlan(projectId, normalizedPayload, {
    taskId: session,
    session,
  }) as AppendResult & { removed_cases?: number; removed_scenarios?: number; replaced?: boolean };

  // Repair duplicate/updated out_of_scope entries and strip auto-generated stub cases when only scenarios were supplied.
  if (oosDedup.changed || scenariosOnly) {
    patchLifecycleDesignSnapshot(projectId, session, (design) => {
      let dirty = false;
      if (oosDedup.changed) {
        design.out_of_scope = oosDedup.merged;
        dirty = true;
      }
      if (scenariosOnly && Array.isArray(design.cases)) {
        const filteredCases = design.cases.filter((item) => {
          const rec = asRecord(item);
          const cid = String(rec.case_id ?? rec.id ?? '').trim();
          if (cid && priorCaseIds.has(cid)) return true;
          return !isAutoStubCaseFromScenario(item, incomingScenarioIds);
        });
        if (filteredCases.length !== design.cases.length) {
          design.cases = filteredCases;
          dirty = true;
        }
      }
      return dirty;
    });
  }

  if (incomingOos.length > 0) {
    syncOutOfScopeKnowledgeStrict(projectId, oosDedup.merged);
  }
  const hasMutation =
    appended.appended > 0
    || appended.updated > 0
    || Number(appended.removed_cases ?? 0) > 0
    || Number(appended.removed_scenarios ?? 0) > 0
    || appended.replaced === true
    || oosDedup.changed;
  if (hasMutation && !appended.idempotent_replay) {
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
