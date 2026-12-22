// Regression impact analysis, invalidation detection, scheduling, and regression hint attachment.
import { textOrEmpty } from '../core/text.mts';
import * as candidatePublication from '../candidate-publication.mts';
import * as inventoryMod from '../inventory/index.mts';
import * as knowledgeMod from '../knowledge.mts';
import * as projects from '../projects.mts';
import * as regressionMod from '../regression/index.mts';
import {
  asRecord,
  buildKnowledgeEnvelope,
  latestExecutionsForProject,
  type JsonRecord,
} from './coverage-routes-shared.mts';

interface RegressionHint {
  key?: unknown;
  replay_mode?: unknown;
  route?: string;
  feature?: string;
  status?: unknown;
  summary?: unknown;
  verified_at?: unknown;
  case_ids?: string[];
}

interface ScheduleItem extends JsonRecord {
  case_id?: unknown;
  regression_hint?: {
    key: unknown;
    replay_mode: unknown;
    route: string | undefined;
    status: unknown;
    summary: unknown;
    verified_at: unknown;
  };
}

interface RegressionSchedule extends JsonRecord {
  queue?: ScheduleItem[];
}

function loadRegressionHintsForPrepare(
  projectId: string,
  body: JsonRecord,
  schedule: RegressionSchedule,
): RegressionHint[] {
  try {
    const allHints = knowledgeMod.queryRegressionHints(projectId, {}) as RegressionHint[];
    if (!allHints.length) return [];
    const changedRoutes = new Set(
      (Array.isArray(body.changed_routes) ? body.changed_routes : [])
        .map((r) => String(r || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const changedFeatures = new Set(
      (Array.isArray(body.changed_features) ? body.changed_features : [])
        .map((f) => String(f || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const queue = Array.isArray(schedule.queue) ? schedule.queue : [];
    const scheduledIds = new Set(
      queue.map((item) => String(item.case_id || '').trim()).filter(Boolean),
    );
    const hintByCase = new Map<string, RegressionHint>();
    for (const h of allHints) {
      for (const cid of Array.isArray(h.case_ids) ? h.case_ids : []) {
        if (cid && !hintByCase.has(cid)) hintByCase.set(cid, h);
      }
    }
    for (const item of queue) {
      const matched = hintByCase.get(textOrEmpty(item.case_id));
      if (matched) {
        item.regression_hint = {
          key: matched.key,
          replay_mode: matched.replay_mode,
          route: matched.route,
          status: matched.status,
          summary: matched.summary,
          verified_at: matched.verified_at,
        };
      }
    }
    if (changedRoutes.size === 0 && changedFeatures.size === 0) return allHints;
    const filtered = allHints.filter(
      (h) =>
        (Boolean(h.route) && changedRoutes.has(String(h.route).toLowerCase()))
        || (Boolean(h.feature) && changedFeatures.has(String(h.feature).toLowerCase()))
        || (Array.isArray(h.case_ids) && h.case_ids.some((cid) => scheduledIds.has(cid))),
    );
    return filtered.length > 0 ? filtered : allHints;
  } catch {
    return [];
  }
}

const analyzeImpactStrict = regressionMod.analyzeImpact as unknown as (
  input: JsonRecord,
) => unknown;
const detectInvalidatedCasesStrict = regressionMod.detectInvalidatedCases as unknown as (
  cases: JsonRecord[],
  opts: JsonRecord,
) => unknown;
const matchImpactedCasesStrict = regressionMod.matchImpactedCases as unknown as (
  cases: JsonRecord[],
  impact: unknown,
  opts: JsonRecord,
) => unknown;
const scheduleRegressionStrict = regressionMod.scheduleRegression as unknown as (
  input: JsonRecord,
) => RegressionSchedule;

export function handleRegressionPrepare(projectId: string, body: unknown = {}): JsonRecord {
  const reqBody = asRecord(body);
  projects.get(projectId);
  const activeCases = projects.cases(projectId, { activeOnly: true }) as JsonRecord[];
  const defectCandidates = candidatePublication.retestableDefectCandidates(projectId) as JsonRecord[];
  const projectCases = [...activeCases, ...defectCandidates];
  const rawExecutions = latestExecutionsForProject(projectId);
  const execIds = new Set(rawExecutions.map((e) => e.case_id));
  const executions = [
    ...rawExecutions,
    ...defectCandidates
      .filter((c) => !execIds.has(textOrEmpty(c.id)))
      .map((c) => {
        const ext = asRecord(c.extensions);
        const dev = asRecord(ext.requirement_deviation);
        return {
          case_id: textOrEmpty(c.id),
          status: 'Fail',
          reason: dev.flagged === true ? 'requirement_deviation' : 'recorded_defect',
        };
      }),
  ];
  const inventory = inventoryMod.getInventory(projectId);
  const stateGraph = inventoryMod.getStateGraph(projectId);
  const impact = analyzeImpactStrict({
    changedFiles: Array.isArray(reqBody.changed_files) ? reqBody.changed_files : [],
    changedRoutes: Array.isArray(reqBody.changed_routes) ? reqBody.changed_routes : [],
    changedFeatures: Array.isArray(reqBody.changed_features) ? reqBody.changed_features : [],
    changedServices: Array.isArray(reqBody.changed_services) ? reqBody.changed_services : [],
    changedStates: Array.isArray(reqBody.changed_states) ? reqBody.changed_states : [],
    stateGraph,
    cases: projectCases,
  });
  const invalidation = detectInvalidatedCasesStrict(projectCases, {
    inventory,
    diff: reqBody.inventory_diff ?? null,
    changedFeatures: Array.isArray(reqBody.changed_features) ? reqBody.changed_features : [],
  });
  const matched = matchImpactedCasesStrict(projectCases, impact, { invalidation });
  const schedule = scheduleRegressionStrict({
    cases: projectCases,
    history: executions,
    impact,
    matchedCases: matched,
    invalidation,
  });
  const regressionHints = loadRegressionHintsForPrepare(projectId, reqBody, schedule);
  const knowledgeEnvelope = buildKnowledgeEnvelope(projectId, {
    route: Array.isArray(reqBody.changed_routes) ? String(reqBody.changed_routes[0] || '') : '',
  });
  return {
    project_id: projectId,
    impact,
    invalidation,
    schedule,
    regression_hints: regressionHints,
    ...knowledgeEnvelope,
  };
}
