// Dashboard routes for load/stress runs over saved HTTP cases and retained load history.
import * as database from '../database.mjs';
import * as loadTesting from '../load-testing.mjs';
import * as projects from '../projects.mjs';
import * as runner from '../runner.mjs';
import * as jobs from './jobs.mjs';
import * as metrics from './metrics.mjs';

async function startLoadTests(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('压测请求必须是对象');
  }
  const items = body.items;
  if (!Array.isArray(items) || !items.length) {
    throw new Error('请选择要压测的项目和用例');
  }
  const load = loadTesting.configuration(body);
  const engine = body.engine ?? 'locust';
  if (Object.hasOwn(body, 'headed') && typeof body.headed !== 'boolean') {
    throw new Error('显示浏览器窗口必须为布尔值');
  }
  const prepared = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || typeof item.project_id !== 'string' || !item.project_id) {
      throw new Error('每组压测用例需要 project_id');
    }
    if (seen.has(item.project_id)) {
      throw new Error('同一项目的用例请放在同一组');
    }
    seen.add(item.project_id);
    prepared.push(loadTesting.prepare(item.project_id, item.case_ids ?? null, {
      ...load,
      engine,
      headed: body.headed ?? null,
      inputs: Object.hasOwn(item, 'inputs') ? item.inputs : (body.inputs ?? null),
    }));
  }
  const runs = [];
  for (const run of prepared) {
    runs.push(await runner.enqueue(run));
  }
  return { runs, skipped: [], queue_dispatcher: jobs.ensureWorker() };
}

export function register(app) {
  app.get('/api/load-tests/options', (request) => {
    const scope = metrics.Scope.parse(request.query_params.get('projects'), null, null);
    const data = metrics.cases(scope, 'api');
    const grouped = new Map();
    for (const item of data.items) {
      if (!grouped.has(item.project_id)) grouped.set(item.project_id, []);
      grouped.get(item.project_id).push(item);
    }
    const available = [];
    for (const [pid, items] of grouped.entries()) {
      const casesMap = Object.fromEntries(projects.cases(pid).map((c) => [c.id, c]));
      for (const item of items) {
        const identity = item.case_id;
        if (!casesMap[identity] || casesMap[identity].extensions?.traffic === 'resource') continue;
        let plan;
        try {
          plan = runner.buildPlan([identity], casesMap);
        } catch {
          continue;
        }
        if (plan.every(([key]) => casesMap[key].kind === 'api')) {
          available.push(item);
        }
      }
    }
    data.items = available;
    data.total = available.length;
    const eligible = new Set(available.map((item) => item.project_id));
    const pool = projects.listProjects();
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
    let [where, args] = scope.where('created_at', 'project_id');
    const mode = request.query_params.get('mode');
    if (mode !== null) {
      if (mode !== 'performance' && mode !== 'stress') {
        throw new Error('测试模式须为 performance 或 stress');
      }
      where += ' AND load_mode = ?';
      args = [...args, mode];
    }
    const base = `FROM runs WHERE family = 'load' AND ${where}`;
    const total = database.one(`SELECT COUNT(*) n ${base}`, args)?.n ?? 0;
    const clampedLimit = Math.max(1, Math.min(limit, 200));
    const clampedOffset = Math.max(0, offset);
    const rows = database.rows(`SELECT u.* FROM (SELECT id ${base} ORDER BY created_at DESC LIMIT ? OFFSET ?) k JOIN runs u ON u.id = k.id ORDER BY u.created_at DESC`, [...args, clampedLimit, clampedOffset]);
    const items = [];
    for (const run of rows) {
      items.push(await loadTesting.summary(run, { includeMetrics }));
    }
    return { total, items };
  });

  app.post('/api/load-tests', async (request) => {
    const body = await request.json();
    return await startLoadTests(body);
  });

  app.get('/api/load-tests/{run_id}', async ({ request }) => (
    await loadTesting.get(request.path_params.run_id)
  ));

  app.post('/api/load-tests/{run_id}/cancel', async ({ request }) => {
    const runId = request.path_params.run_id;
    await loadTesting.get(runId);
    jobs.cancel(runId);
    return await loadTesting.get(runId);
  });
}
