// Sync, conflict resolution and error-pack download HTTP routes.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import * as database from '../database.mjs';
import * as executionInputs from '../execution-inputs.mjs';
import * as failureArchive from '../failure-archive.mjs';
import { isFile } from '../files.mjs';
import * as paths from '../paths.mjs';
import * as share from '../share.mjs';
import * as syncConflicts from '../sync-conflicts.mjs';
import * as syncImport from '../sync-import.mjs';
import { FileResponse, HttpException } from './http.mjs';

const EXPORT_ID = /^[a-f0-9]{32}$/;

function exportIndexFile(exportId) {
  if (typeof exportId !== 'string' || !EXPORT_ID.test(exportId)) {
    throw new HttpException(404, '同步导出标识无效');
  }
  return join(paths.localPath(), 'sync', 'exports-index', `${exportId}.json`);
}

function registerExport(result, exportId = randomUUID().replaceAll('-', '')) {
  const file = String(result.file || result.path || '');
  const receipt = {
    ...result,
    file,
    export_id: exportId,
    download_url: `/api/sync/exports/${exportId}`,
    created_at: database.now(),
  };
  executionInputs.writeJson(exportIndexFile(exportId), receipt);
  return receipt;
}

function normalizeExportRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('导出参数必须是 JSON 对象');
  }
  const projectIds = body.project_ids;
  const projectId = body.project_id;
  let chosen = null;
  if (projectIds !== undefined && projectIds !== null) {
    if (!Array.isArray(projectIds) || projectIds.some((pid) => typeof pid !== 'string' || !pid.trim())) {
      throw new Error('project_ids 必须是项目标识数组');
    }
    chosen = projectIds.map((pid) => pid.trim());
  } else if (projectId !== undefined && projectId !== null) {
    if (typeof projectId !== 'string' || !projectId.trim()) {
      throw new Error('project_id 必须是有效的项目标识');
    }
    chosen = [projectId.trim()];
  }
  const caseIds = body.case_ids ?? null;
  if (caseIds !== null && typeof caseIds !== 'object') {
    throw new Error('case_ids 必须是数组或按项目分组的对象');
  }
  const includeEnvironments = body.include_environments ?? true;
  const includeAccounts = body.include_accounts ?? true;
  if (typeof includeEnvironments !== 'boolean' || typeof includeAccounts !== 'boolean') {
    throw new Error('include_environments 与 include_accounts 必须是布尔值');
  }
  return [chosen, caseIds, includeEnvironments, includeAccounts];
}

function resolveExportFile(exportId) {
  const index = exportIndexFile(exportId);
  if (!isFile(index)) {
    throw new HttpException(404, '找不到对应的同步导出包，请重新导出');
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(index, 'utf8'));
  } catch {
    throw new HttpException(404, '同步导出记录已损坏，请重新导出');
  }
  const file = String(receipt.file || receipt.path || '');
  if (!isFile(file)) {
    throw new HttpException(404, '同步导出文件已不存在，请重新导出');
  }
  return file;
}

async function importMultipart(request) {
  const form = await request.form();
  const upload = form.get('file');
  if (!upload?.isUpload) {
    throw new Error('请上传名为 file 的同步包文件');
  }
  const filename = basename(upload.filename || 'upload.zip');
  const suffix = extname(filename).toLowerCase() || '.zip';
  const folder = join(paths.localPath(), 'sync', 'uploads');
  mkdirSync(folder, { recursive: true });
  const tempPath = join(folder, `upload-${randomUUID().replaceAll('-', '')}${suffix}`);
  try {
    const data = await upload.read();
    writeFileSync(tempPath, data);
    return syncImport.importFile(tempPath, { sourceName: filename });
  } finally {
    await upload.close?.();
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

async function importJsonRequest(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw new Error('请求体必须是有效的 JSON 或 multipart 表单');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('导入参数必须是对象');
  }
  const source = body.file_path || body.source;
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error('请提供 file_path 文件路径或上传同步包');
  }
  return syncImport.importFile(source.trim());
}

export function register(app) {
  app.get('/api/sync', () => syncImport.status());

  app.post('/api/sync/scan', () => {
    const folder = paths.syncDir();
    return folder ? syncImport.scan(folder) : { scanned: 0, imported: [], deferred: [], skipped: [], errors: [], directory: null };
  });

  app.post('/api/sync/export', { body: { default: {} } }, ({ body }) => {
    const [chosen, caseIds, includeEnvironments, includeAccounts] = normalizeExportRequest(body || {});
    const exportId = randomUUID().replaceAll('-', '');
    const targetPath = join(paths.localPath(), 'exports', `sync-${exportId}.zip`);
    const packed = share.packSync(targetPath, chosen, {
      caseIds,
      includeEnvironments,
      includePlatformAccounts: includeAccounts,
    });
    return registerExport(packed, exportId);
  });

  app.get('/api/sync/exports/{export_id}', ({ request }) => {
    const file = resolveExportFile(request.path_params.export_id);
    return new FileResponse(file, { filename: basename(file), media_type: 'application/zip' });
  });

  app.post('/api/sync/import', async (request) => {
    const contentType = (request.headers.get('content-type', '') || '').toLowerCase();
    if (contentType.includes('multipart/form-data')) {
      return await importMultipart(request);
    }
    return await importJsonRequest(request);
  });

  app.get('/api/sync/conflicts', (request) => ({
    items: syncConflicts.listConflicts({ status: request.query_params.get('status') || '' }),
  }));

  app.get('/api/sync/conflicts/{conflict_id}', ({ request }) => {
    try {
      return syncConflicts.getConflict(request.path_params.conflict_id);
    } catch (error) {
      if (error instanceof syncConflicts.ConflictNotFoundError) {
        throw new HttpException(404, error.message);
      }
      throw error;
    }
  });

  app.post('/api/sync/conflicts/{conflict_id}/resolve', { body: { required: true } }, ({ request, body }) => {
    try {
      return syncConflicts.resolve(request.path_params.conflict_id, body);
    } catch (error) {
      if (error instanceof syncConflicts.ConflictNotFoundError) {
        throw new HttpException(404, error.message);
      }
      throw error;
    }
  });

  app.get('/api/sync/conflicts/{conflict_id}/export-both', ({ request }) => {
    try {
      const result = syncConflicts.exportBoth(request.path_params.conflict_id);
      const file = typeof result === 'string' ? result : result.path;
      return new FileResponse(file, { filename: basename(file), media_type: 'application/zip' });
    } catch (error) {
      if (error instanceof syncConflicts.ConflictNotFoundError) {
        throw new HttpException(404, error.message);
      }
      throw error;
    }
  });

  app.get('/api/runs/{run_id}/error-pack', ({ request }) => {
    try {
      const result = failureArchive.buildZip(request.path_params.run_id);
      const file = typeof result === 'string' ? result : result.path;
      return new FileResponse(file, { filename: basename(file), media_type: 'application/zip' });
    } catch (error) {
      if (error instanceof failureArchive.RunNotFoundError) {
        throw new HttpException(404, error.message);
      }
      throw error;
    }
  });
}
