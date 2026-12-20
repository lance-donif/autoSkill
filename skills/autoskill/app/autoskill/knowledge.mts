// Project Markdown files and their disposable SQLite search index.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, win32 } from 'node:path';
import * as dataRefs from './data-refs.mts';
import { fileStamp, observe, reusable } from './file-changes.mts';
import { sha256, stripBom } from './files.mts';
import {
  buildCorpusIndex,
  extractDocumentLeaves,
  INDEXABLE_EXTENSIONS,
  searchCorpus,
} from './knowledge-stair.mts';
import { withProjectLock } from './locking.mts';
import { projectPath } from './projects.mts';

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
  'business-rules.md': '# 业务规则\n',
  'glossary.md': '# 名词词典\n',
  'routes.md': '# 页面路径\n',
  'quirks.md': '# 系统坑点\n',
});

const RESERVED_WIN = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

type KnowledgeLeaf = ReturnType<typeof extractDocumentLeaves>[number];

interface KnowledgeDoc {
  id: string;
  path: string;
  ext: string;
  title: string;
  stamp: string;
  contentHash: string;
  leaves: KnowledgeLeaf[];
}

interface KnowledgeIndexEntry {
  docsByPath: Map<string, KnowledgeDoc>;
  docsList: KnowledgeDoc[];
  index: ReturnType<typeof buildCorpusIndex>;
}

interface RegressionHint {
  key: string;
  feature: string;
  module: string;
  route: string;
  case_ids: string[];
  replay_mode: string;
  status: string;
  summary: string;
  tags: string[];
  verified_at: string;
}

interface RegressionHintFilters {
  feature?: unknown;
  module?: unknown;
  route?: unknown;
  status?: unknown;
  replay_mode?: unknown;
  case_id?: unknown;
  query?: unknown;
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

function isReservedWinName(part: string): boolean {
  const stem = (part.split('.')[0] ?? '').toUpperCase();
  return RESERVED_WIN.has(stem);
}

export function relativePath(name: unknown): string {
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

function isSymlinkOrJunction(path: string): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(info?.isSymbolicLink());
}

function folder(projectId: string): string {
  const project = projectPath(projectId);
  const root = join(project, 'knowledge');
  if (isSymlinkOrJunction(project) || isSymlinkOrJunction(root)) {
    throw new Error('知识目录不能包含链接');
  }
  return root;
}

export function filePath(projectId: string, name: unknown): string {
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

export function fileId(projectId: string, name: unknown): string {
  const reference = dataRefs.store(filePath(projectId, name));
  return sha256(reference);
}

export function files(projectId: string): Array<[string, string]> {
  const root = folder(projectId);
  const found: Array<[string, string]> = [];
  const visit = (dir: string): void => {
    observe(dir);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      if (isEnoent(error)) return;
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

export async function write(projectId: string, name: string, content: string, expectedHash: string | null = null) {
  const full = filePath(projectId, name);
  if (extname(full).toLowerCase() !== '.md') throw new Error('知识库只编辑 Markdown 文件');
  const materials = await import('./project-materials.mts');
  const written = await materials.writeKnowledge(
    projectId,
    `knowledge/${name}`,
    content,
    (expectedHash ?? null) as Parameters<typeof materials.writeKnowledge>[3],
  );
  invalidateProjectIndex(projectId);
  return written;
}

const MAX_PROJECT_CACHES = 32;
const projectIndexCache = new Map<string, KnowledgeIndexEntry>();

export function invalidateProjectIndex(projectId: string): boolean {
  if (!projectId) return false;
  try {
    const rootDir = folder(projectId);
    return projectIndexCache.delete(rootDir);
  } catch {
    return false;
  }
}

function extractDocTitle(name: string, ext: string, body: string): string {
  if (ext === '.md') {
    const firstLine = (body.split(/\r?\n/, 1)[0] ?? '').trim();
    if (firstLine.startsWith('# ')) return firstLine.slice(2).trim();
  }
  return posix.basename(name, ext);
}

function loadProjectIndex(projectId: string): KnowledgeIndexEntry {
  const rootDir = folder(projectId);
  const existing = projectIndexCache.get(rootDir);
  const prevDocs = existing?.docsByPath || new Map<string, KnowledgeDoc>();
  const nextDocs = new Map<string, KnowledgeDoc>();
  let changed = !existing;

  for (const [name, file] of files(projectId)) {
    const ext = extname(file).toLowerCase();
    if (!INDEXABLE_EXTENSIONS.has(ext)) continue;
    const before = fileStamp(file);
    const stamp = JSON.stringify(before);
    const prev = prevDocs.get(name);
    if (prev && prev.stamp === stamp && reusable(before)) {
      nextDocs.set(name, prev);
      continue;
    }
    const rawBody = stripBom(readFileSync(file, 'utf8'));
    if (JSON.stringify(fileStamp(file)) !== stamp) {
      throw new Error('知识文件读取时发生变化，请重新搜索');
    }
    const contentHash = sha256(rawBody);
    if (prev && prev.contentHash === contentHash) {
      nextDocs.set(name, { ...prev, stamp });
      continue;
    }
    const title = extractDocTitle(name, ext, rawBody);
    const leaves = extractDocumentLeaves(name, rawBody, ext);
    nextDocs.set(name, {
      id: fileId(projectId, name),
      path: name,
      ext,
      title,
      stamp,
      contentHash,
      leaves,
    });
    changed = true;
  }

  if (!changed && nextDocs.size !== prevDocs.size) {
    changed = true;
  }

  if (!changed && existing) {
    // Refresh LRU order
    projectIndexCache.delete(rootDir);
    projectIndexCache.set(rootDir, existing);
    return existing;
  }

  const docsList = [...nextDocs.values()];
  const index = buildCorpusIndex(docsList);
  const entry: KnowledgeIndexEntry = { docsByPath: nextDocs, docsList, index };
  projectIndexCache.delete(rootDir);
  projectIndexCache.set(rootDir, entry);
  if (projectIndexCache.size > MAX_PROJECT_CACHES) {
    const oldestKey = projectIndexCache.keys().next().value;
    if (oldestKey !== undefined) projectIndexCache.delete(oldestKey);
  }
  return entry;
}

export function toc(projectId: string, file: string | null = null) {
  return withProjectLock(projectId, () => {
    const { docsByPath, docsList } = loadProjectIndex(projectId);
    let targetDocs = docsList;
    if (file !== null && file !== undefined && String(file).trim()) {
      const normalized = relativePath(String(file).startsWith('knowledge/') ? String(file).slice('knowledge/'.length) : String(file));
      const found = docsByPath.get(normalized);
      targetDocs = found ? [found] : [];
    }
    const documents = targetDocs.map((doc) => ({
      id: doc.id,
      path: doc.path,
      title: doc.title,
      leaf_count: doc.leaves.length,
      leaves: doc.leaves.map((leaf) => ({
        section_id: leaf.section_id,
        leaf_title: leaf.leaf_title,
        toc_path: leaf.toc_path,
        level: leaf.level,
        offset: leaf.offset,
        length: leaf.length,
        is_leaf: true,
      })),
    }));
    return { documents };
  });
}

export function buildToc(projectId: string, file: string | null = null) {
  return toc(projectId, file);
}

export function readSection(projectId: string, file: string, sectionIdOrHeading: unknown) {
  const normalized = relativePath(String(file).startsWith('knowledge/') ? String(file).slice('knowledge/'.length) : String(file));
  const target = String(sectionIdOrHeading ?? '').trim();
  if (!target) throw new Error('请提供章节标识或标题');
  return withProjectLock(projectId, () => {
    const { docsByPath } = loadProjectIndex(projectId);
    const doc = docsByPath.get(normalized);
    if (!doc) {
      throw new Error('知识文件不存在；请先用 knowledge list 查看文件路径');
    }
    const lowerTarget = target.toLowerCase();
    const leaf = doc.leaves.find((item) => (
      item.section_id === target
      || item.leaf_title.toLowerCase() === lowerTarget
      || item.toc_path.toLowerCase() === lowerTarget
    )) || doc.leaves.find((item) => item.leaf_title.toLowerCase().includes(lowerTarget));
    if (!leaf) {
      throw new Error(`未在 ${normalized} 中找到章节：${target}`);
    }
    return {
      id: doc.id,
      file: `knowledge/${normalized}`,
      path: normalized,
      section_id: leaf.section_id,
      leaf_title: leaf.leaf_title,
      section_title: leaf.section_title,
      toc_path: leaf.toc_path,
      is_leaf: true,
      offset: leaf.offset,
      length: leaf.length,
      content: leaf.content,
      content_revision: doc.contentHash,
    };
  });
}

export function search(projectId: string, query: unknown, { limit = 50 }: { limit?: number } = {}) {
  const q = String(query ?? '').trim();
  const length = Array.from(q).length;
  if (!length || length > 500 || q.includes('\0')) {
    throw new Error('请输入 1 到 500 个字符的知识关键词');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new Error('搜索条数需要在 1 到 200 之间');
  }
  return withProjectLock(projectId, () => {
    const { docsByPath, index } = loadProjectIndex(projectId);
    const hits = searchCorpus(index, q, { limit });
    return {
      matches: hits.map((row) => ({
        id: docsByPath.get(row.path)?.id ?? fileId(projectId, row.path),
        ...row,
      })),
    };
  });
}

export const REGRESSION_HINTS_FILE = 'regression-hints.md';
const HINT_MARKER_RE = /^<!--\s*regression-hint:(\{.*\})\s*-->$/;

function normalizeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const item of values) {
    const clean = String(item ?? '').trim();
    if (clean) seen.add(clean);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeHint(hint: unknown): RegressionHint {
  if (!hint || typeof hint !== 'object') {
    throw new Error('请提供有效的回归提示对象');
  }
  const rec = hint as Record<string, unknown>;
  const feature = String(rec.feature ?? '').trim();
  const route = String(rec.route ?? '').trim();
  const moduleName = String(rec.module ?? '').trim();
  if (!feature && !route && !moduleName) {
    throw new Error('回归提示至少需要包含 feature、route 或 module 之一');
  }
  const key = String(rec.key ?? `${feature || moduleName || route}`).trim();
  return {
    key,
    feature,
    module: moduleName,
    route,
    case_ids: normalizeStringList(rec.case_ids),
    replay_mode: String(rec.replay_mode ?? 'direct_replay').trim() || 'direct_replay',
    status: String(rec.status ?? 'verified').trim() || 'verified',
    summary: String(rec.summary ?? '').trim(),
    tags: normalizeStringList(rec.tags),
    verified_at: String(rec.verified_at ?? new Date().toISOString()).trim(),
  };
}

function parseHintsMarkdown(markdown: unknown): RegressionHint[] {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const hints: RegressionHint[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const match = HINT_MARKER_RE.exec(rawLine.trim());
    if (!match || !match[1]) continue;
    try {
      const parsed: unknown = JSON.parse(match[1]);
      if (parsed && typeof parsed === 'object' && 'key' in parsed && parsed.key) {
        hints.push(parsed as RegressionHint);
      }
    } catch {
      // Ignore malformed marker lines.
    }
  }
  return hints;
}

function formatHintsMarkdown(hints: RegressionHint[]): string {
  const lines = ['# 回归与特性验证提示', ''];
  const sorted = [...hints].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const item of sorted) {
    lines.push(`## ${item.key}`);
    lines.push(`<!-- regression-hint:${JSON.stringify(item)} -->`);
    if (item.feature) lines.push(`- 特性：${item.feature}`);
    if (item.module) lines.push(`- 模块：${item.module}`);
    if (item.route) lines.push(`- 路由：${item.route}`);
    if (item.case_ids.length) lines.push(`- 用例：${item.case_ids.join(', ')}`);
    lines.push(`- 回放策略：${item.replay_mode}`);
    lines.push(`- 验证状态：${item.status}`);
    if (item.summary) lines.push(`- 说明：${item.summary}`);
    lines.push(`- 验证时间：${item.verified_at}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function readExistingHints(projectId: string, fileName: string): { hints: RegressionHint[]; hash: string | null } {
  const full = filePath(projectId, fileName);
  try {
    const raw = stripBom(readFileSync(full, 'utf8'));
    const hash = sha256(raw);
    return { hints: parseHintsMarkdown(raw), hash };
  } catch (error) {
    if (isEnoent(error)) return { hints: [], hash: null };
    throw error;
  }
}

export async function recordRegressionHint(
  projectId: string,
  hint: unknown,
  { fileName = REGRESSION_HINTS_FILE, expectedHash = null }: { fileName?: string; expectedHash?: string | null } = {},
) {
  const normalized = normalizeHint(hint);
  const { hints, hash } = readExistingHints(projectId, fileName);
  const byKey = new Map(hints.map((entry) => [entry.key, entry]));
  byKey.set(normalized.key, normalized);
  const nextMarkdown = formatHintsMarkdown([...byKey.values()]);
  const lockHash = expectedHash !== null ? expectedHash : hash;
  const written = await write(projectId, fileName, nextMarkdown, lockHash);
  return {
    file: fileName,
    hint: normalized,
    written,
  };
}

function matchesHintFilter(entry: RegressionHint, filters: RegressionHintFilters): boolean {
  const feature = String(filters.feature ?? '').trim().toLowerCase();
  if (feature && entry.feature.toLowerCase() !== feature) return false;
  const moduleName = String(filters.module ?? '').trim().toLowerCase();
  if (moduleName && entry.module.toLowerCase() !== moduleName) return false;
  const route = String(filters.route ?? '').trim().toLowerCase();
  if (route && entry.route.toLowerCase() !== route) return false;
  const status = String(filters.status ?? '').trim().toLowerCase();
  if (status && entry.status.toLowerCase() !== status) return false;
  const replayMode = String(filters.replay_mode ?? '').trim().toLowerCase();
  if (replayMode && entry.replay_mode.toLowerCase() !== replayMode) return false;
  const caseId = String(filters.case_id ?? '').trim();
  if (caseId && !entry.case_ids.includes(caseId)) return false;
  const query = String(filters.query ?? '').trim().toLowerCase();
  if (query) {
    const haystack = [
      entry.key,
      entry.feature,
      entry.module,
      entry.route,
      entry.summary,
      ...entry.tags,
      ...entry.case_ids,
    ].join(' ').toLowerCase();
    if (!haystack.includes(query)) return false;
  }
  return true;
}

export function queryRegressionHints(
  projectId: string,
  filters: RegressionHintFilters = {},
  { fileName = REGRESSION_HINTS_FILE }: { fileName?: string } = {},
): RegressionHint[] {
  const { hints } = readExistingHints(projectId, fileName);
  return hints.filter((entry) => matchesHintFilter(entry, filters));
}

export const file_path = filePath;
export const file_id = fileId;
