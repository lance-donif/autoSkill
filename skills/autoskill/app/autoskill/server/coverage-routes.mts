// Coverage-driven HTTP routes: inventory, deterministic design, 8-metric coverage matrix/gaps,
// 9-state lifecycle state machine, SQLite-persisted design.append with idempotency, and regression endpoints.
import { join } from 'node:path';
import * as explorationMod from '../exploration/index.mts';
import { atomicWrite } from '../files.mts';
import { buildEpBvaBatchCard, type ControlCardInput } from '../inventory/ep-bva-card.mts';
import * as inventoryMod from '../inventory/index.mts';
import { readRequirementRecords } from '../project-files.mts';
import * as projects from '../projects.mts';
import * as servicesMod from '../services/index.mts';
import * as sourcesMod from '../sources/index.mts';
import * as testingMod from '../testing/index.mts';
import {
  allocateAgentInventoryBatch,
  formatScenarioOptionValue,
  handleDesignAppend,
  handleDesignGenerate,
  handleDesignReview,
  handleInventoryScan,
} from './coverage-routes-design.mts';
import {
  handleCoverageGaps,
  paginateCoverageGaps,
} from './coverage-routes-gaps.mts';
import { buildProjectCoverage, normalizeRouteOrKey } from './coverage-routes-matrix.mts';
import { handleRegressionPrepare } from './coverage-routes-regression.mts';
import {
  agentClaimKeyFrom,
  asRecord,
  buildKnowledgeEnvelope,
  hostSessionFrom,
  isDshRequest,
  sessionFrom,
  type CoverageRouteApp,
  type HttpRequestLike,
  type JsonRecord,
} from './coverage-routes-shared.mts';
import * as metricsCache from './metrics-cache.mts';

interface InventoryWithFeatures extends JsonRecord {
  features: JsonRecord[];
}

interface EntryLedger {
  total: number;
  scanned_count: number;
  unscanned_count: number;
  unscanned_urls: unknown[];
}

export {
  formatScenarioOptionValue,
  handleCoverageGaps,
  handleDesignAppend,
  handleDesignGenerate,
  handleDesignReview,
  handleInventoryScan,
  handleRegressionPrepare,
  paginateCoverageGaps,
};

function requireProjectId(pathParams: Record<string, string> | undefined): string {
  return String(pathParams?.project_id ?? '');
}

function unwrapEnvelope(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && 'value' in value) {
    return (value as Record<string, unknown>).value;
  }
  return value;
}

function readOptionalString(value: unknown): string | null {
  const raw = unwrapEnvelope(value);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function readOptionalNumber(value: unknown): number | null {
  const raw = unwrapEnvelope(value);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readOptionalBoolean(value: unknown): boolean | null {
  const raw = unwrapEnvelope(value);
  return typeof raw === 'boolean' ? raw : null;
}

function readOptionalPath(value: unknown): string | string[] | null {
  const raw = unwrapEnvelope(value);
  if (Array.isArray(raw)) {
    const cleaned = raw
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter(Boolean);
    return cleaned.length > 0 ? cleaned : null;
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function filterControlsForPage(controls: ControlCardInput[], pageUrl: string): ControlCardInput[] {
  const targetKey = normalizeRouteOrKey(pageUrl);
  if (!targetKey) return controls;
  const hasAnyPageTag = controls.some((ctrl) =>
    Boolean(normalizeRouteOrKey(String(ctrl.page_url ?? ctrl.url ?? ctrl.route ?? ''))),
  );
  if (!hasAnyPageTag) return controls;
  return controls.filter((ctrl) => {
    const ctrlKey = normalizeRouteOrKey(String(ctrl.page_url ?? ctrl.url ?? ctrl.route ?? ''));
    return ctrlKey === targetKey;
  });
}

function readOptionalOptions(value: unknown): string[] | null {
  const raw = unwrapEnvelope(value);
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const text = readOptionalString(rec.label ?? rec.value ?? rec.text);
      if (text) out.push(text);
    }
  }
  return out.length > 0 ? out : null;
}

function buildPageRouteLookup(rawPages: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(rawPages)) return map;
  for (const item of rawPages) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const pageId = readOptionalString(rec.page_id ?? rec.id);
    const route = readOptionalString(rec.page_url ?? rec.sample_url ?? rec.url ?? rec.route ?? rec.route_pattern ?? rec.page);
    if (pageId && route) map.set(pageId, route);
  }
  return map;
}

function toControlCardInputs(
  rawControls: unknown,
  pageRouteById: ReadonlyMap<string, string> = new Map(),
): ControlCardInput[] {
  if (!Array.isArray(rawControls)) return [];
  const result: ControlCardInput[] = [];
  for (let i = 0; i < rawControls.length; i += 1) {
    const item = rawControls[i];
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const constraints = rec.constraints !== null && typeof rec.constraints === 'object' && !Array.isArray(rec.constraints)
      ? (rec.constraints as Record<string, unknown>)
      : rec;
    const controlId = readOptionalString(rec.control_id ?? rec.id ?? rec.canonical_id ?? rec.selector)
      ?? `ctrl_${i + 1}`;
    const pageId = readOptionalString(rec.page_id);
    const linkedRoute = pageId ? (pageRouteById.get(pageId) ?? null) : null;
    const directPageUrl = readOptionalString(rec.page_url ?? rec.url ?? rec.route ?? rec.route_pattern ?? rec.page);
    const directRoute = readOptionalString(rec.route ?? rec.route_pattern ?? rec.page);
    result.push({
      control_id: controlId,
      label: readOptionalString(rec.label ?? rec.name ?? rec.text),
      selector: readOptionalString(rec.selector ?? rec.css_selector ?? rec.locator),
      kind: readOptionalString(rec.kind ?? rec.role ?? rec.tag),
      type: readOptionalString(rec.input_type ?? rec.type),
      required: readOptionalBoolean(constraints.required ?? rec.required),
      min: readOptionalNumber(constraints.min ?? rec.min) ?? readOptionalString(constraints.min ?? rec.min),
      max: readOptionalNumber(constraints.max ?? rec.max) ?? readOptionalString(constraints.max ?? rec.max),
      step: readOptionalNumber(constraints.step ?? rec.step) ?? readOptionalString(constraints.step ?? rec.step),
      minlength: readOptionalNumber(constraints.minlength ?? constraints.minLength ?? rec.minlength),
      maxlength: readOptionalNumber(constraints.maxlength ?? constraints.maxLength ?? rec.maxlength),
      pattern: readOptionalString(constraints.pattern ?? rec.pattern),
      accept: readOptionalString(constraints.accept ?? rec.accept),
      disabled: readOptionalBoolean(constraints.disabled ?? rec.disabled),
      readonly: readOptionalBoolean(constraints.readonly ?? constraints.readOnly ?? rec.readonly),
      multiple: readOptionalBoolean(constraints.multiple ?? rec.multiple),
      options: readOptionalOptions(constraints.options ?? rec.options),
      frame_path: readOptionalPath(rec.frame_path ?? rec.frame_selector) as ControlCardInput['frame_path'],
      shadow_path: readOptionalPath(rec.shadow_path) as ControlCardInput['shadow_path'],
      page_url: directPageUrl ?? linkedRoute,
      url: readOptionalString(rec.url),
      route: directRoute ?? linkedRoute,
    });
  }
  return result;
}

export function register(app: CoverageRouteApp): void {
  app.get('/api/projects/{project_id}/inventory', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    const base = metricsCache.reading((cache) => {
      const build = (): JsonRecord => {
        projects.get(projectId);
        const inventory = asRecord(inventoryMod.getInventory(projectId));
        const graph = inventoryMod.getStateGraph(projectId);
        return { project_id: projectId, ...inventory, state_graph: graph };
      };
      return cache ? cache.read(['inventory', projectId], build, { public: true }) : build();
    });
    return { ...base, ...buildKnowledgeEnvelope(projectId) };
  });

  app.post(
    '/api/projects/{project_id}/inventory/scan',
    { body: { required: false, default: {} } },
    ({ request, body }) => handleInventoryScan(requireProjectId(request.path_params), body ?? {}),
  );

  const COMPACT_FEATURE_KEYS = [
    'feature_id',
    'id',
    'module',
    'name',
    'kind',
    'status',
    'route',
    'url',
    'page_url',
    'control_id',
    'selector',
    'locator',
    'label',
    'priority',
    'constraints_hash',
  ] as const;

  const parseQueryFlag = (request: HttpRequestLike | null | undefined, key: string): boolean => {
    const raw = String(request?.query_params?.get?.(key, '') || '').trim().toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'yes';
  };

  const compactInventoryFeature = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const rec = item as JsonRecord;
    const out: JsonRecord = {};
    for (const key of COMPACT_FEATURE_KEYS) {
      if (rec[key] !== undefined && rec[key] !== null && rec[key] !== '') {
        out[key] = rec[key];
      }
    }
    if (Array.isArray(rec.controls)) {
      out.controls_count = rec.controls.length;
    }
    return out;
  };

  app.get('/api/projects/{project_id}/inventory/next', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    const rawLimit = Number.parseInt(request?.query_params?.get?.('limit', '') || '20', 10);
    const batchLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 30) : 20;
    const agentKey = agentClaimKeyFrom(request);
    const rawClaimMore = String(request?.query_params?.get?.('claim_more', '') || '')
      .trim()
      .toLowerCase();
    const claimMore = rawClaimMore === '1' || rawClaimMore === 'true';
    const fullFlag = parseQueryFlag(request, 'full');
    const compactFlag = parseQueryFlag(request, 'compact') || parseQueryFlag(request, 'brief');
    const useCompact = !fullFlag && compactFlag;
    const rawPreviousHashes = String(request?.query_params?.get?.('previous_hashes', '') || '').trim();
    const previousHashes: Record<string, string> = {};
    if (rawPreviousHashes) {
      try {
        const parsed: unknown = JSON.parse(rawPreviousHashes);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string' && k.trim()) {
              previousHashes[k.trim()] = v;
            }
          }
        }
      } catch {
        // Ignore malformed previous_hashes JSON and fall back to empty map.
      }
    }
    const hasPreviousHashes = Object.keys(previousHashes).length > 0;

    const build = (): JsonRecord => {
      projects.get(projectId);
      const inventory = inventoryMod.getInventory(projectId) as InventoryWithFeatures;
      const ledger = inventoryMod.getProjectEntryLedger(projectId) as unknown as EntryLedger;
      const openFeatures = inventory.features.filter(
        (f) => f.status !== 'verified' && f.status !== 'out_of_scope',
      );
      const remainingPageSet = new Set<string>();
      for (const f of openFeatures) {
        const key = readOptionalString(f.page_url ?? f.url ?? f.route ?? f.route_pattern ?? f.page);
        if (key) remainingPageSet.add(key);
      }
      const unverifiedRemainingPages = remainingPageSet.size > 0
        ? remainingPageSet.size
        : (openFeatures.length > 0 ? 1 : 0);
      const remainingPages = ledger.unscanned_count + unverifiedRemainingPages;
      const canComplete = openFeatures.length === 0 && ledger.unscanned_count === 0;
      const completionMeta = {
        remaining_pages: remainingPages,
        unverified_remaining_pages: unverifiedRemainingPages,
        can_complete: canComplete,
      };
      const entryMeta = {
        total_entries: ledger.total,
        scanned_entries: ledger.scanned_count,
        unscanned_entries: ledger.unscanned_count,
        next_unscanned_urls: ledger.unscanned_urls.slice(0, useCompact ? Math.min(batchLimit, 10) : batchLimit),
        ...completionMeta,
      };
      const rawControls = Array.isArray(inventory.controls) ? inventory.controls : [];
      const firstControl = rawControls[0] !== null && typeof rawControls[0] === 'object' && !Array.isArray(rawControls[0])
        ? (rawControls[0] as Record<string, unknown>)
        : {};
      const rawPages = Array.isArray(inventory.pages) ? inventory.pages : [];
      const firstPage = rawPages[0] !== null && typeof rawPages[0] === 'object' && !Array.isArray(rawPages[0])
        ? (rawPages[0] as Record<string, unknown>)
        : {};
      const fallbackPageUrl = readOptionalString(
        firstControl.page_url
        ?? firstControl.url
        ?? firstControl.route
        ?? firstControl.route_pattern
        ?? firstControl.page
        ?? firstPage.page_url
        ?? firstPage.url
        ?? firstPage.route
        ?? firstPage.route_pattern
        ?? firstPage.page,
      ) ?? '';
      const pageRouteById = buildPageRouteLookup(inventory.pages);
      const cardControls = toControlCardInputs(inventory.controls, pageRouteById);
      if (!agentKey) {
        const next = inventoryMod.nextPendingFeature(projectId);
        const nextRec = asRecord(next);
        const pageUrl = readOptionalString(
          nextRec.page_url
          ?? nextRec.url
          ?? nextRec.route
          ?? nextRec.route_pattern
          ?? nextRec.page
          ?? openFeatures[0]?.page_url
          ?? openFeatures[0]?.url
          ?? openFeatures[0]?.route
          ?? openFeatures[0]?.route_pattern
          ?? openFeatures[0]?.page,
        ) ?? fallbackPageUrl;
        const epBvaCard = buildEpBvaBatchCard(pageUrl, filterControlsForPage(cardControls, pageUrl), previousHashes, {
          maxControlsPerCard: 5,
          fallbackPageUrl,
        });
        const rawBatch = openFeatures.slice(0, batchLimit);
        const compactActive = useCompact && epBvaCard !== null;
        return {
          project_id: projectId,
          next_feature: compactActive ? compactInventoryFeature(next) : next,
          next_batch: compactActive ? rawBatch.map(compactInventoryFeature) : rawBatch,
          ep_bva_card: epBvaCard,
          remaining: openFeatures.length,
          total_features: inventory.features.length,
          ...entryMeta,
        };
      }
      const allocated = allocateAgentInventoryBatch(projectId, openFeatures, batchLimit, agentKey, {
        claimMore,
      });
      const nextRec = asRecord(allocated.next_feature);
      const pageUrl = readOptionalString(
        nextRec.page_url
        ?? nextRec.url
        ?? nextRec.route
        ?? nextRec.route_pattern
        ?? nextRec.page
        ?? allocated.next_batch[0]?.page_url
        ?? allocated.next_batch[0]?.url
        ?? allocated.next_batch[0]?.route
        ?? allocated.next_batch[0]?.route_pattern
        ?? allocated.next_batch[0]?.page,
      ) ?? fallbackPageUrl;
      const epBvaCard = buildEpBvaBatchCard(pageUrl, filterControlsForPage(cardControls, pageUrl), previousHashes, {
        maxControlsPerCard: 5,
        fallbackPageUrl,
      });
      const compactActive = useCompact && epBvaCard !== null;
      return {
        project_id: projectId,
        next_feature: compactActive ? compactInventoryFeature(allocated.next_feature) : allocated.next_feature,
        next_batch: compactActive ? allocated.next_batch.map(compactInventoryFeature) : allocated.next_batch,
        ep_bva_card: epBvaCard,
        agent_claim: allocated.claimMeta,
        remaining: openFeatures.length,
        unclaimed_remaining: allocated.claimMeta?.unclaimed_remaining ?? 0,
        total_features: inventory.features.length,
        ...entryMeta,
      };
    };

    if (agentKey || hasPreviousHashes) return build();
    const cacheVariant = useCompact ? 'compact' : 'full';
    return metricsCache.reading((cache) =>
      cache ? cache.read(['inventory.next', projectId, batchLimit, cacheVariant], build, { public: true }) : build(),
    );
  });

  app.get('/api/projects/{project_id}/design', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getDesignPlan(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/design/generate',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignGenerate(
        requireProjectId(request.path_params),
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/review',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignReview(
        requireProjectId(request.path_params),
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
        { dshHost: isDshRequest(request) },
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/append',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleDesignAppend(
        requireProjectId(request.path_params),
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.get(
    '/api/projects/{project_id}/coverage/matrix',
    {
      query: {
        summary_only: { type: 'bool', default: false },
        compact_gaps: { type: 'bool', default: false },
        brief: { type: 'bool', default: false },
        compact: { type: 'bool', default: false },
        full: { type: 'bool', default: false },
      },
    },
    ({ request, summary_only: summaryOnly, compact_gaps: compactGaps, brief, compact, full }) => {
      const dshCompact = isDshRequest(request);
      const readParam = (key: string): string =>
        String(request?.query_params?.get?.(key, '') || '').trim();
      return buildProjectCoverage(requireProjectId(request.path_params), {
        session: sessionFrom(request),
        hostSessionId: hostSessionFrom(request),
        summaryOnly: Boolean(summaryOnly),
        compactGaps: Boolean(compactGaps) || dshCompact,
        dshCompact,
        brief: Boolean(brief),
        compact: Boolean(compact),
        full: Boolean(full),
        nodeId: readParam('node_id'),
        route: readParam('route'),
        module: readParam('module'),
        featureId: readParam('feature_id'),
      });
    },
  );

  app.get('/api/projects/{project_id}/execution-tree', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    projects.get(projectId);
    return inventoryMod.buildExecutionTree(projectId);
  });

  app.get('/api/projects/{project_id}/coverage/gaps', ({ request }) =>
    handleCoverageGaps(requireProjectId(request.path_params), request, null),
  );

  app.post(
    '/api/projects/{project_id}/coverage/gaps',
    { body: { required: false, default: {} } },
    ({ request, body }) =>
      handleCoverageGaps(requireProjectId(request.path_params), request, body ?? {}),
  );

  app.post(
    '/api/projects/{project_id}/regression/prepare',
    { body: { required: false, default: {} } },
    ({ request, body }) => handleRegressionPrepare(requireProjectId(request.path_params), body ?? {}),
  );

  app.get('/api/projects/{project_id}/lifecycle', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getLifecycle(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/lifecycle/transition',
    { body: { required: true } },
    ({ request, body }) => {
      const projectId = requireProjectId(request.path_params);
      const reqBody = asRecord(body);
      projects.get(projectId);
      const session = sessionFrom(request, reqBody);
      return testingMod.transitionPhase(projectId, reqBody.phase, {
        taskId: session,
        session,
        reason: reqBody.reason ?? '',
        metadata: reqBody.meta ?? reqBody.metadata ?? null,
      });
    },
  );

  app.get('/api/projects/{project_id}/services', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    projects.get(projectId);
    const services = servicesMod.listServices(projectId);
    const graph = servicesMod.buildDependencyMap(services);
    return { project_id: projectId, services, dependency_map: graph };
  });

  app.post(
    '/api/projects/{project_id}/services/impact',
    { body: { required: false, default: {} } },
    ({ request, body }) => {
      const projectId = requireProjectId(request.path_params);
      const reqBody = asRecord(body);
      projects.get(projectId);
      const services = Array.isArray(reqBody.services)
        ? reqBody.services
        : servicesMod.listServices(projectId);
      return servicesMod.computeCrossServiceImpact(services, reqBody.changes ?? reqBody);
    },
  );

  app.post(
    '/api/projects/{project_id}/sources/reconcile',
    { body: { required: false, default: {} } },
    ({ request, body }) => {
      const projectId = requireProjectId(request.path_params);
      const reqBody = asRecord(body);
      projects.get(projectId);
      const inventory = inventoryMod.getInventory(projectId);
      const reconciled = sourcesMod.reconcileSources({
        dom: reqBody.dom ?? inventory,
        routes: reqBody.routes ?? [],
        schemas: reqBody.schemas ?? [],
        openapi: reqBody.openapi ?? null,
        requirement: reqBody.requirement ?? reqBody.requirements ?? readRequirementRecords(projectId) ?? [],
        gitDiff: reqBody.git_diff ?? null,
      } as Parameters<typeof sourcesMod.reconcileSources>[0]);
      try {
        atomicWrite(join(projects.path(projectId), 'analysis', 'reconcile.json'), `${JSON.stringify(reconciled, null, 2)}\n`);
      } catch {
        // Persistence is best-effort when project folder is virtual in isolated tests.
      }
      return reconciled;
    },
  );

  app.get('/api/projects/{project_id}/exploration/checkpoint', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    projects.get(projectId);
    return {
      project_id: projectId,
      checkpoint: explorationMod.loadExplorationCheckpoint({
        projectId,
        sessionId: sessionFrom(request),
      }),
    };
  });

  app.post(
    '/api/projects/{project_id}/exploration/safety-check',
    { body: { required: true } },
    ({ request, body }) => {
      const projectId = requireProjectId(request.path_params);
      const reqBody = asRecord(body);
      projects.get(projectId);
      return explorationMod.classifyActionSafety(reqBody.action ?? reqBody, reqBody.options ?? {});
    },
  );
}
