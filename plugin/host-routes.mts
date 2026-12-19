// Authenticated DSH routes proxy the configured local instance, never arbitrary URLs or paths.
import { hostSessionId } from './host-service.mts';
import { object } from './host-operations.mts';

interface RouteContext {
  connection: {
    fetch: {
      register: (route: {
        path: string;
        methods: string[];
        requestBody: string;
        fetch: (request: Request) => Promise<Response>;
      }) => unknown;
    };
  };
  effect: (fn: () => unknown, label?: string) => void;
}

interface HostStatus {
  status?: number;
  [key: string]: unknown;
}

interface RouteService {
  spec: { origin?: string };
  context: (sessionId: string, query: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  read: (sessionId: string, args: { resource: unknown; binding_id: unknown; query: Record<string, unknown> }, signal: AbortSignal) => Promise<unknown>;
  task: (sessionId: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  download: (sessionId: string, reportId: unknown, format: unknown, signal: AbortSignal) => Promise<Response>;
}

type RouteHandler = (request: Request) => Promise<Response>;

interface HttpErrorLike {
  message?: unknown;
  code?: unknown;
  status?: unknown;
}

function queryOf(request: Request): Record<string, unknown> {
  const query: Record<string, unknown> = Object.fromEntries(new URL(request.url).searchParams);
  for (const key of ['limit', 'runs_limit', 'offset', 'length', 'text_offset', 'text_length']) {
    if (query[key] !== undefined) query[key] = Number(query[key]);
  }
  if (query.all !== undefined) query.all = query.all === '1' || query.all === 'true';
  if (query.revision_only !== undefined) query.revision_only = query.revision_only === '1' || query.revision_only === 'true';
  return query;
}

function json(value: unknown, status: number = 200): Response {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
}

export function registerHostRoute(ctx: RouteContext, getHostStatus: () => HostStatus): void {
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/autoskill.host', methods: ['GET'], requestBody: 'buffered',
    fetch() {
      const { status, ...body } = getHostStatus();
      return Promise.resolve(json({ version: 1, ...body }, status));
    },
  }), 'autoskill: /api/autoskill.host');
}

export function registerRoutes(
  ctx: RouteContext,
  service: RouteService,
  { includeHost = true }: { includeHost?: boolean } = {},
): void {
  const lifetime = new AbortController();
  const pending = new Set<Promise<Response>>();
  if (includeHost) registerHostRoute(ctx, () => ({ dashboard_origin: service.spec.origin }));
  const handlers: Record<string, readonly [string, RouteHandler]> = {
    '/api/autoskill.context': ['GET', async (request) => {
      const { session_id: sessionId, ...query } = queryOf(request);
      return json(await service.context(hostSessionId(sessionId as Parameters<typeof hostSessionId>[0]), query, request.signal));
    }],
    '/api/autoskill.read': ['GET', async (request) => {
      const { session_id: sessionId, resource, binding_id: bindingId, ...query } = queryOf(request);
      return json(await service.read(hostSessionId(sessionId as Parameters<typeof hostSessionId>[0]), { resource, binding_id: bindingId, query }, request.signal));
    }],
    '/api/autoskill.task': ['POST', async (request) => {
      const { session_id: sessionId, ...args } = object(await request.json());
      return json(await service.task(hostSessionId(sessionId as Parameters<typeof hostSessionId>[0]), args, request.signal));
    }],
    '/api/autoskill.report': ['GET', async (request) => {
      const { session_id: sessionId, report_id: reportId, format } = queryOf(request);
      return await service.download(hostSessionId(sessionId as Parameters<typeof hostSessionId>[0]), reportId, format, request.signal);
    }],
  };
  for (const [path, [method, handler]] of Object.entries(handlers)) {
    ctx.effect(() => ctx.connection.fetch.register({ path, methods: [method], requestBody: 'buffered', fetch(request) {
      const scoped = new Request(request, { signal: AbortSignal.any([request.signal, lifetime.signal]) });
      const task = handler(scoped).catch((error: unknown) => {
        const err = error && typeof error === 'object' ? (error as HttpErrorLike) : null;
        const message = err?.message !== undefined ? String(err.message) : String(error);
        const code = err?.code !== undefined ? err.code : 'host_error';
        const status = typeof err?.status === 'number' ? err.status : 400;
        return json({ error: message, code }, status);
      });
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
