// Folder routes expose project organization with explicit concurrent modification checks.
import * as caseFolders from '../case-folders.mts';
import { withProjectLock } from '../locking.mts';
import * as reporting from '../reporting.mts';
import { FileResponse, JSONResponse } from './http.mts';
import * as metricsCache from './metrics-cache.mts';

interface FolderRequest {
  path_params: Record<string, string>;
}

interface FolderExportQuery {
  request: FolderRequest;
  folder_id: string | null;
  recursive: boolean;
  expected_revision: string | null;
}

interface FolderConflictErrorLike extends Error {
  code: string;
  details: unknown;
}

interface FolderRouteApp {
  addExceptionHandler(
    errorClass: new (...args: never[]) => Error,
    handler: (request: FolderRequest, error: FolderConflictErrorLike) => unknown,
  ): unknown;
  get(path: string, handler: (ctx: { request: FolderRequest }) => unknown): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: FolderExportQuery) => unknown): unknown;
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { request: FolderRequest; body: unknown }) => unknown): unknown;
  patch(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { request: FolderRequest; body: unknown }) => unknown): unknown;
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

interface CacheReader {
  read(key: unknown[], loader: () => unknown, options?: { public?: boolean }): unknown;
}

interface SelectedFolder {
  folder_id: string | null;
  folder_name: string | null;
  recursive: boolean;
  revision: string;
  folders: unknown;
  assignments: unknown;
  case_ids: string[];
}

export function register(app: FolderRouteApp): void {
  app.addExceptionHandler(caseFolders.FolderConflictError as unknown as new (...args: never[]) => Error, (_request, error) => (
    new JSONResponse({
      detail: error.message,
      error: error.message,
      code: error.code,
      details: error.details,
    }, { status_code: 409 })
  ));

  app.get('/api/projects/{project_id}/folders', ({ request }) => {
    const projectId = request.path_params.project_id ?? '';
    return metricsCache.reading((rawCache: unknown) => {
      const cache = rawCache as CacheReader | null | undefined;
      return cache
        ? cache.read(['folders', projectId], () => caseFolders.listFolders(projectId), { public: true })
        : caseFolders.listFolders(projectId);
    });
  });

  app.get('/api/projects/{project_id}/folders/export', {
    query: {
      folder_id: { type: 'str', default: null },
      recursive: { type: 'bool', default: true },
      expected_revision: { type: 'str', default: null },
    },
  }, ({ request, folder_id: folderId, recursive, expected_revision: expectedRevision }) => {
    const projectId = request.path_params.project_id ?? '';
    const receipt = withProjectLock(projectId, () => {
      const selected = (caseFolders.selection as unknown as (p: string, f: string | null, opts: Record<string, unknown>) => SelectedFolder)(projectId, folderId, { recursive, expectedRevision });
      const organization = {
        folder_id: selected.folder_id,
        folder_name: selected.folder_name,
        recursive: selected.recursive,
        revision: selected.revision,
        folders: selected.folders,
        assignments: selected.assignments,
      };
      return {
        ...((reporting.exportCases as unknown as (p: string, ids: string[], opts: Record<string, unknown>) => { excel: string })(projectId, selected.case_ids, { organization })),
        caseCount: selected.case_ids.length,
      };
    }) as { excel: string; caseCount: number };
    return new TypedFileResponse(receipt.excel, {
      filename: `${projectId}-cases.xlsx`,
      media_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      headers: { 'X-AutoSkill-Cases': String(receipt.caseCount) },
    });
  });

  app.post('/api/projects/{project_id}/folders', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['name', 'parent_id', 'expected_revision']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('创建文件夹只接受 name、parent_id 和 expected_revision');
    }
    return (caseFolders.create as unknown as (p: string, n: unknown, opts: Record<string, unknown>) => unknown)(request.path_params.project_id ?? '', payload.name, {
      parentId: payload.parent_id ?? null,
      expectedRevision: payload.expected_revision ?? null,
    });
  });

  app.post('/api/projects/{project_id}/folders/move-cases', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['case_ids', 'folder_id', 'expected_revision']);
    if (Object.keys(payload).some((k) => !allowed.has(k)) || !Object.hasOwn(payload, 'folder_id')) {
      throw new Error('移动用例需要 case_ids、folder_id（根目录为 null）和 expected_revision');
    }
    return (caseFolders.moveCases as unknown as (p: string, ids: unknown, f: unknown, opts: Record<string, unknown>) => unknown)(request.path_params.project_id ?? '', payload.case_ids, payload.folder_id, {
      expectedRevision: payload.expected_revision ?? null,
    });
  });

  app.patch('/api/projects/{project_id}/folders/{folder_id}', { body: { required: true } }, ({ request, body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['name', 'parent_id', 'expected_revision']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('更新文件夹只接受 name、parent_id 和 expected_revision');
    }
    const changes: Record<string, unknown> = {};
    if (Object.hasOwn(payload, 'name')) changes.name = payload.name;
    if (Object.hasOwn(payload, 'parent_id')) changes.parent_id = payload.parent_id;
    return (caseFolders.update as unknown as (p: string, f: string, c: Record<string, unknown>, opts: Record<string, unknown>) => unknown)(request.path_params.project_id ?? '', request.path_params.folder_id ?? '', changes, {
      expectedRevision: payload.expected_revision ?? null,
    });
  });
}
