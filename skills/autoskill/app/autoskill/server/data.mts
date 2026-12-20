// Data management routes operate on complete roots and do not replace the running program.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import * as dataStore from '../data-store.mts';
import * as patchUpdate from '../patch-update.mts';
import * as paths from '../paths.mts';
import { FileResponse, JSONResponse } from './http.mts';

interface UploadLike {
  isUpload?: boolean;
  filename?: string;
  read(): Promise<Buffer>;
  close?(): Promise<void>;
}

interface DataRequest {
  path_params: Record<string, string>;
  headers: { get(name: string, fallback?: string): string | undefined };
  form(options?: { maxFiles?: number; maxFields?: number; maxFileSize?: number; maxBodyBytes?: number }): Promise<{ get(name: string): UploadLike | undefined }>;
}

interface DataErrorLike extends Error {
  code: string;
  details: unknown;
}

interface DataRouteContext {
  body?: unknown;
  request: DataRequest;
}

interface DataRouteApp {
  state: { clearRuntimeCaches?: () => void };
  addExceptionHandler(
    errorClass: new (...args: never[]) => Error,
    handler: (request: DataRequest, error: DataErrorLike) => unknown,
  ): unknown;
  get(path: string, handler: (ctx: DataRouteContext) => unknown): unknown;
  post(path: string, handler: (request: DataRequest) => unknown): unknown;
  post(path: string, options: { body?: { required?: boolean } }, handler: (ctx: { body: unknown }) => unknown): unknown;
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

export function register(app: DataRouteApp): void {
  app.addExceptionHandler(dataStore.DataError as unknown as new (...args: never[]) => Error, (_request, error) => {
    const status = ['data_changed', 'data_busy', 'target_not_empty'].includes(error.code) ? 409 : 400;
    return new JSONResponse({
      detail: error.message,
      error: error.message,
      code: error.code,
      details: error.details,
    }, { status_code: status });
  });

  app.get('/api/data/status', () => dataStore.status());

  app.post('/api/data/import', { body: { required: true } }, ({ body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['source', 'target']);
    if (Object.keys(payload).some((k) => !allowed.has(k)) || typeof payload.source !== 'string' || !payload.source.trim()) {
      throw new Error('请提供旧数据目录或 ZIP 的 source 路径');
    }
    if (Object.hasOwn(payload, 'target') && (typeof payload.target !== 'string' || !payload.target.trim())) {
      throw new Error('target 必须是新的空数据目录路径');
    }
    return (dataStore.importData as unknown as (src: string, target: string | null) => unknown)(
      payload.source,
      typeof payload.target === 'string' ? payload.target : null,
    );
  });

  app.post('/api/data/export', { body: { required: true } }, ({ body }) => {
    const payload = asRecord(body);
    const allowed = new Set(['destination']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('数据导出只接受 destination 输出路径');
    }
    if (Object.hasOwn(payload, 'destination') && (typeof payload.destination !== 'string' || !payload.destination.trim())) {
      throw new Error('destination 必须是 ZIP 输出路径');
    }
    return (dataStore.exportData as unknown as (dest: string | null) => unknown)(
      typeof payload.destination === 'string' ? payload.destination : null,
    );
  });

  app.post('/api/data/clear', { body: { required: false } }, ({ body = {} }) => {
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    if (!payload) throw new Error('清空请求体必须是 JSON 对象');
    const allowed = new Set(['include_projects', 'include_credentials', 'include_maintenance_locks', 'expected_data_id']);
    if (Object.keys(payload).some((k) => !allowed.has(k))) {
      throw new Error('清空接口仅接受 include_projects、include_credentials、include_maintenance_locks 和 expected_data_id');
    }
    for (const key of ['include_projects', 'include_credentials', 'include_maintenance_locks']) {
      if (Object.hasOwn(payload, key) && typeof payload[key] !== 'boolean') {
        throw new Error(`${key} 必须是布尔值`);
      }
    }
    if (Object.hasOwn(payload, 'expected_data_id') && payload.expected_data_id !== null && typeof payload.expected_data_id !== 'string') {
      throw new Error('expected_data_id 必须是字符串');
    }
    const receipt = (dataStore.clearData as unknown as (opts: Record<string, unknown>) => unknown)({
      includeProjects: Boolean(payload.include_projects),
      includeCredentials: Boolean(payload.include_credentials),
      includeMaintenanceLocks: Boolean(payload.include_maintenance_locks),
      expectedDataId: Object.hasOwn(payload, 'expected_data_id') ? (payload.expected_data_id as string | null) : null,
    });
    app.state.clearRuntimeCaches?.();
    return receipt;
  });

  app.get('/api/data/exports/{export_id}', ({ request }) => {
    const file = dataStore.downloadFile(request.path_params.export_id);
    return new TypedFileResponse(String(file), { filename: basename(String(file)), media_type: 'application/zip' });
  });

  app.get('/api/system/patch-status', () => patchUpdate.readCurrentStatus());

  app.post('/api/system/apply-patch', async (request) => {
    const contentType = (request.headers.get('content-type', '') || '').toLowerCase();
    if (!contentType.includes('multipart/form-data')) {
      throw new Error('请通过 multipart/form-data 上传增量更新 ZIP 文件');
    }
    const form = await request.form({ maxFiles: 1, maxFields: 4, maxFileSize: 40 * 1024 * 1024 });
    const upload = form.get('file');
    if (!upload?.isUpload) {
      throw new Error('请选择要上传的增量更新 ZIP 文件');
    }
    const filename = basename(upload.filename || 'incremental.zip');
    const suffix = extname(filename).toLowerCase() || '.zip';
    const folder = join(paths.localPath(), 'patches');
    mkdirSync(folder, { recursive: true });
    const tempPath = join(folder, `patch-${randomUUID().replaceAll('-', '')}${suffix}`);
    try {
      const data = await upload.read();
      if (data.length > 40 * 1024 * 1024) {
        throw new Error('上传包体积超过 40MB 上限（请上传轻量增量包 autoSkill-Incremental.zip，而非 240MB+ 完整离线包）');
      }
      writeFileSync(tempPath, data);
      return patchUpdate.applyPatchZip(tempPath);
    } finally {
      await upload.close?.();
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch { /* ignore */ }
    }
  });
}
