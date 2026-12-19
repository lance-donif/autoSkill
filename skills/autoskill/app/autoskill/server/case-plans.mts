// Read-only evidence and editable design rows over project/session case sheets.
import { basename } from 'node:path';
import * as casePlans from '../case-plans.mts';
import { FileResponse } from './http.mts';

interface CasePlanRequest {
  path_params: Record<string, string>;
  query_params: { get(name: string, fallback?: string): string };
}

interface CasePlanRouteApp {
  get(path: string, handler: (ctx: { request: CasePlanRequest }) => unknown): unknown;
  get(path: string, options: { path: Record<string, unknown> }, handler: (ctx: { request: CasePlanRequest; version: number }) => unknown): unknown;
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { request: CasePlanRequest; body: unknown }) => unknown): unknown;
  patch(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { request: CasePlanRequest; body: unknown }) => unknown): unknown;
}

const TypedFileResponse = FileResponse as unknown as new (
  filePath: string,
  options?: { status_code?: number; filename?: string | null; media_type?: string | null; headers?: Record<string, string> },
) => unknown;

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function sessionParam(request: CasePlanRequest): string {
  return request.query_params.get('session', '');
}

export function register(app: CasePlanRouteApp): void {
  app.get('/api/case-plans/{project_id}', ({ request }) => {
    return casePlans.get(request.path_params.project_id ?? '', sessionParam(request));
  });

  app.post('/api/case-plans/{project_id}/rows', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.save(request.path_params.project_id ?? '', payload.row, {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.patch('/api/case-plans/{project_id}/rows/{case_id}', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.save(request.path_params.project_id ?? '', payload.row, {
      caseId: request.path_params.case_id,
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.post('/api/case-plans/{project_id}/rows/{case_id}/link', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.link(request.path_params.project_id ?? '', request.path_params.case_id ?? '', String(payload.replay_case_id || ''), {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.post('/api/case-plans/{project_id}/rows/{case_id}/apply', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.applyToCase(request.path_params.project_id ?? '', request.path_params.case_id ?? '', {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.post('/api/case-plans/{project_id}/import-cases', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.importCases(request.path_params.project_id ?? '', payload.case_ids, {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.post('/api/case-plans/{project_id}/adopt', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.adopt(request.path_params.project_id ?? '', {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
      sourceHash: String(payload.source_hash || ''),
    });
  });

  app.post('/api/case-plans/{project_id}/sync', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    return casePlans.sync(request.path_params.project_id ?? '', {
      session: sessionParam(request),
      expectedRevision: payload.expected_revision != null ? String(payload.expected_revision) : null,
    });
  });

  app.post('/api/case-plans/{project_id}/run', { body: { required: true } }, async ({ request, body }) => {
    const payload = asRecord(body);
    return await casePlans.run(request.path_params.project_id ?? '', payload.case_ids || [], {
      session: sessionParam(request),
      engine: String(payload.engine || 'playwright'),
      headed: payload.headed != null ? Boolean(payload.headed) : null,
    });
  });

  app.get('/api/case-plans/{project_id}/excel', ({ request }) => {
    const file = casePlans.exportPlan(request.path_params.project_id ?? '', { session: sessionParam(request) });
    return new TypedFileResponse(String(file), {
      filename: basename(String(file)),
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  });

  app.get('/api/case-plans/{project_id}/history/{version}', {
    path: { version: { type: 'int' } },
  }, ({ request, version }) => {
    return casePlans.history(request.path_params.project_id ?? '', version, { session: sessionParam(request) });
  });

  app.get('/api/case-plans/{project_id}/deliveries', ({ request }) => {
    return casePlans.previousDeliveries(request.path_params.project_id ?? '', sessionParam(request));
  });

  app.get('/api/case-plans/{project_id}/history/{version}/excel', {
    path: { version: { type: 'int' } },
  }, ({ request, version }) => {
    const file = (casePlans.exportPlan as unknown as (p: string, opts: { session: string | null; version: number }) => unknown)(
      request.path_params.project_id ?? '',
      { session: sessionParam(request), version },
    );
    return new TypedFileResponse(String(file), {
      filename: basename(String(file)),
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  });
}
