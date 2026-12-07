// Conditional saves for complete editable UI and API definitions.
import * as caseEditing from '../case-editing.mjs';
import { JSONResponse } from './http.mjs';

export function register(app) {
  app.put('/api/projects/{project_id}/cases/{case_id}', async (request) => {
    const { project_id: projectId, case_id: caseId } = request.path_params;
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('保存参数需要是对象');
    }
    try {
      return caseEditing.save(projectId, caseId, body.case, body.expected_content_revision);
    } catch (error) {
      if (error instanceof caseEditing.CaseEditConflictError) {
        return new JSONResponse({
          detail: error.message,
          error: error.message,
          code: 'revision_conflict',
          content_revision: error.content_revision,
          revision: error.revision,
        }, { status_code: 409 });
      }
      throw error;
    }
  });
}
