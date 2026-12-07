// Read-only evidence and editable design rows over project/session case sheets.
import { basename } from 'node:path';
import * as casePlans from '../case-plans.mjs';
import { FileResponse } from './http.mjs';

function sessionParam(request) {
  return request.query_params.get('session', '');
}

export function register(app) {
  app.get('/api/case-plans/{project_id}', ({ request }) => {
    return casePlans.get(request.path_params.project_id, sessionParam(request));
  });

  app.post('/api/case-plans/{project_id}/rows', { body: { required: true } }, ({ request, body }) => {
    return casePlans.save(request.path_params.project_id, body.row, {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.patch('/api/case-plans/{project_id}/rows/{case_id}', { body: { required: true } }, ({ request, body }) => {
    return casePlans.save(request.path_params.project_id, body.row, {
      caseId: request.path_params.case_id,
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/case-plans/{project_id}/rows/{case_id}/link', { body: { required: true } }, ({ request, body }) => {
    return casePlans.link(request.path_params.project_id, request.path_params.case_id, body.replay_case_id || '', {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/case-plans/{project_id}/rows/{case_id}/apply', { body: { required: true } }, ({ request, body }) => {
    return casePlans.applyToCase(request.path_params.project_id, request.path_params.case_id, {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/case-plans/{project_id}/import-cases', { body: { required: true } }, ({ request, body }) => {
    return casePlans.importCases(request.path_params.project_id, body.case_ids, {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/case-plans/{project_id}/adopt', { body: { required: true } }, ({ request, body }) => {
    return casePlans.adopt(request.path_params.project_id, {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
      sourceHash: body.source_hash || '',
    });
  });

  app.post('/api/case-plans/{project_id}/sync', { body: { required: true } }, ({ request, body }) => {
    return casePlans.sync(request.path_params.project_id, {
      session: sessionParam(request),
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/case-plans/{project_id}/run', { body: { required: true } }, async ({ request, body }) => {
    return await casePlans.run(request.path_params.project_id, body.case_ids || [], {
      session: sessionParam(request),
      engine: body.engine || 'playwright',
      headed: body.headed ?? null,
    });
  });

  app.get('/api/case-plans/{project_id}/excel', ({ request }) => {
    const file = casePlans.exportPlan(request.path_params.project_id, { session: sessionParam(request) });
    return new FileResponse(file, {
      filename: basename(String(file)),
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  });

  app.get('/api/case-plans/{project_id}/history/{version}', {
    path: { version: { type: 'int' } },
  }, ({ request, version }) => {
    return casePlans.history(request.path_params.project_id, version, { session: sessionParam(request) });
  });

  app.get('/api/case-plans/{project_id}/deliveries', ({ request }) => {
    return casePlans.previousDeliveries(request.path_params.project_id, sessionParam(request));
  });

  app.get('/api/case-plans/{project_id}/history/{version}/excel', {
    path: { version: { type: 'int' } },
  }, ({ request, version }) => {
    const file = casePlans.exportPlan(request.path_params.project_id, { session: sessionParam(request), version });
    return new FileResponse(file, {
      filename: basename(String(file)),
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  });
}
