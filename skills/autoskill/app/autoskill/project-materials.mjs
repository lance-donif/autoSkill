// Project materials inventory, knowledge editing/uploading, and safe material exports.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, posix, relative, resolve as resolvePath } from 'node:path';
import { now } from './database.mjs';
import * as domain from './domain.mjs';
import { atomicWrite, isFile, isInside, } from './files.mjs';
import { relativePath as checkKnowledgeRelativePath } from './knowledge.mjs';
import { withProjectLock } from './locking.mjs';
import { withWorkspace, workspace } from './paths.mjs';
import { getProject, projectPath } from './projects.mjs';
import { packFull } from './share.mjs';

export const CATEGORIES = Object.freeze(['knowledge', 'requirements', 'cases', 'api', 'skills', 'exports', 'all']);
export const TEXT_SUFFIXES = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.html', '.xml', '.mjs', '.js', '.py']);
export const KNOWLEDGE_TITLES = Object.freeze({
  'knowledge/index.md': '知识库总览',
  'knowledge/flows.md': '业务流与上下游依赖',
  'knowledge/glossary.md': '名词词典',
  'knowledge/routes.md': '页面路径',
  'knowledge/quirks.md': '系统坑点',
});

function isSymlink(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(info?.isSymbolicLink());
}

function safeRelPath(rel) {
  const raw = String(rel || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!raw || raw.includes('\0') || /^[a-z]:/i.test(raw)) throw new Error('文件路径无效');
  const parts = raw.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error('文件路径不能越界');
  return parts.join('/');
}

function classifyCategory(rel) {
  const clean = safeRelPath(rel);
  if (clean.startsWith('knowledge/')) return 'knowledge';
  if (clean.startsWith('requirements/') || clean.startsWith('docs/')) return 'requirements';
  if (clean.startsWith('api/') || clean.includes('openapi')) return 'api';
  if (clean.startsWith('skills/')) return 'skills';
  if (clean.startsWith('exports/') || clean === 'cases.xlsx' || clean === 'cases.csv') return 'exports';
  if (clean === 'cases.json' || clean.startsWith('cases/')) return 'cases';
  return 'all';
}

function inferTitle(rel, fullPath) {
  if (Object.hasOwn(KNOWLEDGE_TITLES, rel)) return KNOWLEDGE_TITLES[rel];
  const ext = extname(rel).toLowerCase();
  if (ext === '.md' && isFile(fullPath)) {
    try {
      const firstLine = readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0].trim();
      if (firstLine.startsWith('# ')) return firstLine.slice(2).trim();
    } catch {
      // Fall back to basename.
    }
  }
  return posix.basename(rel);
}

function fileDigest(fullPath) {
  return createHash('sha256').update(readFileSync(fullPath)).digest('hex');
}

export function inventory(projectId, { category = 'all', root = workspace() } = {}) {
  getProject(projectId, { root });
  const projectDir = projectPath(projectId, root);
  const rootReal = resolvePath(projectDir);
  if (category && !CATEGORIES.includes(category)) {
    throw new Error(`不支持的资料分类：${category}`);
  }
  const items = [];
  const skipTop = new Set(['domain', '.git', 'node_modules', '__pycache__']);

  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(current, entry.name);
      if (isSymlink(full) || !isInside(rootReal, full)) continue;
      const rel = relative(rootReal, full).replaceAll('\\', '/');
      if (skipTop.has(rel.split('/')[0])) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const cat = classifyCategory(rel);
        if (category !== 'all' && cat !== category) continue;
        const st = statSync(full);
        const ext = extname(rel).toLowerCase();
        items.push({
          path: rel,
          category: cat,
          title: inferTitle(rel, full),
          size: st.size,
          updated_at: new Date(st.mtimeMs).toISOString(),
          is_text: TEXT_SUFFIXES.has(ext),
          sha256: fileDigest(full),
        });
      }
    }
  };
  walk(rootReal);
  return { project_id: projectId, category: category || 'all', items };
}

export function fileFor(projectId, category = 'all', relPath = '', { root = workspace() } = {}) {
  getProject(projectId, { root });
  if (category && !CATEGORIES.includes(category)) {
    throw new Error(`不支持的资料分类：${category}`);
  }
  const clean = safeRelPath(relPath);
  const projectDir = resolvePath(projectPath(projectId, root));
  const full = join(projectDir, ...clean.split('/'));
  if (!isInside(projectDir, full) || isSymlink(full) || !isFile(full)) {
    throw new Error(`项目资料不存在：${clean}`);
  }
  if (category !== 'all' && classifyCategory(clean) !== category) {
    throw new Error(`资料分类不匹配：${clean}`);
  }
  const st = statSync(full);
  const ext = extname(clean).toLowerCase();
  const isText = TEXT_SUFFIXES.has(ext);
  const bytes = readFileSync(full);
  return {
    project_id: projectId,
    path: clean,
    category: classifyCategory(clean),
    title: inferTitle(clean, full),
    size: st.size,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    is_text: isText,
    content: isText ? bytes.toString('utf8') : null,
    bytes,
    file_path: full,
  };
}

export function writeKnowledge(projectId, path, content, expectedHash = null, root = workspace()) {
  getProject(projectId, { root });
  const clean = safeRelPath(path);
  const inner = clean.startsWith('knowledge/') ? clean.slice('knowledge/'.length) : clean;
  const validatedInner = checkKnowledgeRelativePath(inner);
  if (extname(validatedInner).toLowerCase() !== '.md') {
    throw new Error('知识库仅支持写入 Markdown 文件');
  }
  const fullRel = `knowledge/${validatedInner}`;
  const projectDir = resolvePath(projectPath(projectId, root));
  const full = join(projectDir, ...fullRel.split('/'));
  if (!isInside(projectDir, full) || isSymlink(full)) {
    throw new Error('知识文件路径无效');
  }
  const body = typeof content === 'string' ? content : Buffer.from(content).toString('utf8');
  return withProjectLock(projectId, () => {
    if (expectedHash && isFile(full)) {
      const currentHash = fileDigest(full);
      if (currentHash !== expectedHash) {
        throw new Error('知识文件已被其他任务修改，请刷新后重试');
      }
    }
    const buf = Buffer.from(body, 'utf8');
    mkdirSync(dirname(full), { recursive: true });
    atomicWrite(full, buf);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    try {
      withWorkspace(root, () => {
        const head = domain.manifest(projectId, null)?.head ?? null;
        const staged = domain.stage(projectId, { [fullRel]: buf }, head, 'knowledge-write', { path: fullRel });
        domain.publish(projectId, staged.stage_id, { allowDisjoint: true });
      });
    } catch {
      // Domain publication is best-effort for workspace compatibility.
    }
    return {
      project_id: projectId,
      path: fullRel,
      size: buf.length,
      sha256,
      updated_at: now(),
    };
  }, root);
}

export async function uploadKnowledge(projectId, filename, source, { root = workspace() } = {}) {
  getProject(projectId, { root });
  const base = basename(String(filename || '').trim());
  if (!base || base.startsWith('.')) throw new Error('知识文件名无效');
  const validated = checkKnowledgeRelativePath(base);
  if (extname(validated).toLowerCase() !== '.md') {
    throw new Error('知识库上传只支持 .md 文件');
  }
  let data;
  if (typeof source === 'string' || Buffer.isBuffer(source) || source instanceof Uint8Array) {
    data = Buffer.isBuffer(source) ? source : Buffer.from(source, 'utf8');
  } else if (source && typeof source.arrayBuffer === 'function') {
    data = Buffer.from(await source.arrayBuffer());
  } else if (source && Symbol.asyncIterator in source) {
    const chunks = [];
    for await (const chunk of source) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    data = Buffer.concat(chunks);
  } else {
    throw new TypeError('不支持的上传内容类型');
  }
  return writeKnowledge(projectId, `knowledge/${validated}`, data.toString('utf8'), null, root);
}

export function exportFile(projectId, category, relPath, targetPath, { root = workspace() } = {}) {
  const info = fileFor(projectId, category, relPath, { root });
  const destination = resolvePath(String(targetPath));
  mkdirSync(dirname(destination), { recursive: true });
  atomicWrite(destination, info.bytes);
  return {
    project_id: projectId,
    path: info.path,
    target: destination,
    size: info.size,
    sha256: info.sha256,
  };
}

export function exportProject(projectId, targetPath, { root = workspace() } = {}) {
  return packFull(targetPath, [projectId], { root });
}

export function exportShare(projectId, targetPath, { syncOnly = false, root = workspace() } = {}) {
  return packFull(targetPath, [projectId], { syncOnly, root });
}

export const file_for = fileFor;
export const write_knowledge = writeKnowledge;
export const upload_knowledge = uploadKnowledge;
export const export_file = exportFile;
export const export_project = exportProject;
export const export_share = exportShare;
