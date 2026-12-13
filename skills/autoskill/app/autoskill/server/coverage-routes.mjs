// Coverage-driven HTTP routes: inventory, deterministic design, 8-metric coverage matrix/gaps,
// 9-state lifecycle state machine, SQLite-persisted design.append with idempotency, and regression endpoints.
import * as browserDraft from '../browser-draft.mjs';
import * as coverageEngine from '../coverage/index.mjs';
import * as database from '../database.mjs';
import * as designEngine from '../design/index.mjs';
import * as explorationMod from '../exploration/index.mjs';
import * as fileChanges from '../file-changes.mjs';
import { isRecord } from '../files.mjs';
import * as inventoryMod from '../inventory/index.mjs';
import * as metricsCache from './metrics-cache.mjs';
import * as planMod from '../plan.mjs';
import { readRequirementRecords } from '../project-files.mjs';
import * as projects from '../projects.mjs';
import * as regressionMod from '../regression/index.mjs';
import * as servicesMod from '../services/index.mjs';
import * as sourcesMod from '../sources/index.mjs';
import * as testScope from '../test-scope.mjs';
import * as testingMod from '../testing/index.mjs';

function decodeIdentityHeader(request, name) {
  if (!request?.headers || typeof request.headers.get !== 'function') return '';
  const b64 = request.headers.get(`${name}-b64`, '');
  if (b64) {
    try {
      const decoded = Buffer.from(b64, 'base64url').toString('utf8').trim();
      if (decoded) return decoded;
    } catch {
      // Fall back to plain header below.
    }
  }
  return String(request.headers.get(name, '') || '').trim();
}

function sessionFrom(request, body = null) {
  const rec = isRecord(body) ? body : {};
  const fromBody =
    rec.task_id || rec.taskId || rec.task_session_id || rec.session_id || rec.session || rec.host_session_id || '';
  const fromQuery =
    request?.query_params?.get('task_id', '') || request?.query_params?.get('session', '') || '';
  const fromHeader =
    decodeIdentityHeader(request, 'x-autoskill-session')
    || decodeIdentityHeader(request, 'x-autoskill-host-session');
  return String(fromBody || fromQuery || fromHeader || 'default').trim() || 'default';
}

function hostSessionFrom(request, body = null) {
  const rec = isRecord(body) ? body : {};
  return (
    String(rec.host_session_id || decodeIdentityHeader(request, 'x-autoskill-host-session') || '').trim()
  );
}

function latestExecutionsForProject(projectId) {
  const resultRows = database.rows(
    `SELECT r.case_id, r.status, r.reason, r.actual, r.detail, r.run_id, r.started_at
     FROM results r
     INNER JOIN (
       SELECT case_id, MAX(id) AS max_id FROM results WHERE project_id = ? AND prerequisite = 0 GROUP BY case_id
     ) latest ON latest.max_id = r.id
     WHERE r.project_id = ?`,
    [projectId, projectId],
  );
  return resultRows.map((row) => {
    let detail = {};
    try {
      detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : (row.detail ?? {});
    } catch {
      detail = {};
    }
    const assertionsTotal = Number(detail?.assertions_total);
    const assertionVerified = Boolean(
      assertionsTotal > 0 && detail?.assertions_passed === assertionsTotal,
    );
    const coldReplay = detail?.cold_replay === true;
    return {
      case_id: row.case_id,
      status: row.status,
      reason: row.reason,
      actual: row.actual,
      run_id: row.run_id,
      started_at: row.started_at,
      assertion_verified: assertionVerified,
      cold_replay: coldReplay,
      replay: coldReplay,
      detail,
    };
  });
}

function resolveCoverageDesign(projectId, session, inventory, projectCases) {
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
  const generated = designEngine.generateDeterministicScenarios(inventory, {
    existingCases: projectCases,
  });
  const scenarios =
    persisted.scenarios.length > 0 ? persisted.scenarios : (generated.scenarios ?? []);
  const mergedCases =
    projectCases.length > 0
      ? projectCases
      : persisted.cases.length > 0
        ? persisted.cases
        : [];
  return { persisted, scenarios, mergedCases };
}

function computeProjectCoverage(projectId, { session = 'default', hostSessionId = '' } = {}) {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const projectCases = projects.cases(projectId, { activeOnly: true });
  const executions = latestExecutionsForProject(projectId);
  const scopedKey = hostSessionId || (session && session !== 'default')
    ? testScope.taskKey(projectId, hostSessionId, session === 'default' ? '' : session)
    : projectId;
  const scope = testScope.readScope(scopedKey) ?? testScope.readScope(projectId) ?? null;
  const requirements = readRequirementRecords(projectId) ?? [];
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session });
  const { scenarios, mergedCases } = resolveCoverageDesign(
    projectId,
    session,
    inventory,
    projectCases,
  );

  const evaluation = coverageEngine.evaluateCoverageEngine({
    inventory,
    scope,
    design: { scenarios, cases: mergedCases },
    requirements,
    cases: mergedCases,
    executions,
  });

  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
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

function buildProjectCoverage(projectId, { session = 'default', hostSessionId = '', summaryOnly = false } = {}) {
  const full = metricsCache.reading((cache) => {
    if (!cache) return computeProjectCoverage(projectId, { session, hostSessionId });
    const revRow = database.one('SELECT revision FROM state_revision WHERE id=1');
    const version = [revRow?.revision ?? 0, fileChanges.fileStamp(database.databasePath())];
    return cache.read(
      ['coverage.matrix', version, projectId, session, hostSessionId],
      () => computeProjectCoverage(projectId, { session, hostSessionId }),
      { public: true },
    );
  });
  if (!summaryOnly) return full;
  const { matrix: _m, gaps: _g, ...rest } = full;
  return rest;
}

export function handleInventoryScan(projectId, body) {
  projects.get(projectId);
  const payload =
    body?.discovery && typeof body.discovery === 'object' ? body.discovery : (body ?? {});
  const ingested = inventoryMod.ingestDiscovery(projectId, payload, {
    url: body?.url ?? payload?.url ?? '',
    title: body?.title ?? payload?.title ?? '',
    module: body?.module ?? payload?.module ?? '',
    source: body?.source ?? 'dom',
  });
  const inventory = inventoryMod.getInventory(projectId, { includeTransitions: true });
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

export function handleDesignGenerate(projectId, body, session) {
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
  const validation = designEngine.validateDesign(generated.scenarios ?? [], {
    inventory,
    cases: existingCases,
  });
  const lifecycle = testingMod.getLifecycle(projectId, { taskId: session, session });
  return {
    project_id: projectId,
    task_id: lifecycle.task_id,
    lifecycle_phase: lifecycle.phase,
    scenarios: generated.scenarios ?? [],
    summary: generated.summary ?? { total: (generated.scenarios ?? []).length },
    validation,
  };
}

function syncPersistedDesignArtifacts(projectId, session, hostSessionId = '') {
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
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

function synthesizeCasesFromScenarios(scenarios) {
  return (Array.isArray(scenarios) ? scenarios : []).map((sc, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const sid = String(sc?.scenario_id ?? sc?.id ?? `S-${num}`).trim();
    const fid = String(sc?.feature_id ?? `F-${num}`).trim();
    const title = String(sc?.title ?? sc?.name ?? sid).trim();
    return {
      case_id: `TC-${num}`,
      feature_id: fid,
      scenario_id: sid,
      module: String(sc?.module || '默认模块').trim(),
      title,
      preconditions: String(sc?.preconditions || '已登录并进入目标模块').trim(),
      steps: Array.isArray(sc?.steps) && sc.steps.length ? sc.steps : [title],
      expected: sc?.expected ? (Array.isArray(sc.expected) ? sc.expected : [String(sc.expected)]) : [`${title} 符合业务预期`],
    };
  });
}

function resolveDesignGateReady(validationPassed, coverage, inventory, body, hasDesignContent) {
  if (!validationPassed) return false;
  if (body?.require_inventory === false) return true;
  const emptyInventory = inventory.features.length === 0 && inventory.controls.length === 0;
  if (emptyInventory && hasDesignContent) return true;
  return coverage.design_gate?.passed !== false;
}

export function handleDesignReview(projectId, body, session, hostSessionId = '') {
  projects.get(projectId);
  const inventory = inventoryMod.getInventory(projectId);
  const existingCases = projects.cases(projectId, { activeOnly: true });
  const persisted = testingMod.getDesignPlan(projectId, { taskId: session, session });
  const scenarios = Array.isArray(body?.scenarios)
    ? body.scenarios
    : persisted.scenarios.length > 0
      ? persisted.scenarios
      : (designEngine.generateDeterministicScenarios(inventory, { existingCases }).scenarios ?? []);
  const casesForValidation = Array.isArray(body?.cases) && body.cases.length > 0
    ? body.cases
    : persisted.cases.length > 0
      ? persisted.cases
      : existingCases;

  const validation = designEngine.validateDesign(scenarios, {
    inventory,
    controls: inventory.controls,
    cases: casesForValidation,
  });
  const coverage = buildProjectCoverage(projectId, { session, hostSessionId });
  const validationPassed = (validation?.ok ?? validation?.valid) === true;
  const hasDesignContent = scenarios.length > 0 || casesForValidation.length > 0;
  const ready = resolveDesignGateReady(validationPassed, coverage, inventory, body, hasDesignContent);

  let freeze = null;
  if ((body?.freeze === true || body?.approved === true) && ready) {
    const hasExplicitCases = Array.isArray(body?.cases) && body.cases.length > 0;
    const hasExplicitScenarios = Array.isArray(body?.scenarios) && body.scenarios.length > 0;
    const needsSynthesizedCases = !hasExplicitCases && persisted.cases.length === 0 && scenarios.length > 0;
    freeze = testingMod.freezeDesignPlan(
      projectId,
      {
        ...(Array.isArray(body?.features) && body.features.length > 0 ? { features: body.features } : {}),
        ...(hasExplicitScenarios || (persisted.scenarios.length === 0 && needsSynthesizedCases) ? { scenarios } : {}),
        ...(hasExplicitCases
          ? { cases: body.cases }
          : needsSynthesizedCases
            ? { cases: synthesizeCasesFromScenarios(scenarios) }
            : {}),
        designVersion: body?.design_version ?? null,
      },
      { taskId: session, session },
    );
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
    browserDraft.clearProjectDrafts(projectId, { session: hostSessionId || session });
  }

  return {
    project_id: projectId,
    task_id: session,
    ready,
    approved: ready,
    validation,
    design_gate: coverage.design_gate,
    metrics: coverage.metrics,
    gaps: coverage.gaps,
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
}

export function handleDesignAppend(projectId, body, session, hostSessionId = '') {
  projects.get(projectId);
  const appended = testingMod.appendDesignPlan(projectId, body ?? {}, {
    taskId: session,
    session,
  });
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
    return metricsCache.reading((cache) => {
      const build = () => {
        projects.get(projectId);
        const inventory = inventoryMod.getInventory(projectId);
        const graph = inventoryMod.getStateGraph(projectId);
        return { project_id: projectId, ...inventory, state_graph: graph };
      };
      return cache ? cache.read(['inventory', projectId], build, { public: true }) : build();
    });
  });

  app.post(
    '/api/projects/{project_id}/inventory/scan',
    { body: { required: false } },
    ({ request, body }) => handleInventoryScan(request.path_params.project_id, body ?? {}),
  );

  app.get('/api/projects/{project_id}/inventory/next', ({ request }) => {
    const projectId = request.path_params.project_id;
    return metricsCache.reading((cache) => {
      const build = () => {
        projects.get(projectId);
        const next = inventoryMod.nextPendingFeature(projectId);
        const inventory = inventoryMod.getInventory(projectId);
        return {
          project_id: projectId,
          next_feature: next,
          remaining: inventory.features.filter(
            (f) => f.status !== 'verified' && f.status !== 'out_of_scope',
          ).length,
          total_features: inventory.features.length,
        };
      };
      return cache ? cache.read(['inventory.next', projectId], build, { public: true }) : build();
    });
  });

  app.get('/api/projects/{project_id}/design', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getDesignPlan(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/design/generate',
    { body: { required: false } },
    ({ request, body }) =>
      handleDesignGenerate(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/review',
    { body: { required: false } },
    ({ request, body }) =>
      handleDesignReview(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.post(
    '/api/projects/{project_id}/design/append',
    { body: { required: false } },
    ({ request, body }) =>
      handleDesignAppend(
        request.path_params.project_id,
        body ?? {},
        sessionFrom(request, body),
        hostSessionFrom(request, body),
      ),
  );

  app.get('/api/projects/{project_id}/coverage/matrix', {
    query: { summary_only: { type: 'bool', default: false } },
  }, ({ request, summary_only: summaryOnly }) =>
    buildProjectCoverage(request.path_params.project_id, {
      session: sessionFrom(request),
      hostSessionId: hostSessionFrom(request),
      summaryOnly,
    }),
  );

  app.get('/api/projects/{project_id}/coverage/gaps', ({ request }) => {
    const cov = buildProjectCoverage(request.path_params.project_id, {
      session: sessionFrom(request),
      hostSessionId: hostSessionFrom(request),
    });
    return {
      project_id: cov.project_id,
      task_id: cov.task_id,
      lifecycle_phase: cov.lifecycle_phase,
      gaps: cov.gaps,
      metrics: cov.metrics,
      completion_gate: cov.completion_gate,
    };
  });

  app.post(
    '/api/projects/{project_id}/regression/prepare',
    { body: { required: false } },
    ({ request, body }) => handleRegressionPrepare(request.path_params.project_id, body ?? {}),
  );

  app.get('/api/projects/{project_id}/lifecycle', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const session = sessionFrom(request);
    return testingMod.getLifecycle(projectId, { taskId: session, session });
  });

  app.post(
    '/api/projects/{project_id}/lifecycle/transition',
    { body: { required: true } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      const session = sessionFrom(request, body);
      return testingMod.transitionPhase(projectId, body.phase, {
        taskId: session,
        session,
        reason: body.reason ?? '',
        metadata: body.meta ?? body.metadata ?? null,
      });
    },
  );

  app.get('/api/projects/{project_id}/services', ({ request }) => {
    const projectId = request.path_params.project_id;
    projects.get(projectId);
    const services = servicesMod.listServices(projectId);
    const graph = servicesMod.buildDependencyMap(services);
    return { project_id: projectId, services, dependency_map: graph };
  });

  app.post(
    '/api/projects/{project_id}/services/impact',
    { body: { required: false } },
    ({ request, body }) => {
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      const services = Array.isArray(body?.services)
        ? body.services
        : servicesMod.listServices(projectId);
      return servicesMod.computeCrossServiceImpact(services, body?.changes ?? body ?? {});
    },
  );

  app.post(
    '/api/projects/{project_id}/sources/reconcile',
    { body: { required: false } },
    ({ request, body }) => {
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
    },
  );

  app.get('/api/projects/{project_id}/exploration/checkpoint', ({ request }) => {
    const projectId = request.path_params.project_id;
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
      const projectId = request.path_params.project_id;
      projects.get(projectId);
      return explorationMod.classifyActionSafety(body.action ?? body, body.options ?? {});
    },
  );
}
