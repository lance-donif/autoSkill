// Conditional saves for complete editable UI and API definitions.
import * as caseEditing from '../case-editing.mts';
import { JSONResponse } from './http.mts';

interface RouteRequest {
  path_params: Record<string, string>;
  json(): Promise<unknown>;
}

interface RouteApp {
  put(path: string, handler: (request: RouteRequest) => Promise<unknown>): unknown;
}

interface CaseEditConflictLike extends Error {
  content_revision?: unknown;
  revision?: unknown;
}

export function register(app: RouteApp): void {
  app.put('/api/projects/{project_id}/cases/{case_id}', async (request: RouteRequest) => {
    const { project_id: projectId = '', case_id: caseId = '' } = request.path_params;
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('保存参数需要是对象');
    }
    const payload = body as Record<string, unknown>;
    try {
      return caseEditing.save(projectId, caseId, payload.case, payload.expected_content_revision);
    } catch (error: unknown) {
      if (error instanceof caseEditing.CaseEditConflictError) {
        const conflict = error as CaseEditConflictLike;
        return new JSONResponse({
          detail: conflict.message,
          error: conflict.message,
          code: 'revision_conflict',
          content_revision: conflict.content_revision,
          revision: conflict.revision,
        }, { status_code: 409 });
      }
      throw error;
    }
  });
}
