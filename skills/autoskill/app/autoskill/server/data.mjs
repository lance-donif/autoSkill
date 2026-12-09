// Data management routes operate on complete roots and do not replace the running program.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import * as dataStore from '../data-store.mjs';
import * as patchUpdate from '../patch-update.mjs';
import * as paths from '../paths.mjs';
import { FileResponse, JSONResponse } from './http.mjs';

export function register(app) {
  app.addExceptionHandler(dataStore.DataError, (_request, error) => {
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
    const allowed = new Set(['source', 'target']);
    if (Object.keys(body).some((k) => !allowed.has(k)) || typeof body.source !== 'string' || !body.source.trim()) {
      throw new Error('请提供旧数据目录或 ZIP 的 source 路径');
    }
    if (Object.hasOwn(body, 'target') && (typeof body.target !== 'string' || !body.target.trim())) {
      throw new Error('target 必须是新的空数据目录路径');
    }
    return dataStore.importData(body.source, body.target ?? null);
  });

  app.post('/api/data/export', { body: { required: true } }, ({ body }) => {
    const allowed = new Set(['destination']);
    if (Object.keys(body).some((k) => !allowed.has(k))) {
      throw new Error('数据导出只接受 destination 输出路径');
    }
    if (Object.hasOwn(body, 'destination') && (typeof body.destination !== 'string' || !body.destination.trim())) {
      throw new Error('destination 必须是 ZIP 输出路径');
    }
    return dataStore.exportData(body.destination ?? null);
  });

  app.post('/api/data/clear', { body: { required: false } }, ({ body = {} }) => {
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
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
    const receipt = dataStore.clearData({
      includeProjects: Boolean(payload.include_projects),
      includeCredentials: Boolean(payload.include_credentials),
      includeMaintenanceLocks: Boolean(payload.include_maintenance_locks),
      expectedDataId: Object.hasOwn(payload, 'expected_data_id') ? payload.expected_data_id : null,
    });
    app.state.clearRuntimeCaches?.();
    return receipt;
  });

  app.get('/api/data/exports/{export_id}', ({ request }) => {
    const file = dataStore.downloadFile(request.path_params.export_id);
    return new FileResponse(file, { filename: basename(String(file)), media_type: 'application/zip' });
  });

  app.get('/api/system/patch-status', () => patchUpdate.readCurrentStatus());

  app.post('/api/system/apply-patch', async (request) => {
    const contentType = (request.headers.get('content-type', '') || '').toLowerCase();
    if (!contentType.includes('multipart/form-data')) {
      throw new Error('请通过 multipart/form-data 上传增量更新 ZIP 文件');
    }
    const form = await request.form();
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
