// Authenticated DSH routes for the sidebar panel. They only proxy the configured local instance.
import { object } from './service.mjs';

function queryOf(request) {
  const query = Object.fromEntries(new URL(request.url).searchParams);
  for (const key of ['limit']) {
    if (query[key] !== undefined && query[key] !== '') query[key] = Number(query[key]);
  }
  return query;
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

function failure(error) {
  return json({ ok: false, error: { code: error?.code ?? 'host_error', message: String(error?.message ?? error) } }, error?.status ?? 400);
}

export function registerRoutes(ctx, service) {
  const lifetime = new AbortController();
  const pending = new Set();
  const handlers = {
    '/api/autoskill.host': ['GET', () => Promise.resolve(json({ version: 1, dashboard_origin: service.spec.origin }))],
    '/api/autoskill.state': ['GET', async (request) => json(await service.state(request.signal))],
    '/api/autoskill.cases': ['GET', async (request) => json(await service.cases(queryOf(request).scope ?? 'all', request.signal))],
    '/api/autoskill.task': ['POST', async (request) => {
      const args = object(await request.json(), '请求体');
      const payload = object(args.payload ?? {}, 'payload');
      switch (args.operation) {
        case 'run.start': return json(await service.startRun(payload, args.session_id, request.signal));
        case 'run.cancel': return json(await service.cancelRun(payload.run_id, request.signal));
        case 'schedule.add': return json(await service.addSchedule(payload, request.signal));
        case 'schedule.toggle': return json(await service.toggleSchedule(payload.schedule_id, payload.enabled, request.signal));
        case 'schedule.remove': return json(await service.removeSchedule(payload.schedule_id, request.signal));
        case 'project.init': return json(await service.initProject(payload, request.signal));
        case 'sync.export': return json(await service.exportBundle(payload, request.signal));
        default: return json({ ok: false, error: { code: 'validation_error', message: '没有这个操作：' + String(args.operation) } }, 400);
      }
    }],
    '/api/autoskill.report': ['GET', async (request) => {
      const { run_id: runId, format } = queryOf(request);
      return await service.download(runId, format, request.signal);
    }],
  };
  for (const [path, [method, handler]] of Object.entries(handlers)) {
    ctx.effect(() => ctx.connection.fetch.register({ path, methods: [method], requestBody: 'buffered', fetch(request) {
      const scoped = new Request(request, { signal: AbortSignal.any([request.signal, lifetime.signal]) });
      const task = handler(scoped).catch(failure);
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    } }), 'autoskill: ' + path);
  }
  ctx.effect(() => async () => {
    lifetime.abort();
    await Promise.allSettled(pending);
  }, 'autoskill: host requests');
}
