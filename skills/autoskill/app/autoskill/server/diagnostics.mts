// Run local runtime and package diagnostics without blocking HTTP requests.
import { randomUUID } from 'node:crypto';
import * as diagnosticsCore from '../diagnostics-core.mts';
import * as database from '../database.mts';
import * as runtimeLog from '../runtime-log.mts';
import { HttpException, Response } from './http.mts';

const MAX_ENTRIES = 32;

interface DiagnosticEntry {
  id: string;
  kind: 'doctor' | 'verify';
  status: 'Running' | 'Completed' | 'Failed';
  created_at: string;
  finished_at: string | null;
  result: unknown;
  error: string | null;
}

interface DiagnosticsRequest {
  path_params: Record<string, string>;
}

interface DiagnosticsLogsQuery {
  tail: number;
  level: string | null;
  category: string | null;
  run_id: string | null;
  project_id: string | null;
  session_id: string | null;
  since: string | null;
}

interface DiagnosticsRouteApp {
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { body: unknown }) => unknown): unknown;
  get(path: string, handler: (ctx: { request: DiagnosticsRequest }) => unknown): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: DiagnosticsLogsQuery) => unknown): unknown;
}

const TypedHttpException = HttpException as unknown as new (statusCode: number, detail?: string | null) => Error;
const TypedResponse = Response as unknown as new (
  content: string | Buffer | Uint8Array,
  options?: { status_code?: number; media_type?: string | null; headers?: Record<string, string> },
) => unknown;

export function register(app: DiagnosticsRouteApp): void {
  const diagnostics = new Map<string, DiagnosticEntry>();

  function diagnostic(identity: string): DiagnosticEntry {
    const value = diagnostics.get(identity);
    if (!value) throw new TypedHttpException(404, '诊断任务不存在，服务重启后请重新检查');
    diagnostics.delete(identity);
    diagnostics.set(identity, value);
    return structuredClone(value);
  }

  async function execute(identity: string, body: { kind: 'doctor' | 'verify'; launch?: boolean }): Promise<void> {
    let result: Pick<DiagnosticEntry, 'status' | 'result' | 'error'>;
    try {
      const data = body.kind === 'doctor' ? await diagnosticsCore.doctor(Boolean(body.launch)) : diagnosticsCore.verify();
      result = { status: 'Completed', result: data, error: null };
    } catch (error: unknown) {
      runtimeLog.error('app', 'diagnostics.failed', { exc: error as Error, meta: { kind: body.kind } });
      result = { status: 'Failed', result: null, error: error instanceof Error ? error.message : String(error) };
    }
    const existing = diagnostics.get(identity);
    if (existing) {
      Object.assign(existing, result, { finished_at: database.now() });
    }
  }

  app.post('/api/diagnostics', { body: { required: true } }, ({ body }) => {
    const payload = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const allowed = new Set(['kind', 'launch']);
    if (Object.keys(payload).some((k) => !allowed.has(k)) || (payload.kind !== 'doctor' && payload.kind !== 'verify')) {
      throw new Error('诊断 kind 需要是 doctor 或 verify');
    }
    if (Object.hasOwn(payload, 'launch') && typeof payload.launch !== 'boolean') {
      throw new Error('launch 必须为布尔值');
    }
    const identity = `diagnostic-${randomUUID().replaceAll('-', '')}`;
    const kind = payload.kind;
    const launch = typeof payload.launch === 'boolean' ? payload.launch : undefined;
    const value: DiagnosticEntry = {
      id: identity,
      kind,
      status: 'Running',
      created_at: database.now(),
      finished_at: null,
      result: null,
      error: null,
    };
    diagnostics.set(identity, value);
    while (diagnostics.size > MAX_ENTRIES) {
      const oldest = diagnostics.keys().next().value;
      if (oldest === undefined) break;
      diagnostics.delete(oldest);
    }
    queueMicrotask(() => {
      void execute(identity, { kind, launch });
    });
    return diagnostic(identity);
  });

  app.get('/api/diagnostics/logs', {
    query: {
      tail: { type: 'int', default: 100 },
      level: { type: 'str', default: null },
      category: { type: 'str', default: null },
      run_id: { type: 'str', default: null },
      project_id: { type: 'str', default: null },
      session_id: { type: 'str', default: null },
      since: { type: 'str', default: null },
    },
  }, ({ tail, level, category, run_id: runId, project_id: projectId, session_id: sessionId, since }) => (
    (runtimeLog.readEntries as unknown as (opts: Record<string, unknown>) => unknown)({
      tail: Math.max(1, Math.min(1000, tail)),
      level,
      category,
      runId,
      projectId,
      sessionId,
      since,
    })
  ));

  app.get('/api/diagnostics/logs/download', () => (
    new TypedResponse(runtimeLog.exportBytes(), {
      media_type: 'application/x-ndjson; charset=utf-8',
      headers: { 'Content-Disposition': 'attachment; filename="autoskill-runtime-logs.jsonl"' },
    })
  ));

  app.get('/api/diagnostics/{diagnostic_id}', ({ request }) => diagnostic(request.path_params.diagnostic_id ?? ''));
}
