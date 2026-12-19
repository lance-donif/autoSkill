// Coverage-driven HTTP routes: inventory, deterministic design, 8-metric coverage matrix/gaps,
// 9-state lifecycle state machine, SQLite-persisted design.append with idempotency, and regression endpoints.
import * as explorationMod from '../exploration/index.mts';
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
import { buildProjectCoverage } from './coverage-routes-matrix.mts';
import { handleRegressionPrepare } from './coverage-routes-regression.mts';
import {
  agentClaimKeyFrom,
  asRecord,
  buildKnowledgeEnvelope,
  hostSessionFrom,
  isDshRequest,
  sessionFrom,
  type CoverageRouteApp,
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

  app.get('/api/projects/{project_id}/inventory/next', ({ request }) => {
    const projectId = requireProjectId(request.path_params);
    const rawLimit = Number.parseInt(request?.query_params?.get?.('limit', '') || '20', 10);
    const batchLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 30) : 20;
    const agentKey = agentClaimKeyFrom(request);
    const rawClaimMore = String(request?.query_params?.get?.('claim_more', '') || '')
      .trim()
      .toLowerCase();
    const claimMore = rawClaimMore === '1' || rawClaimMore === 'true';

    const build = (): JsonRecord => {
      projects.get(projectId);
      const inventory = inventoryMod.getInventory(projectId) as InventoryWithFeatures;
      const ledger = inventoryMod.getProjectEntryLedger(projectId) as unknown as EntryLedger;
      const openFeatures = inventory.features.filter(
        (f) => f.status !== 'verified' && f.status !== 'out_of_scope',
      );
      const entryMeta = {
        total_entries: ledger.total,
        scanned_entries: ledger.scanned_count,
        unscanned_entries: ledger.unscanned_count,
        next_unscanned_urls: ledger.unscanned_urls.slice(0, batchLimit),
      };
      if (!agentKey) {
        const next = inventoryMod.nextPendingFeature(projectId);
        return {
          project_id: projectId,
          next_feature: next,
          next_batch: openFeatures.slice(0, batchLimit),
          remaining: openFeatures.length,
          total_features: inventory.features.length,
          ...entryMeta,
        };
      }
      const allocated = allocateAgentInventoryBatch(projectId, openFeatures, batchLimit, agentKey, {
        claimMore,
      });
      return {
        project_id: projectId,
        next_feature: allocated.next_feature,
        next_batch: allocated.next_batch,
        agent_claim: allocated.claimMeta,
        remaining: openFeatures.length,
        unclaimed_remaining: allocated.claimMeta?.unclaimed_remaining ?? 0,
        total_features: inventory.features.length,
        ...entryMeta,
      };
    };

    if (agentKey) return build();
    return metricsCache.reading((cache) =>
      cache ? cache.read(['inventory.next', projectId, batchLimit], build, { public: true }) : build(),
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
      return buildProjectCoverage(requireProjectId(request.path_params), {
        session: sessionFrom(request),
        hostSessionId: hostSessionFrom(request),
        summaryOnly: Boolean(summaryOnly),
        compactGaps: Boolean(compactGaps) || dshCompact,
        dshCompact,
        brief: Boolean(brief),
        compact: Boolean(compact),
        full: Boolean(full),
      });
    },
  );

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
      return sourcesMod.reconcileSources({
        dom: reqBody.dom ?? inventory,
        routes: reqBody.routes ?? [],
        schemas: reqBody.schemas ?? [],
        openapi: reqBody.openapi ?? null,
        requirements: reqBody.requirements ?? readRequirementRecords(projectId) ?? [],
        gitDiff: reqBody.git_diff ?? null,
      } as Parameters<typeof sourcesMod.reconcileSources>[0]);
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
