import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix } from 'node:path';
import { isRecord } from './files.mjs';
import * as knowledgeMod from './knowledge.mjs';
import { INDEXABLE_EXTENSIONS } from './knowledge-stair.mjs';
import { withProjectLock } from './locking.mjs';
import * as observedTestIds from './observed-testids.mjs';

const ENTRY_MARKER_RE = /^<!--\s*kb-entry:(\{.*\})\s*-->$/;
const MAX_ENTRIES_PER_FILE = 200;

const FILE_HEADERS = Object.freeze({
  'routes.md': '# 页面路径',
  'flows.md': '# 业务流与上下游依赖',
  'quirks.md': '# 系统坑点',
  'glossary.md': '# 名词词典',
  'business-rules.md': '# 业务规则',
  'regression-hints.md': '# 回归与特性验证提示',
});

const SECRET_PATTERNS = [
  /\b(?:bearer|token|apikey|api_key|secret|password|passwd|pwd|authorization|sessionid|cookie)\s*[:=]\s*[^\s,;'"`]+/gi,
  /\{\{SECRET:[^}]+\}\}/gi,
];

export function scrubKnowledgeText(raw, maxLen = 600) {
  let text = String(raw ?? '').replaceAll('\0', '').trim();
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function normalizeTargetFile(rawFile, fallback = 'quirks.md') {
  const cleaned = String(rawFile || fallback)
    .trim()
    .replace(/^knowledge\//, '');
  const rel = knowledgeMod.relativePath(cleaned || fallback);
  if (rel.split('/', 1)[0].toLowerCase() === 'raw') {
    throw new Error('原始资料目录只读，请写入顶层 Markdown 知识文件');
  }
  if (extname(rel).toLowerCase() !== '.md') {
    throw new Error('知识库文件需以 .md 结尾');
  }
  return rel;
}

function defaultHeaderFor(relFile) {
  if (FILE_HEADERS[relFile]) return FILE_HEADERS[relFile];
  const stem = posix.basename(relFile, '.md');
  return `# ${stem}`;
}

function parseStructuredMarkdown(rawText) {
  const entries = new Map();
  if (typeof rawText !== 'string' || !rawText.trim()) return entries;
  for (const line of rawText.split(/\r?\n/)) {
    const match = ENTRY_MARKER_RE.exec(line.trim());
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]);
      if (isRecord(parsed) && typeof parsed.key === 'string' && parsed.key) {
        entries.set(parsed.key, parsed);
      }
    } catch {
      // Ignore malformed marker line.
    }
  }
  return entries;
}

function renderEntryLines(entry) {
  const lines = [
    `## ${String(entry.title || entry.key || '未命名条目').replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim()}`,
    `<!-- kb-entry:${JSON.stringify(entry)} -->`,
  ];
  if (entry.kind) lines.push(`- 类型：${entry.kind}`);
  if (entry.module) lines.push(`- 模块：${entry.module}`);
  if (entry.route) lines.push(`- 路由：${entry.route}`);
  if (Array.isArray(entry.case_ids) && entry.case_ids.length > 0) {
    lines.push(`- 关联用例：${entry.case_ids.join(', ')}`);
  }
  if (Array.isArray(entry.setup_cases) && entry.setup_cases.length > 0) {
    lines.push(`- 前置链路：${entry.setup_cases.join(' -> ')}`);
  }
  if (entry.content) lines.push(`- 要点：${entry.content}`);
  if (entry.updated_at) lines.push(`- 更新时间：${entry.updated_at}`);
  lines.push('');
  return lines;
}

function atomicWriteUtf8(fullPath, content) {
  mkdirSync(dirname(fullPath), { recursive: true });
  const tmp = join(dirname(fullPath), `.kb-sync-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`);
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, fullPath);
  } finally {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

export function upsertKnowledgeEntries(projectId, relFileRaw, incomingList) {
  if (!projectId || !Array.isArray(incomingList) || incomingList.length === 0) return null;
  const relFile = normalizeTargetFile(relFileRaw);
  return withProjectLock(projectId, () => {
    const fullPath = knowledgeMod.filePath(projectId, relFile);
    let existingText = '';
    if (existsSync(fullPath)) {
      existingText = readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
    }
    const map = parseStructuredMarkdown(existingText);
    const nowIso = new Date().toISOString();
    for (const item of incomingList) {
      if (!isRecord(item)) continue;
      const key = scrubKnowledgeText(item.key || item.title || '', 120);
      if (!key) continue;
      const prev = map.get(key);
      const mergedCases = [...new Set([
        ...(Array.isArray(prev?.case_ids) ? prev.case_ids : []),
        ...(Array.isArray(item.case_ids) ? item.case_ids : []),
      ].map((c) => String(c || '').trim()).filter(Boolean))];
      const mergedSetup = [...new Set([
        ...(Array.isArray(prev?.setup_cases) ? prev.setup_cases : []),
        ...(Array.isArray(item.setup_cases) ? item.setup_cases : []),
      ].map((c) => String(c || '').trim()).filter(Boolean))];
      map.set(key, {
        key,
        title: scrubKnowledgeText(item.title || prev?.title || key, 140),
        ...(item.kind || prev?.kind ? { kind: scrubKnowledgeText(item.kind || prev?.kind, 40) } : {}),
        ...(item.module || prev?.module ? { module: scrubKnowledgeText(item.module || prev?.module, 80) } : {}),
        ...(item.route || prev?.route ? { route: scrubKnowledgeText(item.route || prev?.route, 180) } : {}),
        ...(mergedCases.length ? { case_ids: mergedCases.slice(0, 25) } : {}),
        ...(mergedSetup.length ? { setup_cases: mergedSetup.slice(0, 12) } : {}),
        content: scrubKnowledgeText(item.content ?? prev?.content ?? '', 600),
        updated_at: item.updated_at || nowIso,
      });
    }
    const allEntries = [...map.values()].slice(-MAX_ENTRIES_PER_FILE);
    const header = defaultHeaderFor(relFile);
    const bodyLines = [header, ''];
    for (const entry of allEntries) {
      bodyLines.push(...renderEntryLines(entry));
    }
    const finalContent = `${bodyLines.join('\n').trimEnd()}\n`;
    atomicWriteUtf8(fullPath, finalContent);
    const bytes = Buffer.byteLength(finalContent, 'utf8');
    const contentRevision = createHash('sha256').update(finalContent, 'utf8').digest('hex');
    return {
      project_id: projectId,
      file: `knowledge/${relFile}`,
      bytes,
      total_entries: allEntries.length,
      content_revision: contentRevision,
    };
  });
}

export function upsertAiKnowledgeNote(projectId, payload = {}) {
  const relFile = normalizeTargetFile(payload.file || 'quirks.md');
  const title = scrubKnowledgeText(payload.title || payload.key || '', 140);
  const content = scrubKnowledgeText(payload.content || payload.summary || payload.note || '', 600);
  if (!title && !content) {
    throw new Error('knowledge.upsert 需要提供非空的 title 或 content');
  }
  const effectiveTitle = title || content.slice(0, 48);
  const key = scrubKnowledgeText(payload.key || `${payload.module || ''}:${effectiveTitle}`, 120) || effectiveTitle;
  const res = upsertKnowledgeEntries(projectId, relFile, [{
    key,
    title: effectiveTitle,
    kind: payload.kind || 'ai_note',
    module: payload.module || '',
    route: payload.route || payload.url || '',
    case_ids: Array.isArray(payload.case_ids) ? payload.case_ids : (payload.case_id ? [payload.case_id] : []),
    content: content || effectiveTitle,
  }]);
  return {
    ...res,
    key,
    title: effectiveTitle,
  };
}

export function syncInventoryKnowledge(projectId, body = {}, inventory = null) {
  try {
    const invPages = Array.isArray(inventory?.pages) ? inventory.pages : [];
    const rawPages = Array.isArray(body?.pages) ? body.pages : [];
    const pages = [...invPages, ...rawPages];
    const features = Array.isArray(inventory?.features) ? inventory.features : [];
    const entries = [];
    for (const pg of pages.slice(-40)) {
      const rawUrl = String(pg.route || pg.route_key || pg.path || pg.url || '').trim();
      const route = rawUrl ? observedTestIds.routeKey(rawUrl) : '';
      if (!route) continue;
      const mod = String(pg.module || body?.module || '').trim();
      const pageFeatures = features
        .filter((f) => f.route === route && f.kind !== 'link')
        .map((f) => f.name || f.id)
        .filter(Boolean)
        .slice(0, 6);
      const summary = pageFeatures.length > 0
        ? `核心功能：${pageFeatures.join('、')}`
        : `已盘点页面${pg.title ? `（${pg.title}）` : ''}`;
      entries.push({
        key: `route:${route}`,
        title: `${mod ? `[${mod}] ` : ''}${route}`,
        kind: 'page_route',
        module: mod,
        route,
        content: summary,
      });
    }
    if (entries.length > 0) upsertKnowledgeEntries(projectId, 'routes.md', entries);
  } catch {
    // Passive knowledge distillation must never fail inventory.scan.
  }
}

function buildFlowEntryForCase(item, publishedId, route, setupStageIds, pathInfo) {
  const mod = String(item.module || '默认模块').trim();
  const title = String(item.title || publishedId).trim();
  if (item.as_login) {
    return {
      routeEntry: {
        key: `login:${route || '/'}`,
        title: `[登录前置] ${route || '/'}`,
        kind: 'login_path',
        module: mod,
        route,
        case_ids: [publishedId],
        content: `已验真登录前置用例 ${publishedId}（${title}），新会话自动复用`,
      },
      flowEntry: null,
    };
  }
  const routeEntry = pathInfo?.case_id
    ? {
        key: `nav:${pathInfo.route || route}`,
        title: `[导航路径] ${pathInfo.route || route}`,
        kind: 'navigation_path',
        module: mod,
        route: pathInfo.route || route,
        case_ids: [pathInfo.case_id],
        setup_cases: setupStageIds,
        content: `进入 ${pathInfo.route || route}${pathInfo.frame_key ? `（子帧 ${pathInfo.frame_key}）` : ''} 的已验真前置路径用例`,
      }
    : (route
      ? {
          key: `route:${route}`,
          title: `${mod ? `[${mod}] ` : ''}${route}`,
          kind: 'verified_route',
          module: mod,
          route,
          case_ids: [publishedId],
          setup_cases: setupStageIds,
          content: `已验真页面用例：${publishedId}「${title}」`,
        }
      : null);
  const flowEntry = {
    key: `flow:${mod}:${route || '/'}`,
    title: `${mod}${route ? ` (${route})` : ''}`,
    kind: 'verified_flow',
    module: mod,
    route,
    case_ids: [publishedId],
    setup_cases: setupStageIds,
    content: `最新验真用例：${publishedId}「${title}」`,
  };
  return { routeEntry, flowEntry };
}

export async function syncCaseKnowledge(projectId, {
  submitted = [],
  publishedIds = [],
  landedUrl = '',
  pathInfo = null,
  declaredBug = '',
  stagedId = '',
} = {}) {
  if (!projectId) return;
  try {
    const items = Array.isArray(submitted) ? submitted.filter(isRecord) : [];
    const primary = items[0] ?? {};
    const startUrl = String(primary.start_url || primary.automation?.start_url || '').trim();
    const effUrl = landedUrl || startUrl;
    const route = effUrl ? observedTestIds.routeKey(effUrl) : '';
    const setupStages = Array.isArray(primary.automation?.setup_cases) ? primary.automation.setup_cases : [];
    const setupIds = setupStages.map((s) => String(s?.case_id || '').trim()).filter(Boolean);

    if (declaredBug) {
      const cid = stagedId || String(primary.case_id || '').trim() || 'pending';
      upsertKnowledgeEntries(projectId, 'quirks.md', [{
        key: `bug:${route || primary.module || 'app'}:${ (primary.title || cid).slice(0, 48)}`,
        title: `[已知缺陷] ${primary.title || cid}`,
        kind: 'product_bug',
        module: String(primary.module || ''),
        route,
        case_ids: [cid],
        content: declaredBug,
      }]);
    }

    if (!Array.isArray(publishedIds) || publishedIds.length === 0) return;
    const routeEntries = [];
    const flowEntries = [];
    for (let idx = 0; idx < publishedIds.length; idx += 1) {
      const pubId = publishedIds[idx];
      const item = items[idx] ?? primary;
      const { routeEntry, flowEntry } = buildFlowEntryForCase(item, pubId, route, setupIds, pathInfo);
      if (routeEntry) routeEntries.push(routeEntry);
      if (flowEntry) flowEntries.push(flowEntry);
      await knowledgeMod.recordRegressionHint(projectId, {
        key: `${item.module || '默认模块'}:${route || pubId}`,
        feature: String(item.feature_id || item.title || pubId),
        module: String(item.module || '默认模块'),
        route,
        case_ids: [pubId],
        replay_mode: setupIds.length > 0 ? 'chained_replay' : 'direct_replay',
        status: 'verified',
        summary: scrubKnowledgeText(item.title || pubId, 160),
      }).catch(() => null);
    }
    if (routeEntries.length > 0) upsertKnowledgeEntries(projectId, 'routes.md', routeEntries);
    if (flowEntries.length > 0) upsertKnowledgeEntries(projectId, 'flows.md', flowEntries);
  } catch {
    // Passive knowledge distillation must never break case.submit.
  }
}

export function syncOutOfScopeKnowledge(projectId, outOfScopeList = []) {
  if (!projectId || !Array.isArray(outOfScopeList) || outOfScopeList.length === 0) return;
  try {
    const entries = [];
    for (const item of outOfScopeList.slice(0, 30)) {
      if (!isRecord(item)) continue;
      const fid = String(item.feature_id || item.scenario_id || item.id || '').trim();
      const reason = String(item.reason || '').trim();
      if (!fid || !reason) continue;
      entries.push({
        key: `out_of_scope:${fid}`,
        title: `[不适用/排除项] ${fid}`,
        kind: 'out_of_scope',
        module: String(item.module || ''),
        route: String(item.route || ''),
        content: reason,
      });
    }
    if (entries.length > 0) upsertKnowledgeEntries(projectId, 'quirks.md', entries);
  } catch {
    // Ignore passive sync errors.
  }
}

export function syncBlockerKnowledge(projectId, blocker) {
  if (!projectId || !isRecord(blocker)) return;
  try {
    const cat = String(blocker.category || 'env_blocker').trim();
    const reason = String(blocker.reason || '').trim();
    if (!reason) return;
    upsertKnowledgeEntries(projectId, 'quirks.md', [{
      key: `blocker:${cat}`,
      title: `[历史阻塞] ${cat}`,
      kind: 'blocker',
      content: reason,
    }]);
  } catch {
    // Ignore passive sync errors.
  }
}

function isStarterStub(name, rawText) {
  const normalized = rawText.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  if (!normalized) return true;
  if (normalized.includes('待补充；未提供不代表不存在') && normalized.length < 120) return true;
  const starter = knowledgeMod.STARTER_FILES[name];
  if (starter !== undefined && normalized === starter.trim()) return true;
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length === 1 && lines[0].startsWith('#');
}

export function summarizeProjectKnowledge(projectId) {
  if (!projectId) return null;
  try {
    const files = [];
    for (const [name, full] of knowledgeMod.files(projectId)) {
      const ext = extname(name).toLowerCase();
      if (!INDEXABLE_EXTENSIONS.has(ext)) continue;
      const raw = readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
      if (isStarterStub(name, raw)) continue;
      const firstHeading = raw.split(/\r?\n/).find((l) => l.trim().startsWith('# '))?.trim().slice(2).trim();
      const entryMatches = raw.match(/^##\s+/gm);
      files.push({
        file: name,
        title: firstHeading || FILE_HEADERS[name]?.slice(2) || name,
        bytes: Buffer.byteLength(raw, 'utf8'),
        ...(entryMatches?.length ? { entries: entryMatches.length } : {}),
      });
    }
    if (files.length === 0) return null;
    return {
      total: files.length,
      files: files.slice(0, 8),
      hint: '按需调 autoskill_read({resource:"knowledge",query:{file:"quirks.md"}}) 或 query:{q:"关键词"} 查历史路径与避坑经验',
    };
  } catch {
    return null;
  }
}
