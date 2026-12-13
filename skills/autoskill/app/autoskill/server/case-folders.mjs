// Folder routes expose project organization with explicit concurrent modification checks.
import * as caseFolders from '../case-folders.mjs';
import { withProjectLock } from '../locking.mjs';
import * as reporting from '../reporting.mjs';
import { FileResponse, JSONResponse } from './http.mjs';
import * as metricsCache from './metrics-cache.mjs';

export function register(app) {
  app.addExceptionHandler(caseFolders.FolderConflictError, (_request, error) => (
    new JSONResponse({
      detail: error.message,
      error: error.message,
      code: error.code,
      details: error.details,
    }, { status_code: 409 })
  ));

  app.get('/api/projects/{project_id}/folders', ({ request }) => {
    const projectId = request.path_params.project_id;
    return metricsCache.reading((cache) => (
      cache
        ? cache.read(['folders', projectId], () => caseFolders.listFolders(projectId), { public: true })
        : caseFolders.listFolders(projectId)
    ));
  });

  app.get('/api/projects/{project_id}/folders/export', {
    query: {
      folder_id: { type: 'str', default: null },
      recursive: { type: 'bool', default: true },
      expected_revision: { type: 'str', default: null },
    },
  }, ({ request, folder_id: folderId, recursive, expected_revision: expectedRevision }) => {
    const projectId = request.path_params.project_id;
    const receipt = withProjectLock(projectId, () => {
      const selected = caseFolders.selection(projectId, folderId, { recursive, expectedRevision });
      const organization = {
        folder_id: selected.folder_id,
        folder_name: selected.folder_name,
        recursive: selected.recursive,
        revision: selected.revision,
        folders: selected.folders,
        assignments: selected.assignments,
      };
      return {
        ...reporting.exportCases(projectId, selected.case_ids, { organization }),
        caseCount: selected.case_ids.length,
      };
    });
    return new FileResponse(receipt.excel, {
      filename: `${projectId}-cases.xlsx`,
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      headers: { 'X-AutoSkill-Cases': String(receipt.caseCount) },
    });
  });

  app.post('/api/projects/{project_id}/folders', { body: { required: true } }, ({ request, body }) => {
    const allowed = new Set(['name', 'parent_id', 'expected_revision']);
    if (Object.keys(body).some((k) => !allowed.has(k))) {
      throw new Error('创建文件夹只接受 name、parent_id 和 expected_revision');
    }
    return caseFolders.create(request.path_params.project_id, body.name, {
      parentId: body.parent_id ?? null,
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.post('/api/projects/{project_id}/folders/move-cases', { body: { required: true } }, ({ request, body }) => {
    const allowed = new Set(['case_ids', 'folder_id', 'expected_revision']);
    if (Object.keys(body).some((k) => !allowed.has(k)) || !Object.hasOwn(body, 'folder_id')) {
      throw new Error('移动用例需要 case_ids、folder_id（根目录为 null）和 expected_revision');
    }
    return caseFolders.moveCases(request.path_params.project_id, body.case_ids, body.folder_id, {
      expectedRevision: body.expected_revision ?? null,
    });
  });

  app.patch('/api/projects/{project_id}/folders/{folder_id}', { body: { required: true } }, ({ request, body }) => {
    const allowed = new Set(['name', 'parent_id', 'expected_revision']);
    if (Object.keys(body).some((k) => !allowed.has(k))) {
      throw new Error('更新文件夹只接受 name、parent_id 和 expected_revision');
    }
    const changes = {};
    if (Object.hasOwn(body, 'name')) changes.name = body.name;
    if (Object.hasOwn(body, 'parent_id')) changes.parent_id = body.parent_id;
    return caseFolders.update(request.path_params.project_id, request.path_params.folder_id, changes, {
      expectedRevision: body.expected_revision ?? null,
    });
  });
}
