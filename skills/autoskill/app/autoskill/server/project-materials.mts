// Project materials, ID-addressed editable knowledge, and downloadable project-share endpoints.
import { textOrEmpty } from '../core/text.mts';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import * as contextServiceModule from '../context-service.mts';
import * as dataRefs from '../data-refs.mts';
import * as dataStore from '../data-store.mts';
import * as database from '../database.mts';
import { isDirectory, isFile, isInside } from '../files.mts';
import * as knowledgeMod from '../knowledge.mts';
import { withNamedLock, withProjectLock } from '../locking.mts';
import * as paths from '../paths.mts';
import * as projects from '../projects.mts';
import * as share from '../share.mts';
import { packZip } from '../zip.mts';
import { FileResponse, HttpException } from './http.mts';

const CATEGORIES = ['knowledge', 'testcases', 'reports'];
const TEXT_SUFFIXES = new Set(['.md', '.txt', '.json', '.csv', '.yaml', '.yml']);
const FILE_ID = /^[a-f0-9]{64}$/;
const MAX_SHARE_UPLOAD_BYTES = 50 * 1024 * 1024;
const KNOWLEDGE_TITLES: Record<string, string> = {
  'index.md': '知识总览',
  'glossary.md': '名词词典',
  'routes.md': '页面路径',
  'quirks.md': '系统坑点',
  'business-rules.md': '业务规则',
  'data-dictionary.md': '数据字典',
  'historical-defects.md': '历史缺陷',
  'test-accounts.md': '测试账号',
  'test-data-rules.md': '测试数据规则',
  'user-roles.md': '用户角色',
};

interface DigestCacheEntry {
  stamp: string;
  sha256: string;
}

interface MaterialMeta {
  reference: string;
  category: string;
  name: string;
}

interface MaterialEntry {
  id: string;
  category: string;
  name: string;
  bytes: number;
  sha256: string;
  text: boolean;
  historical: boolean;
  download_url: string;
  reference: string;
  title?: string;
}

interface StatLike {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface UploadFormFile {
  isUpload?: boolean;
  filename?: string;
  size: number;
  data: Buffer;
}

interface MaterialsRequest {
  path_params: Record<string, string>;
  query_params: { get(name: string, fallback?: string): string | null };
  headers: { get(name: string): string | undefined };
  form(options?: Record<string, unknown>): Promise<{ get(name: string): UploadFormFile | undefined }>;
  stream(): AsyncIterable<Buffer>;
  _req?: { pause?: () => void };
}

interface MaterialsRouteApp {
  get(path: string, handler: ((request: MaterialsRequest) => unknown) | ((ctx: { request: MaterialsRequest }) => unknown)): unknown;
  get(path: string, options: { query: Record<string, unknown> }, handler: (ctx: { request: MaterialsRequest; category: string | null }) => unknown): unknown;
  post(path: string, handler: ((request: MaterialsRequest) => unknown) | ((ctx: { request: MaterialsRequest }) => unknown)): unknown;
  post(path: string, options: { query?: Record<string, unknown>; body?: { required?: boolean } }, handler: (ctx: { request: MaterialsRequest; body: unknown; expected_workspace?: string | null }) => unknown): unknown;
  put(path: string, options: { query?: Record<string, unknown>; body?: { required?: boolean } }, handler: (ctx: { request: MaterialsRequest; body: unknown; expected_workspace?: string | null }) => unknown): unknown;
  delete(path: string, options: { query?: Record<string, unknown>; body?: { required?: boolean } }, handler: (ctx: { request: MaterialsRequest; body?: unknown; expected_workspace?: string | null; expected_hash?: string | null }) => unknown): unknown;
}

const TypedHttpException = HttpException as unknown as new (statusCode: number, detail?: string | null) => Error;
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

const digestCache = new Map<string, DigestCacheEntry>();
const materialRefIndex = new Map<string, Map<string, MaterialMeta>>();

function indexScopeKey(projectId: string): string {
  return `${resolve(paths.workspace())}\0${projectId}`;
}

function getProjectIndex(projectId: string, { create = false }: { create?: boolean } = {}): Map<string, MaterialMeta> | null {
  const key = indexScopeKey(projectId);
  let bucket = materialRefIndex.get(key);
  if (!bucket && create) {
    if (materialRefIndex.size >= 128) {
      const oldest = materialRefIndex.keys().next().value;
      if (oldest !== undefined) materialRefIndex.delete(oldest);
    }
    bucket = new Map();
    materialRefIndex.set(key, bucket);
  }
  return bucket ?? null;
}

function statStamp(st: StatLike): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function digestFile(file: string, knownStat: StatLike | null = null): string {
  const resolved = resolve(file);
  const st = knownStat ?? statSync(resolved);
  const stamp = statStamp(st);
  const cached = digestCache.get(resolved);
  if (cached && cached.stamp === stamp) return cached.sha256;
  const sha256 = createHash('sha256').update(readFileSync(resolved)).digest('hex');
  if (digestCache.size >= 4096 && !digestCache.has(resolved)) {
    const oldest = digestCache.keys().next().value;
    if (oldest !== undefined) digestCache.delete(oldest);
  }
  digestCache.set(resolved, { stamp, sha256 });
  return sha256;
}

function knowledgeTitle(file: string, name: string): string {
  if ((name.split('/', 1)[0] ?? '').toLowerCase() === 'raw') return basename(name);
  if (extname(file).toLowerCase() === '.md') {
    try {
      const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      for (const line of text.split(/\r?\n/)) {
        const stripped = line.trim();
        if (!stripped) continue;
        if (stripped.startsWith('# ')) {
          const heading = stripped.slice(2).trim();
          if (heading && !/^[A-Za-z0-9_.-]+$/.test(heading)) return heading;
        }
        break;
      }
    } catch {
      // Fall back to default title.
    }
  }
  const lower = basename(file).toLowerCase();
  return KNOWLEDGE_TITLES[lower] || (extname(file).toLowerCase() === '.md' ? basename(file, extname(file)) : basename(file));
}

function walkProjectFiles(folder: string): string[] {
  if (!isDirectory(folder)) return [];
  const root = resolve(paths.workspace());
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const lst = lstatSync(full, { throwIfNoEntry: false });
      if (!lst) continue;
      if (lst.isSymbolicLink() || !isInside(root, resolve(full))) {
        throw new Error('项目资料不能包含指向数据目录外的链接');
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(folder);
  return out;
}

function legacyReports(projectId: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const runRows = database.rows('SELECT id FROM runs WHERE project_id = ? AND delete_requested = 0', [projectId] as never[]) as Array<{ id: string }>;
  for (const row of runRows) {
    const folder = join(paths.localPath(), 'runs', row.id, 'test-report');
    if (isDirectory(folder)) out.push([`历史任务/run_${row.id}`, folder]);
  }
  const trFolder = join(paths.localPath(), 'task-reports');
  if (isDirectory(trFolder)) {
    for (const dir of readdirSync(trFolder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!dir.isDirectory()) continue;
      const snapFile = join(trFolder, dir.name, 'snapshot.json');
      if (!isFile(snapFile)) continue;
      try {
        const value = JSON.parse(readFileSync(snapFile, 'utf8')) as { project_id?: string };
        if (value.project_id === projectId) {
          out.push([`历史任务/${dir.name}`, join(trFolder, dir.name)]);
        }
      } catch {
        // Ignore malformed snapshot.
      }
    }
  }
  const projReports = join(paths.localPath(), 'reports', projectId);
  if (isDirectory(projReports)) out.push(['历史汇总', projReports]);
  return out;
}

function makeEntry(projectId: string, category: string, file: string, name: string, { historical = false }: { historical?: boolean } = {}): MaterialEntry {
  const reference = String(dataRefs.store(file));
  const identity = createHash('sha256').update(reference, 'utf8').digest('hex');
  const st = statSync(file);
  const entry: MaterialEntry = {
    id: identity,
    category,
    name,
    bytes: st.size,
    sha256: digestFile(file, st),
    text: TEXT_SUFFIXES.has(extname(file).toLowerCase()),
    historical,
    download_url: `/api/project-materials/${encodeURIComponent(projectId)}/files/${identity}`,
    reference,
  };
  if (category === 'knowledge') entry.title = knowledgeTitle(file, name);
  getProjectIndex(projectId, { create: true })!.set(identity, { reference, category, name });
  return entry;
}

function inventory(projectId: string, category: string | null = null) {
  return withProjectLock(projectId, () => {
    const root = String(projects.path(projectId));
    const info = projects.get(projectId) as { id: string; name: string; base_url: string };
    if (category !== null && category !== undefined && !CATEGORIES.includes(category)) {
      throw new Error('项目资料分类无效');
    }
    const bucket = getProjectIndex(projectId, { create: true })!;
    if (!category) {
      bucket.clear();
    } else {
      for (const [id, meta] of bucket.entries()) {
        if (meta.category === category) bucket.delete(id);
      }
    }
    const items: MaterialEntry[] = [];
    const cats = category ? [category] : CATEGORIES;
    for (const kind of cats) {
      const folder = join(root, kind);
      for (const file of walkProjectFiles(folder)) {
        items.push(makeEntry(projectId, kind, file, relative(folder, file).replaceAll('\\', '/')));
      }
    }
    if (category === null || category === undefined || category === 'reports') {
      for (const [prefix, folder] of legacyReports(projectId)) {
        for (const file of walkProjectFiles(folder)) {
          items.push(makeEntry(projectId, 'reports', file, `${prefix}/${relative(folder, file).replaceAll('\\', '/')}`, { historical: true }));
        }
      }
    }
    return {
      project: { id: info.id, name: info.name, base_url: info.base_url },
      root: String(root),
      data_root: String(paths.workspace()),
      directories: Object.fromEntries(CATEGORIES.map((k) => [k, join(root, k)])),
      items,
      counts: Object.fromEntries(CATEGORIES.map((k) => [k, items.filter((i) => i.category === k).length])),
      note: '知识库与用例直接读取项目原文件；新报告保存在 reports，旧报告原路径和字节保留。',
    };
  });
}

function resolveMaterialEntry(projectId: string, identity: unknown, { category = null }: { category?: string | null } = {}): MaterialMeta & { id: string; file: string } {
  const invalidMsg = category === 'knowledge' ? '知识文件标识无效' : '资料文件标识无效';
  const missingMsg = category === 'knowledge' ? '知识文件不存在或已移除' : '资料文件不存在或已移除';
  if (typeof identity !== 'string' || !FILE_ID.test(identity)) {
    throw new Error(invalidMsg);
  }
  const tryCached = (): (MaterialMeta & { id: string; file: string }) | null => {
    const hit = getProjectIndex(projectId)?.get(identity);
    if (!hit || (category && hit.category !== category)) return null;
    try {
      const resolved = String(dataRefs.resolve(hit.reference));
      if (isFile(resolved)) return { ...hit, id: identity, file: resolved };
    } catch {
      // Stale reference; fall through to refresh.
    }
    getProjectIndex(projectId)?.delete(identity);
    return null;
  };
  const fast = tryCached();
  if (fast) return fast;
  inventory(projectId, category);
  const refreshed = tryCached();
  if (!refreshed) throw new Error(missingMsg);
  return refreshed;
}

function fileFor(projectId: string, identity: unknown): string {
  return resolveMaterialEntry(projectId, identity).file;
}

function knowledgePath(projectId: string, name: unknown): string {
  return String(knowledgeMod.filePath(projectId, typeof name === 'string' ? name.replace(/^knowledge\//, '') : name));
}

function atomicWriteKnowledgeFile(file: string, data: Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.knowledge-${randomUUID().replaceAll('-', '')}.tmp`);
  try {
    writeFileSync(temp, data);
    renameSync(temp, file);
  } finally {
    try {
      if (existsSync(temp)) unlinkSync(temp);
    } catch {
      // Ignore cleanup error.
    }
  }
}

function createKnowledge(projectId: string, name: unknown, content: unknown): MaterialEntry {
  if (typeof content !== 'string') throw new Error('知识内容需要是文字');
  return withProjectLock(projectId, () => {
    const file = knowledgePath(projectId, textOrEmpty(name));
    const baseKnowledge = join(projects.path(projectId), 'knowledge');
    const rel = relative(baseKnowledge, file).replaceAll('\\', '/');
    if ((rel.split('/', 1)[0] ?? '').toLowerCase() === 'raw') {
      throw new Error('原始资料只读');
    }
    if (extname(file).toLowerCase() !== '.md') {
      throw new Error('知识文件名需要以 .md 结尾');
    }
    if (isFile(file)) {
      throw new Error('知识文件已存在，请通过文件 ID 更新');
    }
    atomicWriteKnowledgeFile(file, Buffer.from(content, 'utf8'));
    database.markChanged();
    return makeEntry(projectId, 'knowledge', file, rel);
  }) as MaterialEntry;
}

function updateKnowledgeById(projectId: string, fileId: string, content: unknown, expectedHash: unknown): MaterialEntry {
  if (typeof content !== 'string') throw new Error('知识内容需要是文字');
  if (typeof expectedHash !== 'string' || !FILE_ID.test(expectedHash)) {
    throw new Error('知识内容版本无效，请重新读取文件');
  }
  const target = resolveMaterialEntry(projectId, fileId, { category: 'knowledge' });
  return withProjectLock(projectId, () => {
    if ((target.name.split('/', 1)[0] ?? '').toLowerCase() === 'raw') {
      throw new Error('原始资料只读');
    }
    if (extname(target.file).toLowerCase() !== '.md') {
      throw new Error('仅支持编辑 Markdown 知识文件');
    }
    const current = isFile(target.file) ? digestFile(target.file) : null;
    if (current === null) {
      getProjectIndex(projectId)?.delete(fileId);
      throw new Error('知识文件不存在或已移除');
    }
    if (current !== expectedHash) {
      throw new Error('知识文件已变化，请重新读取后再保存；原内容未覆盖');
    }
    atomicWriteKnowledgeFile(target.file, Buffer.from(content, 'utf8'));
    database.markChanged();
    return makeEntry(projectId, 'knowledge', target.file, target.name);
  }) as MaterialEntry;
}

function deleteKnowledgeById(projectId: string, fileId: string, expectedHash: unknown): { deleted: boolean; id: string; file: string } {
  if (typeof expectedHash !== 'string' || !FILE_ID.test(expectedHash)) {
    throw new Error('知识内容版本无效，请重新读取文件');
  }
  const target = resolveMaterialEntry(projectId, fileId, { category: 'knowledge' });
  return withProjectLock(projectId, () => {
    if ((target.name.split('/', 1)[0] ?? '').toLowerCase() === 'raw') {
      throw new Error('原始资料只读');
    }
    const current = isFile(target.file) ? digestFile(target.file) : null;
    if (current === null) {
      getProjectIndex(projectId)?.delete(fileId);
      throw new Error('知识文件不存在或已移除');
    }
    if (current !== expectedHash) {
      throw new Error('知识文件已变化，请重新读取后再保存；原内容未覆盖');
    }
    unlinkSync(target.file);
    digestCache.delete(resolve(target.file));
    getProjectIndex(projectId)?.delete(fileId);
    database.markChanged();
    return { deleted: true, id: fileId, file: `knowledge/${target.name}` };
  }) as { deleted: boolean; id: string; file: string };
}

function uploadKnowledge(projectId: string, filename: string, data: Buffer): MaterialEntry {
  if (!filename || filename.includes('/') || filename.includes('\\') || filename.startsWith('.')) {
    throw new Error('资料文件名无效');
  }
  const rel = `raw/${filename}`;
  return withProjectLock(projectId, () => {
    const file = knowledgePath(projectId, rel);
    if (existsSync(file)) throw new Error('原始资料已存在');
    atomicWriteKnowledgeFile(file, data);
    database.markChanged();
    return makeEntry(projectId, 'knowledge', file, rel);
  }) as MaterialEntry;
}

function exportTarget(prefix: string): [string, string] {
  const identity = `${prefix}-${randomUUID().replaceAll('-', '')}`;
  const folder = join(paths.localPath(), 'material-exports');
  mkdirSync(folder, { recursive: true });
  return [identity, join(folder, `${identity}.zip`)];
}

function exportFile(identity: string): string {
  if (typeof identity !== 'string' || !/^(?:materials|share)-[a-f0-9]{32}$/.test(identity)) {
    throw new Error('资料包标识无效');
  }
  const file = join(paths.localPath(), 'material-exports', `${identity}.zip`);
  const lst = lstatSync(file, { throwIfNoEntry: false });
  if (!lst?.isFile() || lst.isSymbolicLink() || !isInside(resolve(paths.workspace()), resolve(file))) {
    throw new Error('导出资料包不存在');
  }
  return file;
}

function exportReceipt(identity: string, file: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const st = statSync(file);
  return {
    export_id: identity,
    file: String(file),
    bytes: st.size,
    sha256: digestFile(file, st),
    download_url: `/api/project-materials/exports/${identity}`,
    ...extra,
  };
}

function exportProjectArchive(projectId: string): Record<string, unknown> {
  const [identity, target] = exportTarget('materials');
  try {
    let manifest: { note?: string } | undefined;
    let records: Record<string, { sha256: string; bytes: number }> = {};
    withProjectLock(projectId, () => {
      const root = projects.path(projectId);
      const reports = join(root, 'reports');
      const reportDirs = isDirectory(reports)
        ? readdirSync(reports, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
        : [];
      const files: [string, string][] = walkProjectFiles(root).map((file) => [relative(root, file).replaceAll('\\', '/'), file]);
      const legacy = legacyReports(projectId) as [string, string][];
      for (const [prefix, folder] of legacy) {
        reportDirs.push(basename(folder));
        for (const file of walkProjectFiles(folder)) {
          files.push([`reports/${prefix}/${relative(folder, file).replaceAll('\\', '/')}`, file]);
        }
      }
      const acquireAndPack = (idx: number): unknown => {
        if (idx < reportDirs.length) {
          return withNamedLock('test-report', reportDirs[idx] as string, () => acquireAndPack(idx + 1));
        }
        records = {};
        const zipEntries = CATEGORIES.map((category) => ({ name: `${projectId}/${category}/`, data: Buffer.alloc(0) }));
        for (const [name, file] of files) {
          const key = `${projectId}/${name}`;
          const bytes = readFileSync(file);
          records[key] = { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
          zipEntries.push({ name: key, data: bytes });
        }
        manifest = {
          format: 'autoskill-project-materials',
          schema: 1,
          project_id: projectId,
          created_at: database.now(),
          files: records,
          includes_local_verification: false,
          note: '保留知识、用例、报告和领域版本原字节；这是资料归档，完整历史恢复请使用数据管理的整库导出。',
        } as { note?: string };
        zipEntries.push({ name: 'materials-manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') });
        writeFileSync(target, packZip(zipEntries));
        return undefined;
      };
      acquireAndPack(0);
    });
    return exportReceipt(identity, target, { files: Object.keys(records).length, note: manifest?.note ?? '' });
  } catch (error: unknown) {
    try {
      if (existsSync(target)) unlinkSync(target);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

function exportShareArchive(spec: Record<string, unknown>): Record<string, unknown> {
  const chosen = spec.project_ids ?? null;
  if (chosen !== null && (!Array.isArray(chosen) || chosen.some((v) => typeof v !== 'string' || !projects.ID.test(v)))) {
    throw new Error('请选择有效项目');
  }
  if (Object.hasOwn(spec, 'full') && typeof spec.full !== 'boolean') {
    throw new Error('完整包选项需要是布尔值');
  }
  const [identity, target] = exportTarget('share');
  try {
    const result = (spec.full ? share.packFull(target) : (share.pack as unknown as (t: string, c: unknown) => unknown)(target, chosen)) as Record<string, unknown>;
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(result)) {
      if (k !== 'file' && k !== 'bytes') extra[k] = v;
    }
    return exportReceipt(identity, target, extra);
  } catch (error: unknown) {
    try {
      if (existsSync(target)) unlinkSync(target);
    } catch {
      // Ignore cleanup error.
    }
    throw error;
  }
}

function selectedProjects(request: MaterialsRequest): Record<string, unknown>[] {
  const raw = request.query_params.get('projects', '');
  const selected = raw ? raw.split(',').filter(Boolean) : [];
  return (projects.listProjects() as { id: string; broken?: boolean }[]).filter(
    (p) => !p.broken && (!selected.length || selected.includes(p.id)),
  ) as unknown as Record<string, unknown>[];
}

function importSpec(spec: Record<string, unknown>): unknown {
  const source = spec.source;
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error('请提供运行 autoSkill 的本机 ZIP 路径，或选择文件上传');
  }
  const overwrite = spec.overwrite ?? false;
  if (typeof overwrite !== 'boolean') throw new Error('导入参数无效');
  return share.importPack(paths.expandHome(source), { overwrite });
}

export function register(app: MaterialsRouteApp): void {
  app.get('/api/project-materials', (request: MaterialsRequest) => ({
    projects: selectedProjects(request),
    data_root: String(paths.workspace()),
    layout: 'projects/<项目>/knowledge、testcases、reports',
  }));

  app.get('/api/project-materials/exports/{export_id}', ({ request }: { request: MaterialsRequest }) => {
    const file = exportFile(request.path_params.export_id ?? '');
    return new TypedFileResponse(file, { filename: basename(file), media_type: 'application/zip' });
  });

  app.get('/api/project-materials/{project_id}', {
    query: { category: { type: 'str', default: null } },
  }, ({ request, category }: { request: MaterialsRequest; category?: string | null }) => {
    const projectId = request.path_params.project_id ?? '';
    return (dataStore.selectedWorkspace as unknown as (w: unknown, fn?: (id: unknown) => unknown) => unknown)(null, (identity: unknown) => ({
      ...inventory(projectId, category ?? null),
      workspace_identity: identity,
    }));
  });

  app.get('/api/project-materials/{project_id}/files/{file_id}', ({ request }: { request: MaterialsRequest }) => {
    const file = fileFor(request.path_params.project_id ?? '', request.path_params.file_id ?? '');
    return new TypedFileResponse(file, { filename: basename(String(file)) });
  });

  app.post('/api/project-materials/{project_id}/export', ({ request }: { request: MaterialsRequest }) => (
    exportProjectArchive(request.path_params.project_id ?? '')
  ));

  app.post('/api/project-materials/{project_id}/knowledge', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, ({ request, body, expected_workspace: expectedWorkspace }: {
    request: MaterialsRequest;
    body?: unknown;
    expected_workspace?: string | null;
  }) => {
    const payload = asRecord(body);
    return dataStore.selectedWorkspace(expectedWorkspace ?? null, () => (
      createKnowledge(request.path_params.project_id ?? '', payload.name, payload.content)
    ));
  });

  app.post('/api/project-materials/{project_id}/knowledge/raw', async (request: MaterialsRequest) => {
    const projectId = request.path_params.project_id ?? '';
    const expectedWorkspace = request.query_params.get('expected_workspace');
    const form = await request.form({ maxFiles: 1, maxFields: 0, maxFileSize: 32 * 1024 * 1024 });
    const file = form.get('file');
    if (!file?.isUpload || !file.filename) {
      throw new Error('请选择资料文件');
    }
    if ((file.size ?? 0) > 32 * 1024 * 1024) {
      throw new Error('资料文件最大为 32 MiB');
    }
    return dataStore.selectedWorkspace(expectedWorkspace, () => uploadKnowledge(projectId, file.filename as string, file.data as Buffer));
  });

  app.get('/api/project-materials/{project_id}/knowledge/{file_id}', ({ request }: { request: MaterialsRequest }) => {
    const projectId = request.path_params.project_id ?? '';
    const fileId = request.path_params.file_id ?? '';
    const entry = resolveMaterialEntry(projectId, fileId, { category: 'knowledge' });
    const query = request.query_params;
    const tocParam = String(query.get('toc', '') || '').trim().toLowerCase();
    if (tocParam === '1' || tocParam === 'true') {
      return {
        ...((knowledgeMod.toc as unknown as (p: string, n: string) => Record<string, unknown>)(projectId, entry.name)),
        id: fileId,
      };
    }
    const sectionId = String(query.get('section_id', '') || '').trim() || null;
    const heading = String(query.get('heading', '') || '').trim() || null;
    if (sectionId || heading) {
      try {
        return {
          ...((knowledgeMod.readSection as unknown as (p: string, n: string, ref: string | null) => Record<string, unknown>)(projectId, entry.name, sectionId || heading)),
          id: fileId,
        };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes('不存在') || msg.includes('未在')) throw new TypedHttpException(404, msg);
        if (msg.includes('请提供') || msg.includes('无效') || msg.includes('链接')) throw new TypedHttpException(400, msg);
        throw error;
      }
    }
    const rawLength = Number.parseInt(query.get('length', '12000') ?? '12000', 10);
    const length = Math.max(1, Math.min(12000, Number.isFinite(rawLength) ? rawLength : 12000));
    return {
      ...((contextServiceModule.readKnowledge as unknown as (p: string, n: string, opts: Record<string, unknown>) => Record<string, unknown>)(projectId, entry.name, {
        offset: Number.parseInt(query.get('offset', '0') ?? '0', 10),
        length,
        contentRevision: query.get('revision'),
        allItems: false,
      })),
      id: fileId,
    };
  });

  app.put('/api/project-materials/{project_id}/knowledge/{file_id}', {
    query: { expected_workspace: { type: 'str', default: null } },
    body: { required: true },
  }, ({ request, body, expected_workspace: expectedWorkspace }: {
    request: MaterialsRequest;
    body?: unknown;
    expected_workspace?: string | null;
  }) => {
    const payload = asRecord(body);
    return dataStore.selectedWorkspace(expectedWorkspace ?? null, () => (
      updateKnowledgeById(request.path_params.project_id ?? '', request.path_params.file_id ?? '', payload.content, payload.expected_hash ?? null)
    ));
  });

  app.delete('/api/project-materials/{project_id}/knowledge/{file_id}', {
    query: {
      expected_workspace: { type: 'str', default: null },
      expected_hash: { type: 'str', default: null },
    },
    body: { required: false },
  }, ({ request, body = {}, expected_workspace: expectedWorkspace, expected_hash: queryHash }: {
    request: MaterialsRequest;
    body?: unknown;
    expected_workspace?: string | null;
    expected_hash?: string | null;
  }) => {
    const payload = asRecord(body);
    return dataStore.selectedWorkspace(expectedWorkspace ?? null, () => (
      deleteKnowledgeById(
        request.path_params.project_id ?? '',
        request.path_params.file_id ?? '',
        payload.expected_hash ?? queryHash ?? null,
      )
    ));
  });

  app.post('/api/shares/export', { body: { required: true } }, ({ body }: { body?: unknown }) => exportShareArchive(asRecord(body)));

  app.post('/api/shares/import', { body: { required: true } }, ({ body }: { body?: unknown }) => importSpec(asRecord(body)));

  app.post('/api/shares/upload', async (request: MaterialsRequest) => {
    const rawLength = Number.parseInt(request.headers.get('content-length') || '', 10);
    if (Number.isFinite(rawLength) && rawLength > MAX_SHARE_UPLOAD_BYTES) {
      throw new TypedHttpException(413, '上传文件过大（上限 50MB）');
    }
    const folder = join(paths.localPath(), 'share-imports');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `upload-${randomUUID().replaceAll('-', '')}.zip`);
    try {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of request.stream()) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_SHARE_UPLOAD_BYTES) {
          chunks.length = 0;
          request._req?.pause?.();
          throw new TypedHttpException(413, '上传文件过大（上限 50MB）');
        }
        chunks.push(chunk);
      }
      writeFileSync(file, Buffer.concat(chunks));
      return share.importPack(file, { overwrite: request.headers.get('x-autoskill-overwrite') === '1' });
    } finally {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        // Ignore cleanup error.
      }
    }
  });
}
