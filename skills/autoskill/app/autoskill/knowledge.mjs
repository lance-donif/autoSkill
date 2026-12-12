// Project Markdown files and their disposable SQLite search index.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, win32 } from 'node:path';
import * as dataRefs from './data-refs.mjs';
import { withConnection } from './database.mjs';
import { fileStamp, reusable } from './file-changes.mjs';
import { withProjectLock } from './locking.mjs';
import { projectPath } from './projects.mjs';

export const STARTER_FILES = Object.freeze({
  'index.md': (
    '# 知识库\n\n'
    + '- [业务流与上下游依赖](flows.md)\n'
    + '- [名词词典](glossary.md)\n'
    + '- [页面路径](routes.md)\n'
    + '- [系统坑点](quirks.md)\n'
  ),
  'flows.md': (
    '# 业务流与上下游依赖\n\n'
    + '- 模块入口与核心页面：\n'
    + '- 上游造数 -> 下游消费链与前置用例（TC-*）：\n'
    + '- 跨项目依赖与环境/账号约定：\n'
  ),
  'glossary.md': '# 名词词典\n',
  'routes.md': '# 页面路径\n',
  'quirks.md': '# 系统坑点\n',
});

const RESERVED_WIN = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function isReservedWinName(part) {
  const stem = part.split('.')[0].toUpperCase();
  return RESERVED_WIN.has(stem);
}

export function relativePath(name) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII control-character sanitization
  if (typeof name !== 'string' || !name || /[\\:*?"<>|\x00-\x1f]/.test(name)) {
    throw new Error('请提供知识文件的相对路径');
  }
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.endsWith(' ') || p.endsWith('.') || isReservedWinName(p))) {
    throw new Error('知识文件路径无效');
  }
  if (win32.isAbsolute(name)) throw new Error('知识文件路径无效');
  return posix.join(...parts);
}

function isSymlinkOrJunction(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(info?.isSymbolicLink());
}

function folder(projectId) {
  const project = projectPath(projectId);
  const root = join(project, 'knowledge');
  if (isSymlinkOrJunction(project) || isSymlinkOrJunction(root)) {
    throw new Error('知识目录不能包含链接');
  }
  return root;
}

export function filePath(projectId, name) {
  const rel = relativePath(name);
  const root = folder(projectId);
  const parts = rel.split('/');
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    if (isSymlinkOrJunction(cur)) throw new Error('知识文件路径不能包含链接');
  }
  return cur;
}

export function fileId(projectId, name) {
  const reference = dataRefs.store(filePath(projectId, name));
  return createHash('sha256').update(reference, 'utf8').digest('hex');
}

export function files(projectId) {
  const root = folder(projectId);
  const found = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (isSymlinkOrJunction(full)) throw new Error('知识文件路径不能包含链接');
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) {
        found.push([relative(root, full).split('\\').join('/'), full]);
      }
    }
  };
  visit(root);
  return found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export async function write(projectId, name, content, expectedHash = null) {
  const full = filePath(projectId, name);
  if (extname(full).toLowerCase() !== '.md') throw new Error('知识库只编辑 Markdown 文件');
  const materials = await import('./project-materials.mjs');
  return materials.writeKnowledge(projectId, `knowledge/${name}`, content, expectedHash);
}

function createIndex(connection) {
  const sql = "SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('kb_fts', 'kb_files')";
  if (connection.prepare(sql).get().count === 2) return;
  connection.exec('BEGIN IMMEDIATE');
  if (connection.prepare(sql).get().count !== 2) {
    connection.exec('DROP TABLE IF EXISTS kb_fts');
    connection.exec('DROP TABLE IF EXISTS kb_files');
    connection.exec('CREATE TABLE kb_files (project_id TEXT, path TEXT, stamp TEXT, PRIMARY KEY(project_id, path))');
    connection.exec("CREATE VIRTUAL TABLE kb_fts USING fts5(project_id UNINDEXED, path, title, body, tokenize='trigram')");
  }
  if (connection.isTransaction) connection.exec('COMMIT');
}

function refreshIndex(connection, projectId) {
  const cached = new Map(
    connection.prepare('SELECT path, stamp FROM kb_files WHERE project_id=?').all(projectId)
      .map((row) => [row.path, row.stamp]),
  );
  const replacements = [];
  for (const [name, file] of files(projectId)) {
    if (extname(file).toLowerCase() !== '.md') continue;
    const before = fileStamp(file);
    const stamp = JSON.stringify(before);
    if (cached.get(name) === stamp && reusable(before)) {
      cached.delete(name);
      continue;
    }
    cached.delete(name);
    const body = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (JSON.stringify(fileStamp(file)) !== stamp) {
      throw new Error('知识文件读取时发生变化，请重新搜索');
    }
    const firstLine = body.split(/\r?\n/, 1)[0].trim();
    const stem = posix.basename(name, extname(name));
    const title = firstLine.startsWith('# ') ? firstLine.slice(2).trim() : stem;
    replacements.push([projectId, name, title, body, stamp]);
  }
  if (!cached.size && !replacements.length) return;
  const delFts = connection.prepare('DELETE FROM kb_fts WHERE project_id=? AND path=?');
  const delFiles = connection.prepare('DELETE FROM kb_files WHERE project_id=? AND path=?');
  const insFts = connection.prepare('INSERT INTO kb_fts(project_id, path, title, body) VALUES (?, ?, ?, ?)');
  const insFiles = connection.prepare('INSERT OR REPLACE INTO kb_files(project_id, path, stamp) VALUES (?, ?, ?)');
  for (const name of cached.keys()) {
    delFts.run(projectId, name);
    delFiles.run(projectId, name);
  }
  for (const [pid, name, title, body, stamp] of replacements) {
    delFts.run(pid, name);
    insFts.run(pid, name, title, body);
    insFiles.run(pid, name, stamp);
  }
}

export function search(projectId, query, { limit = 50 } = {}) {
  const q = String(query ?? '').trim();
  const length = Array.from(q).length;
  if (!length || length > 500 || q.includes('\0')) {
    throw new Error('请输入 1 到 500 个字符的知识关键词');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('搜索条数需要在 1 到 200 之间');
  }
  return withProjectLock(projectId, () => withConnection((connection) => {
    createIndex(connection);
    refreshIndex(connection, projectId);
    let rows;
    if (length < 3) {
      rows = connection.prepare(
        "SELECT path, title, substr(body, max(1, instr(lower(body), lower(?)) - 40), 180) AS excerpt "
        + 'FROM kb_fts WHERE project_id=? AND (instr(lower(path), lower(?)) '
        + 'OR instr(lower(title), lower(?)) OR instr(lower(body), lower(?))) ORDER BY path LIMIT ?',
      ).all(q, projectId, q, q, q, limit);
    } else {
      const phrase = `"${q.replaceAll('"', '""')}"`;
      rows = connection.prepare(
        "SELECT path, title, snippet(kb_fts, 3, '', '', '…', 24) AS excerpt "
        + 'FROM kb_fts WHERE kb_fts MATCH ? AND project_id=? ORDER BY rank, path LIMIT ?',
      ).all(phrase, projectId, limit);
    }
    return { matches: rows.map((row) => ({ id: fileId(projectId, row.path), ...row })) };
  }));
}

export const relative_path = relativePath;
export const file_path = filePath;
export const file_id = fileId;
