// Run local runtime and package diagnostics without blocking HTTP requests.
import { randomUUID } from 'node:crypto';
import * as cli from '../cli.mjs';
import * as database from '../database.mjs';
import * as runtimeLog from '../runtime-log.mjs';
import { HttpException, Response } from './http.mjs';

const MAX_ENTRIES = 32;

export function register(app) {
  const diagnostics = new Map();

  function diagnostic(identity) {
    const value = diagnostics.get(identity);
    if (!value) throw new HttpException(404, '诊断任务不存在，服务重启后请重新检查');
    diagnostics.delete(identity);
    diagnostics.set(identity, value);
    return structuredClone(value);
  }

  async function execute(identity, body) {
    let result;
    try {
      const data = body.kind === 'doctor' ? await cli.doctor(Boolean(body.launch)) : cli.verify();
      result = { status: 'Completed', result: data, error: null };
    } catch (error) {
      runtimeLog.error('app', 'diagnostics.failed', { exc: error, meta: { kind: body.kind } });
      result = { status: 'Failed', result: null, error: String(error?.message || error) };
    }
    const existing = diagnostics.get(identity);
    if (existing) {
      Object.assign(existing, result, { finished_at: database.now() });
    }
  }

  app.post('/api/diagnostics', { body: { required: true } }, ({ body }) => {
    const allowed = new Set(['kind', 'launch']);
    if (Object.keys(body).some((k) => !allowed.has(k)) || (body.kind !== 'doctor' && body.kind !== 'verify')) {
      throw new Error('诊断 kind 需要是 doctor 或 verify');
    }
    if (Object.hasOwn(body, 'launch') && typeof body.launch !== 'boolean') {
      throw new Error('launch 必须为布尔值');
    }
    const identity = `diagnostic-${randomUUID().replaceAll('-', '')}`;
    const value = {
      id: identity,
      kind: body.kind,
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
      void execute(identity, structuredClone(body));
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
    runtimeLog.readEntries({ tail: Math.max(1, Math.min(1000, tail)), level, category, runId, projectId, sessionId, since })
  ));

  app.get('/api/diagnostics/logs/download', () => (
    new Response(runtimeLog.exportBytes(), {
      media_type: 'application/x-ndjson; charset=utf-8',
      headers: { 'Content-Disposition': 'attachment; filename="autoskill-runtime-logs.jsonl"' },
    })
  ));

  app.get('/api/diagnostics/{diagnostic_id}', ({ request }) => diagnostic(request.path_params.diagnostic_id));
}
