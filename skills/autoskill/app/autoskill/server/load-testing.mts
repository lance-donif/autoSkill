// Dashboard routes for load/stress runs over saved HTTP cases and retained load history.
import * as database from '../database.mts';
import * as loadTesting from '../load-testing.mts';
import * as projects from '../projects.mts';
import * as runner from '../runner.mts';
import * as jobs from './jobs.mts';
import * as metrics from './metrics.mts';

interface QueryParamsLike {
  get(name: string): string | null;
}

interface LoadTestRequest {
  query_params: QueryParamsLike;
  path_params: Record<string, string>;
  json(): Promise<unknown>;
}

interface LoadTestListQuery {
  request: LoadTestRequest;
  limit: number;
  offset: number;
  include_metrics: boolean;
}

interface LoadTestRouteApp {
  get(path: string, handler: ((request: LoadTestRequest) => unknown) | ((ctx: { request: LoadTestRequest }) => unknown)): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: LoadTestListQuery) => unknown): unknown;
  post(path: string, handler: ((request: LoadTestRequest) => unknown) | ((ctx: { request: LoadTestRequest }) => unknown)): unknown;
}

interface CaseRecord {
  id: string;
  kind?: string;
  extensions?: { traffic?: string };
}

interface ProjectSummary {
  id: string;
  name: string;
}

interface CaseItem {
  project_id: string;
  case_id: string;
}

async function startLoadTests(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('压测请求必须是对象');
  }
  const payload = body as Record<string, unknown>;
  const items = payload.items;
  if (!Array.isArray(items) || !items.length) {
    throw new Error('请选择要压测的项目和用例');
  }
  const load = loadTesting.configuration(payload);
  const engine = payload.engine ?? 'locust';
  if (Object.hasOwn(payload, 'headed') && typeof payload.headed !== 'boolean') {
    throw new Error('显示浏览器窗口必须为布尔值');
  }
  const prepared = [];
  const seen = new Set<string>();
  for (const rawItem of items) {
    const item = (rawItem && typeof rawItem === 'object' ? rawItem : null) as Record<string, unknown> | null;
    if (!item || typeof item.project_id !== 'string' || !item.project_id) {
      throw new Error('每组压测用例需要 project_id');
    }
    if (seen.has(item.project_id)) {
      throw new Error('同一项目的用例请放在同一组');
    }
    seen.add(item.project_id);
    prepared.push((loadTesting.prepare as unknown as (...args: unknown[]) => unknown)(item.project_id, item.case_ids ?? null, {
      ...load,
      engine,
      headed: payload.headed ?? null,
      inputs: Object.hasOwn(item, 'inputs') ? item.inputs : (payload.inputs ?? null),
    }));
  }
  const runs = [];
  for (const run of prepared) {
    runs.push(await runner.enqueue(run as unknown as Parameters<typeof runner.enqueue>[0]));
  }
  return { runs, skipped: [], queue_dispatcher: jobs.ensureWorker() };
}

export function register(app: LoadTestRouteApp): void {
  app.get('/api/load-tests/options', (request: LoadTestRequest) => {
    const scope = metrics.Scope.parse(request.query_params.get('projects'), null, null);
    const data = metrics.cases(scope, 'api') as unknown as { items: CaseItem[]; total: number; [k: string]: unknown };
    const grouped = new Map<string, CaseItem[]>();
    for (const item of data.items) {
      const bucket = grouped.get(item.project_id);
      if (bucket) bucket.push(item);
      else {
        grouped.set(item.project_id, [item]);
      }
    }
    const available: CaseItem[] = [];
    for (const [pid, items] of grouped.entries()) {
      const caseList = projects.cases(pid) as CaseRecord[];
      const casesMap: Record<string, CaseRecord> = Object.fromEntries(caseList.map((c) => [c.id, c]));
      for (const item of items) {
        const identity = item.case_id;
        const found = casesMap[identity];
        if (!found || found.extensions?.traffic === 'resource') continue;
        let plan: Array<[string, ...unknown[]]>;
        try {
          plan = runner.buildPlan([identity], casesMap as unknown as Parameters<typeof runner.buildPlan>[1]) as Array<[string, ...unknown[]]>;
        } catch {
          continue;
        }
        if (plan.every(([key]) => casesMap[key]?.kind === 'api')) {
          available.push(item);
        }
      }
    }
    data.items = available;
    data.total = available.length;
    const eligible = new Set(available.map((item) => item.project_id));
    const pool = projects.listProjects() as unknown as ProjectSummary[];
    return {
      ...data,
      projects: pool.filter((p) => eligible.has(p.id)).map((p) => ({ id: p.id, name: p.name })),
    };
  });

  app.get('/api/load-tests', {
    query: {
      limit: { type: 'int', default: 50 },
      offset: { type: 'int', default: 0 },
      include_metrics: { type: 'bool', default: true },
    },
  }, async ({ request, limit, offset, include_metrics: includeMetrics }) => {
    const scope = metrics.Scope.parse(
      request.query_params.get('projects'),
      request.query_params.get('start'),
      request.query_params.get('end'),
    );
    let [where, rawArgs] = scope.where('created_at', 'project_id') as [string, unknown[]];
    let args: unknown[] = [...rawArgs];
    const mode = request.query_params.get('mode');
    if (mode !== null) {
      if (mode !== 'performance' && mode !== 'stress') {
        throw new Error('测试模式须为 performance 或 stress');
      }
      where += ' AND load_mode = ?';
      args = [...args, mode];
    }
    const base = `FROM runs WHERE family = 'load' AND ${where}`;
    const total = (database.one(`SELECT COUNT(*) n ${base}`, args as never[]) as { n?: number } | null | undefined)?.n ?? 0;
    const clampedLimit = Math.max(1, Math.min(limit, 200));
    const clampedOffset = Math.max(0, offset);
    const rows = database.rows(
      `SELECT u.* FROM (SELECT id ${base} ORDER BY created_at DESC LIMIT ? OFFSET ?) k JOIN runs u ON u.id = k.id ORDER BY u.created_at DESC`,
      [...args, clampedLimit, clampedOffset] as never[],
    ) as unknown[];
    const items = [];
    for (const run of rows) {
      items.push(await loadTesting.summary(run as Parameters<typeof loadTesting.summary>[0], { includeMetrics }));
    }
    return { total, items };
  });

  app.post('/api/load-tests', async (request: LoadTestRequest) => {
    const body = await request.json();
    return await startLoadTests(body);
  });

  app.get('/api/load-tests/{run_id}', async ({ request }: { request: LoadTestRequest }) => (
    await loadTesting.get(request.path_params.run_id ?? '')
  ));

  app.post('/api/load-tests/{run_id}/cancel', async ({ request }: { request: LoadTestRequest }) => {
    const runId = request.path_params.run_id ?? '';
    await loadTesting.get(runId);
    jobs.cancel(runId);
    return await loadTesting.get(runId);
  });
}
