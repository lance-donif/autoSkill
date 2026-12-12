// Coverage-driven HTTP routes: inventory, deterministic design, 8-metric coverage matrix/gaps,
// lifecycle state machine, incremental regression scheduling, and microservice impact endpoints.
import * as coverageEngine from '../coverage/index.mjs';
import * as database from '../database.mjs';
import * as designEngine from '../design/index.mjs';
import * as explorationMod from '../exploration/index.mjs';
import * as sourcesMod from '../sources/index.mjs';
import * as inventoryMod from '../inventory/index.mjs';
import * as planMod from '../plan.mjs';
import { readRequirementRecords } from '../project-files.mjs';
import * as projects from '../projects.mjs';
import * as regressionMod from '../regression/index.mjs';
import * as servicesMod from '../services/index.mjs';
import * as testScope from '../test-scope.mjs';
import * as testingMod from '../testing/index.mjs';

function sessionFrom(request, body = null) {
  const fromBody = body && typeof body === 'object' ? (body.session_id || body.task_session_id || body.session) : '';
  return String(fromBody || request.query_params.get('session', '') || 'default').trim() || 'default';
}

function latestExecutionsForProject(projectId) {
  const resultRows = database.rows(
    `SELECT r.case_id, r.status, r.reason, r.actual, r.detail, r.run_id, r.started_at
     FROM results r
     INNER JOIN (
       SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? GROUP BY case_id
     ) latest ON latest.max_id = r.id
     WHERE r.project_id = ?`,
    [projectId, projectId],
  );
  return resultRows.map((row) => {
    let detail = {};
    try { detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {}); } catch { detail = {}; }
    return {
      case_id: row.case_id,
      status: row.status,
      reason: row.reason,
      actual: row.actual,
      run_id: row.run_id,
      started_at: row.started_at,
      assertion_verified: Boolean(detail?.assertions_passed || detail?.business_status === 'Pass' || row.status === 'Pass'),
      replay: detail?.cold_replay ?? (row.status === 'Pass' ? 'passed' : String(row.status || '').toLowerCase()),
      detail,
    };
  });
}

function buildProjectCoverage(projectId, { session = 'default' } = {}) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const projectCases = projects.cases(projectId, { activeOnly: true });
  const executions = latestExecutionsForProject(projectId);
  const scope = testScope.readScope(projectId) ?? null;
  const requirements = readRequirementRecords(projectId) ?? [];
  const lifecycle = testingMod.getLifecycle(projectId, session);
  const designScenarios = designEngine.generateDeterministicScenarios(inventory, { existingCases: projectCases });

  const evaluation = coverageEngine.evaluateCoverageEngine({
    inventory,
    scope,
    design: { scenarios: designScenarios.scenarios ?? [], cases: projectCases },
    requirements,
    cases: projectCases,
    executions,
  });

  return {
    project_id: projectId,
    lifecycle_phase: lifecycle.phase,
    design_version: lifecycle.design_version ?? null,
    design_hash: lifecycle.design_hash ?? null,
    metrics: evaluation.metrics,
    summary: evaluation.summary ?? evaluation.metrics,
    matrix: evaluation.matrix,
    gaps: evaluation.gaps,
    pass_rate: evaluation.pass_rate ?? null,
    blocked: evaluation.blocked ?? null,
    unverified: evaluation.unverified ?? null,
    unknown_scope: evaluation.unknown_scope ?? null,
    design_gate: evaluation.gates?.design ?? null,
    completion_gate: evaluation.gates?.completion ?? null,
    unknown_constraints: evaluation.obligations?.unknownConstraints ?? [],
  };
}

function handleInventoryScan(projectId, body) {
  projects.get(projectId);
  const payload = body?.discovery && typeof body.discovery === 'object' ? body.discovery : (body ?? {});
  const ingested = inventoryMod.ingestDiscovery(projectId, payload, {
    url: body?.url ?? payload?.url ?? '',
    title: body?.title ?? payload?.title ?? '',
    module: body?.module ?? payload?.module ?? '',
    source: body?.source ?? 'dom',
  });
  const inventory = inventoryMod.getInventory(projectId);
  return {
    project_id: projectId,
    revision_id: ingested?.revision_id ?? null,
    ingested,
    summary: {
      pages: inventory.pages.length,
      features: inventory.features.length,
      controls: inventory.controls.length,
      transitions: (inventory.transitions ?? []).length,
    },
  };
}

function handleDesignGenerate(projectId, body, session) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true });
  const sourceInput = body?.inventory ?? body?.controls ?? inventory;
  const generated = designEngine.generateDeterministicScenarios(sourceInput, {
    existingCases,
    rules: body?.rules ?? [],
    states: body?.states ?? [],
    parameters: body?.parameters ?? [],
  });
  const validation = designEngine.validateDesign(generated.scenarios ?? [], { inventory, cases: existingCases });
  const lifecycle = testingMod.getLifecycle(projectId, session);
  return {
    project_id: projectId,
    lifecycle_phase: lifecycle.phase,
    scenarios: generated.scenarios ?? [],
    summary: generated.summary ?? { total: (generated.scenarios ?? []).length },
    validation,
  };
}

function handleDesignReview(projectId, body, session) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true });
  const scenarios = Array.isArray(body?.scenarios)
    ? body.scenarios
    : (designEngine.generateDeterministicScenarios(inventory, { existingCases }).scenarios ?? []);
  const validation = designEngine.validateDesign(scenarios, { inventory, cases: existingCases });
  const coverage = buildProjectCoverage(projectId, { session });
  const ready = Boolean(validation?.valid !== false && coverage.design_gate?.passed !== false);
  let freeze = null;
  if (body?.freeze === true && ready) {
    const hash = planMod.computeDesignHash({ scenarios, project_id: projectId });
    freeze = testingMod.bindDesignFreeze(projectId, { session,
      designVersion: body?.design_version ?? 1,
      designHash: hash,
    });
  }
  return {
    project_id: projectId,
    ready,
    validation,
    design_gate: coverage.design_gate,
    metrics: coverage.metrics,
    gaps: coverage.gaps,
    freeze,
  };
}

function handleDesignAppend(projectId, body, session) {
  projects.get(projectId);
  const cases = Array.isArray(body?.cases) ? body.cases : (Array.isArray(body?.scenarios) ? body.scenarios : []);
  if (!cases.length) {
    return { project_id: projectId, appended: 0, design_version: null, design_hash: null };
  }
  const hash = planMod.computeDesignHash({ project_id: projectId, cases });
  const lifecycle = testingMod.getLifecycle(projectId, session);
  return {
    project_id: projectId,
    appended: cases.length,
    lifecycle_phase: lifecycle.phase,
    design_version: (lifecycle.design_version ?? 0) + 1,
    design_hash: hash,
  };
}

function handleRegressionPrepare(projectId, body) {
  projects.get(projectId);
  const projectCases = projects.cases(projectId, { activeOnly: true });
  const executions = latestExecutionsForProject(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const impact = regressionMod.analyzeImpact({
    changedFiles: body?.changed_files ?? [],
    changedRoutes: body?.changed_routes ?? [],
    changedFeatures: body?.changed_features ?? [],
    changedServices: body?.changed_services ?? [],
    cases: projectCases,
  });
  const invalidation = regressionMod.detectInvalidatedCases(projectCases, {
    inventory,
    diff: body?.inventory_diff ?? null,
    changedFeatures: body?.changed_features ?? [],
  });
  const matched = regressionMod.matchImpactedCases(projectCases, impact, { invalidation });
  const schedule = regressionMod.scheduleRegression({
    cases: projectCases,
    history: executions,
    impact,
    matchedCases: matched,
    invalidation,
  });
  return {
    project_id: projectId,
    impact,
    invalidation,
    schedule,
  };
}

export function register(app) {
  app.get('/api/projects/{project_id}/inventory', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const inventory = inventoryMod.getInventory(projectId);
    const graph = inventoryMod.getStateGraph(projectId);
    return { project_id: projectId, ...inventory, state_graph: graph };
  });

  app.post('/api/projects/{project_id}/inventory/scan', { body: { required: false } }, ({ request, body }) => {
    return handleInventoryScan(request.path_params.project_id, body ?? {});
  });

  app.get('/api/projects/{project_id}/inventory/next', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const next = inventoryMod.nextPendingFeature(projectId);
    const inventory = inventoryMod.getInventory(projectId);
    return {
      project_id: projectId,
      next_feature: next,
      remaining: inventory.features.filter((f) => f.status !== 'verified' && f.status !== 'out_of_scope').length,
      total_features: inventory.features.length,
    };
  });

  app.post('/api/projects/{project_id}/design/generate', { body: { required: false } }, ({ request, body }) => {
    return handleDesignGenerate(request.path_params.project_id, body ?? {}, sessionFrom(request, body));
  });

  app.post('/api/projects/{project_id}/design/review', { body: { required: false } }, ({ request, body }) => {
    return handleDesignReview(request.path_params.project_id, body ?? {}, sessionFrom(request, body));
  });

  app.post('/api/projects/{project_id}/design/append', { body: { required: false } }, ({ request, body }) => {
    return handleDesignAppend(request.path_params.project_id, body ?? {}, sessionFrom(request, body));
  });

  app.get('/api/projects/{project_id}/coverage/matrix', ({ request }) => {
    return buildProjectCoverage(request.path_params.project_id, { session: sessionFrom(request) });
  });

  app.get('/api/projects/{project_id}/coverage/gaps', ({ request }) => {
    const cov = buildProjectCoverage(request.path_params.project_id, { session: sessionFrom(request) });
    return {
      project_id: cov.project_id,
      lifecycle_phase: cov.lifecycle_phase,
      gaps: cov.gaps,
      metrics: cov.metrics,
      completion_gate: cov.completion_gate,
    };
  });

  app.post('/api/projects/{project_id}/regression/prepare', { body: { required: false } }, ({ request, body }) => {
    return handleRegressionPrepare(request.path_params.project_id, body ?? {});
  });

  app.get('/api/projects/{project_id}/lifecycle', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    return testingMod.getLifecycle(projectId, sessionFrom(request));
  });

  app.post('/api/projects/{project_id}/lifecycle/transition', { body: { required: true } }, ({ request, body }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    return testingMod.transitionPhase(projectId, body.phase, { session: sessionFrom(request, body), ...(body.meta ?? {}) });
  });

  app.get('/api/projects/{project_id}/services', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const services = servicesMod.listServices(projectId);
    const graph = servicesMod.buildDependencyMap(services);
    return { project_id: projectId, services, dependency_map: graph };
  });

  app.post('/api/projects/{project_id}/services/impact', { body: { required: false } }, ({ request, body }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const services = Array.isArray(body?.services) ? body.services : servicesMod.listServices(projectId);
    return servicesMod.computeCrossServiceImpact(services, body?.changes ?? body ?? {});
  });

  app.post('/api/projects/{project_id}/sources/reconcile', { body: { required: false } }, ({ request, body }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const inventory = inventoryMod.getInventory(projectId);
    return sourcesMod.reconcileSources({
      dom: body?.dom ?? inventory,
      routes: body?.routes ?? [],
      schemas: body?.schemas ?? [],
      openapi: body?.openapi ?? null,
      requirements: body?.requirements ?? readRequirementRecords(projectId) ?? [],
      gitDiff: body?.git_diff ?? null,
    });
  });

  app.get('/api/projects/{project_id}/exploration/checkpoint', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    return {
      project_id: projectId,
      checkpoint: explorationMod.loadExplorationCheckpoint({ projectId, sessionId: sessionFrom(request) }),
    };
  });

  app.post('/api/projects/{project_id}/exploration/safety-check', { body: { required: true } }, ({ request, body }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    return explorationMod.classifyActionSafety(body.action ?? body, body.options ?? {});
  });
}
