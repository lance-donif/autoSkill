import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix } from 'node:path';
import { isRecord, sha256, stripBom } from './files.mjs';
import * as knowledgeMod from './knowledge.mjs';
import { INDEXABLE_EXTENSIONS } from './knowledge-stair.mjs';
import { withProjectLock } from './locking.mjs';
import * as observedTestIds from './observed-testids.mjs';

const ENTRY_MARKER_RE = /^<!--\s*kb-entry:(\{.*\})\s*-->$/;
const MAX_ENTRIES_PER_FILE = 200;
const RUNTIME_RULE_FILES = Object.freeze(['quirks.md', 'routes.md', 'flows.md']);
const QUERY_FALLBACK_FILES = Object.freeze(['quirks.md', 'routes.md', 'flows.md', 'business-rules.md']);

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
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
  /\{\{SECRET:[^}]+\}\}/gi,
];

const STRUCTURED_STRING_FIELDS = Object.freeze([
  ['origin', 180],
  ['overlay_selector', 180],
  ['modal_title', 140],
  ['dismiss_text', 80],
  ['dismiss_selector', 180],
  ['phase', 40],
  ['menu_path', 180],
  ['frame_selector', 180],
  ['frame_url_pattern', 200],
  ['entry_url', 240],
  ['final_login_url', 240],
  ['landed_url', 240],
  ['post_login_modal', 180],
  ['auth_case_id', 80],
  ['frame', 180],
  ['error_code', 60],
  ['failed_target', 180],
  ['working_target', 180],
  ['note', 320],
  ['content_type', 100],
  ['symptom', 280],
]);

const KIND_PRIORITY = Object.freeze({
  modal_dismiss: 100,
  login_flow: 95,
  frame_map: 90,
  product_bug: 88,
  nav_prefix: 82,
  selector_quirk: 78,
  blocker: 72,
  out_of_scope: 66,
  ai_note: 60,
  login_path: 58,
  navigation_path: 54,
  verified_route: 48,
  verified_flow: 44,
  page_route: 40,
});

const COMPACTION_KINDS = new Set([
  'modal_dismiss',
  'frame_map',
  'product_bug',
  'selector_quirk',
  'blocker',
  'out_of_scope',
  'login_flow',
]);

export function scrubKnowledgeText(raw, maxLen = 600) {
  let text = String(raw ?? '').replaceAll('\0', '').trim();
  for (const pattern of SECRET_PATTERNS) {
    text = pattern.source.includes('://')
      ? text.replace(pattern, '$1[REDACTED]@')
      : text.replace(pattern, '[REDACTED]');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function scrubStringArray(raw, maxItems = 16, maxLen = 120) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = scrubKnowledgeText(item, maxLen);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function scrubPrefixAction(action) {
  if (typeof action === 'string') {
    const clean = scrubKnowledgeText(action, 160);
    return clean ? { raw: clean } : null;
  }
  if (!isRecord(action)) return null;
  const out = {};
  const allowedKeys = [
    'action', 'type', 'op', 'cmd', 'target', 'selector', 'locator', 'ref',
    'text', 'name', 'role', 'value', 'url', 'frame', 'frame_selector', 'frame_url', 'key',
  ];
  for (const k of allowedKeys) {
    if (action[k] === undefined || action[k] === null || action[k] === '') continue;
    if (typeof action[k] === 'boolean' || typeof action[k] === 'number') {
      out[k] = action[k];
    } else if (typeof action[k] === 'string') {
      const cleaned = scrubKnowledgeText(action[k], 180);
      if (cleaned) out[k] = cleaned;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function scrubPrefixActions(raw, maxItems = 20) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const cleaned = scrubPrefixAction(item);
    if (cleaned) {
      out.push(cleaned);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function extractOrigin(rawUrl) {
  const clean = String(rawUrl ?? '').trim();
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (/^https?:$/i.test(parsed.protocol)) return parsed.origin.toLowerCase();
  } catch {
    // Ignore non-URL strings.
  }
  return '';
}

function normalizeRoute(raw) {
  const clean = String(raw ?? '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) {
    try {
      return scrubKnowledgeText(observedTestIds.routeKey(clean), 180);
    } catch {
      try {
        const u = new URL(clean);
        return scrubKnowledgeText(u.pathname || '/', 180);
      } catch {
        return scrubKnowledgeText(clean, 180);
      }
    }
  }
  if (clean.startsWith('/')) {
    const noQuery = clean.split('?')[0];
    const normalized = noQuery.length > 1 ? noQuery.replace(/\/+$/, '') : noQuery;
    return scrubKnowledgeText(normalized || '/', 180);
  }
  return scrubKnowledgeText(clean, 180);
}

function normalizeSelectorValue(raw) {
  if (raw && typeof raw === 'object') {
    const value = String(raw.value ?? '');
    if (!value) return '';
    if (raw.by === 'id') return `#${value}`;
    if (raw.by === 'testid') return `[data-testid=${JSON.stringify(value)}]`;
    return value;
  }
  return String(raw ?? '');
}

function normalizeOverlayStem(selector) {
  return String(selector ?? '')
    .trim()
    .toLowerCase()
    .replace(/\d+(?=$|[\s.,#:[\]>+~])/g, '');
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

function readStructuredEntriesForFile(projectId, relFile) {
  try {
    const fullPath = knowledgeMod.filePath(projectId, relFile);
    if (!existsSync(fullPath)) return [];
    const raw = stripBom(readFileSync(fullPath, 'utf8'));
    if (isStarterStub(relFile, raw)) return [];
    return [...parseStructuredMarkdown(raw).values()].map((entry) => ({ ...entry, _file: relFile }));
  } catch {
    return [];
  }
}

function renderEntryLines(entry) {
  const persisted = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k.startsWith('_') || v === undefined || v === null || v === '') continue;
    persisted[k] = v;
  }
  const lines = [
    `## ${String(entry.title || entry.key || '未命名条目').replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim()}`,
    `<!-- kb-entry:${JSON.stringify(persisted)} -->`,
  ];
  if (entry.kind) lines.push(`- 类型：${entry.kind}`);
  if (entry.module) lines.push(`- 模块：${entry.module}`);
  if (entry.route) lines.push(`- 路由：${entry.route}`);
  if (entry.overlay_selector || entry.dismiss_text || entry.dismiss_selector) {
    const parts = [
      entry.overlay_selector ? `遮罩 ${entry.overlay_selector}` : '',
      entry.dismiss_text ? `按钮「${entry.dismiss_text}」` : '',
      entry.dismiss_selector ? `定位 ${entry.dismiss_selector}` : '',
      entry.phase ? `阶段 ${entry.phase}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 弹窗处理：${parts.join('，')}`);
  }
  if (entry.frame_selector || entry.frame_url_pattern) {
    const parts = [
      entry.menu_path ? `菜单 ${entry.menu_path}` : '',
      entry.frame_selector ? `选择器 ${entry.frame_selector}` : '',
      entry.frame_url_pattern ? `地址 ${entry.frame_url_pattern}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 子帧映射：${parts.join('，')}`);
  }
  if (entry.error_code || entry.failed_target || entry.working_target) {
    const parts = [
      entry.error_code ? `错误码 ${entry.error_code}` : '',
      entry.frame ? `子帧 ${entry.frame}` : '',
      entry.failed_target ? `失败定位 ${entry.failed_target}` : '',
      entry.working_target ? `可用定位 ${entry.working_target}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 失败模式：${parts.join('，')}`);
  }
  if (entry.http_status || entry.content_type) {
    const parts = [
      entry.http_status ? `HTTP ${entry.http_status}` : '',
      entry.content_type ? `Content-Type ${entry.content_type}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 响应特征：${parts.join('，')}`);
  }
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

function mergeStructuredEntry(prev, item, key, nowIso) {
  const mergedCases = [...new Set([
    ...(Array.isArray(prev?.case_ids) ? prev.case_ids : []),
    ...(Array.isArray(item.case_ids) ? item.case_ids : []),
  ].map((c) => scrubKnowledgeText(c, 80)).filter(Boolean))];
  const mergedSetup = [...new Set([
    ...(Array.isArray(prev?.setup_cases) ? prev.setup_cases : []),
    ...(Array.isArray(item.setup_cases) ? item.setup_cases : []),
  ].map((c) => scrubKnowledgeText(c, 80)).filter(Boolean))];

  const merged = {
    key,
    title: scrubKnowledgeText(item.title || prev?.title || key, 140),
    ...(item.kind || prev?.kind ? { kind: scrubKnowledgeText(item.kind || prev?.kind, 40) } : {}),
    ...(item.module || prev?.module ? { module: scrubKnowledgeText(item.module || prev?.module, 80) } : {}),
    ...(item.route || prev?.route ? { route: scrubKnowledgeText(item.route || prev?.route, 180) } : {}),
    ...(mergedCases.length ? { case_ids: mergedCases.slice(0, 25) } : {}),
    ...(mergedSetup.length ? { setup_cases: mergedSetup.slice(0, 12) } : {}),
    content: scrubKnowledgeText(item.content ?? prev?.content ?? '', 600),
    updated_at: item.updated_at || nowIso,
  };

  for (const [field, maxLen] of STRUCTURED_STRING_FIELDS) {
    const val = item[field] !== undefined && item[field] !== null && item[field] !== ''
      ? item[field]
      : prev?.[field];
    if (val !== undefined && val !== null && val !== '') {
      const cleaned = scrubKnowledgeText(val, maxLen);
      if (cleaned) merged[field] = cleaned;
    }
  }

  const rawStatus = item.http_status !== undefined && item.http_status !== null && item.http_status !== ''
    ? item.http_status
    : prev?.http_status;
  if (rawStatus !== undefined && rawStatus !== null && rawStatus !== '') {
    const numStatus = Number(rawStatus);
    merged.http_status = Number.isFinite(numStatus) && numStatus > 0
      ? Math.trunc(numStatus)
      : scrubKnowledgeText(rawStatus, 32);
  }

  const mergedAnchors = scrubStringArray([
    ...(Array.isArray(prev?.verified_anchors) ? prev.verified_anchors : []),
    ...(Array.isArray(item.verified_anchors) ? item.verified_anchors : []),
  ], 16, 120);
  if (mergedAnchors.length > 0) merged.verified_anchors = mergedAnchors;

  const incomingPrefix = Array.isArray(item.prefix_actions) && item.prefix_actions.length > 0
    ? scrubPrefixActions(item.prefix_actions)
    : (Array.isArray(prev?.prefix_actions) ? scrubPrefixActions(prev.prefix_actions) : []);
  if (incomingPrefix.length > 0) merged.prefix_actions = incomingPrefix;

  return merged;
}

export function upsertKnowledgeEntries(projectId, relFileRaw, incomingList) {
  if (!projectId || !Array.isArray(incomingList) || incomingList.length === 0) return null;
  const relFile = normalizeTargetFile(relFileRaw);
  return withProjectLock(projectId, () => {
    const fullPath = knowledgeMod.filePath(projectId, relFile);
    let existingText = '';
    if (existsSync(fullPath)) {
      existingText = stripBom(readFileSync(fullPath, 'utf8'));
    }
    const map = parseStructuredMarkdown(existingText);
    const nowIso = new Date().toISOString();
    for (const item of incomingList) {
      if (!isRecord(item)) continue;
      const key = scrubKnowledgeText(item.key || item.title || '', 120);
      if (!key) continue;
      map.set(key, mergeStructuredEntry(map.get(key), item, key, nowIso));
    }
    const allEntries = [...map.values()].slice(-MAX_ENTRIES_PER_FILE);
    const header = defaultHeaderFor(relFile);
    const bodyLines = [header, ''];
    for (const entry of allEntries) {
      bodyLines.push(...renderEntryLines(entry));
    }
    const finalContent = `${bodyLines.join('\n').trimEnd()}\n`;
    atomicWriteUtf8(fullPath, finalContent);
    knowledgeMod.invalidateProjectIndex?.(projectId);
    const bytes = Buffer.byteLength(finalContent, 'utf8');
    const contentRevision = sha256(finalContent);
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

export function distillModalDismissal(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const rawOrigin = payload.origin || '';
    const rawRoute = payload.route || '';
    const origin = extractOrigin(rawOrigin) || extractOrigin(rawRoute) || scrubKnowledgeText(rawOrigin, 180);
    const route = normalizeRoute(rawRoute);
    const rawOverlay = payload.overlaySelector ?? payload.overlay_selector ?? '';
    const overlaySelector = scrubKnowledgeText(normalizeSelectorValue(rawOverlay), 180);
    const modalTitle = scrubKnowledgeText(payload.title ?? payload.modal_title ?? '', 140);
    const dismissText = scrubKnowledgeText(payload.dismissText ?? payload.dismiss_text ?? '', 80);
    const dismissSelector = scrubKnowledgeText(payload.dismissSelector ?? payload.dismiss_selector ?? '', 180);
    const phase = scrubKnowledgeText(payload.phase || 'page', 40) || 'page';
    if (!overlaySelector && !dismissText && !dismissSelector && !modalTitle) {
      return { updated: false, key: '' };
    }
    const idPart = normalizeOverlayStem(overlaySelector) || dismissText || dismissSelector || modalTitle;
    const key = scrubKnowledgeText(`modal:${route || origin || 'global'}:${idPart}`, 120);
    const summaryParts = [
      `阶段=${phase}`,
      route ? `路由 ${route}` : '',
      overlaySelector ? `遮罩 ${overlaySelector}` : '',
      modalTitle ? `标题「${modalTitle}」` : '',
      dismissText ? `点击「${dismissText}」` : '',
      dismissSelector ? `按钮定位 ${dismissSelector}` : '',
      '可解除 target_occluded 遮挡',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'quirks.md', [{
      key,
      title: `[弹窗处理] ${modalTitle || dismissText || overlaySelector || route || '页面弹窗'}`,
      kind: 'modal_dismiss',
      route,
      origin,
      overlay_selector: overlaySelector,
      modal_title: modalTitle,
      dismiss_text: dismissText,
      dismiss_selector: dismissSelector,
      phase,
      content: summaryParts.join('；'),
    }]);
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillFrameMap(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(payload.route || '');
    const rawMenu = payload.menuPath ?? payload.menu_path ?? '';
    const menuPath = Array.isArray(rawMenu)
      ? scrubKnowledgeText(rawMenu.map((m) => String(m ?? '').trim()).filter(Boolean).join(' > '), 180)
      : scrubKnowledgeText(rawMenu, 180);
    const frameSelector = scrubKnowledgeText(payload.frameSelector ?? payload.frame_selector ?? '', 180);
    const frameUrlPattern = scrubKnowledgeText(payload.frameUrlPattern ?? payload.frame_url_pattern ?? '', 200);
    const verifiedAnchors = scrubStringArray(payload.verifiedAnchors ?? payload.verified_anchors ?? [], 12, 120);
    if (!route && !frameSelector && !frameUrlPattern) {
      return { updated: false, key: '' };
    }
    const key = scrubKnowledgeText(`frame:${route || 'app'}:${frameSelector || frameUrlPattern || menuPath || 'iframe'}`, 120);
    const summaryParts = [
      menuPath ? `菜单路径 ${menuPath}` : '',
      frameSelector ? `iframe 选择器 ${frameSelector}` : '',
      frameUrlPattern ? `子帧地址 ${frameUrlPattern}` : '',
      verifiedAnchors.length ? `已验真锚点：${verifiedAnchors.join('、')}` : '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'routes.md', [{
      key,
      title: `[子帧映射] ${menuPath || route || frameUrlPattern || frameSelector}`,
      kind: 'frame_map',
      route,
      menu_path: menuPath,
      frame_selector: frameSelector,
      frame_url_pattern: frameUrlPattern,
      verified_anchors: verifiedAnchors,
      content: summaryParts.join('；') || '已验证页面子帧映射',
    }]);
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillNavPrefix(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const entryUrl = scrubKnowledgeText(payload.entryUrl ?? payload.entry_url ?? '', 240);
    const route = normalizeRoute(payload.route || entryUrl);
    const mod = scrubKnowledgeText(payload.module || '', 80);
    const frameSelector = scrubKnowledgeText(payload.frameSelector ?? payload.frame_selector ?? '', 180);
    const prefixActions = scrubPrefixActions(payload.prefixActions ?? payload.prefix_actions ?? [], 20);
    if (!route && !entryUrl && prefixActions.length === 0) {
      return { updated: false, key: '' };
    }
    const key = scrubKnowledgeText(`nav_prefix:${route || mod || 'app'}${frameSelector ? `:${frameSelector}` : ''}`, 120);
    const stepLabels = prefixActions
      .slice(0, 5)
      .map((a) => a.text || a.name || a.target || a.selector || a.action || a.type || a.raw)
      .filter(Boolean);
    const summaryParts = [
      entryUrl ? `入口 ${entryUrl}` : '',
      prefixActions.length ? `可复用前缀 ${prefixActions.length} 步` : '',
      stepLabels.length ? `动作：${stepLabels.join(' -> ')}` : '',
      frameSelector ? `目标子帧 ${frameSelector}` : '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'flows.md', [{
      key,
      title: `[导航前缀] ${mod ? `[${mod}] ` : ''}${route || entryUrl || '默认路径'}`,
      kind: 'nav_prefix',
      module: mod,
      route,
      entry_url: entryUrl,
      frame_selector: frameSelector,
      prefix_actions: prefixActions,
      content: summaryParts.join('；') || '已验证可复用导航前缀',
    }]);
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillLoginFlow(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const entryUrl = scrubKnowledgeText(payload.entryUrl ?? payload.entry_url ?? '', 240);
    const finalLoginUrl = scrubKnowledgeText(payload.finalLoginUrl ?? payload.final_login_url ?? '', 240);
    const landedUrl = scrubKnowledgeText(payload.landedUrl ?? payload.landed_url ?? '', 240);
    const authCaseId = scrubKnowledgeText(payload.authCaseId ?? payload.auth_case_id ?? '', 80);
    const rawModal = payload.postLoginModal ?? payload.post_login_modal ?? '';
    const postLoginModal = isRecord(rawModal)
      ? scrubKnowledgeText(
          [rawModal.title, rawModal.dismissText ?? rawModal.dismiss_text, rawModal.overlaySelector ?? rawModal.overlay_selector]
            .filter(Boolean)
            .join(' / '),
          180,
        )
      : scrubKnowledgeText(rawModal, 180);
    if (!entryUrl && !finalLoginUrl && !landedUrl && !authCaseId) {
      return { updated: false, key: '' };
    }
    const origin = extractOrigin(finalLoginUrl) || extractOrigin(landedUrl) || extractOrigin(entryUrl);
    const route = normalizeRoute(finalLoginUrl || landedUrl || entryUrl);
    const key = scrubKnowledgeText(`login_flow:${origin || route || 'default'}`, 120);
    const summaryParts = [
      entryUrl ? `入口 ${entryUrl}` : '',
      finalLoginUrl && finalLoginUrl !== entryUrl ? `重定向登录页 ${finalLoginUrl}` : (finalLoginUrl ? `登录页 ${finalLoginUrl}` : ''),
      landedUrl ? `登录后落地 ${landedUrl}` : '',
      authCaseId ? `前置登录用例 ${authCaseId}` : '',
      postLoginModal ? `登录后弹窗 ${postLoginModal}` : '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'flows.md', [{
      key,
      title: `[登录流程] ${route || authCaseId || '站点登录'}`,
      kind: 'login_flow',
      route,
      origin,
      entry_url: entryUrl,
      final_login_url: finalLoginUrl,
      landed_url: landedUrl,
      post_login_modal: postLoginModal,
      auth_case_id: authCaseId,
      case_ids: authCaseId ? [authCaseId] : [],
      content: summaryParts.join('；'),
    }]);
    if (isRecord(rawModal) && (rawModal.overlaySelector || rawModal.overlay_selector || rawModal.dismissText || rawModal.dismiss_text || rawModal.dismissSelector || rawModal.dismiss_selector)) {
      distillModalDismissal(projectId, {
        origin,
        route: normalizeRoute(landedUrl || finalLoginUrl || entryUrl),
        overlaySelector: rawModal.overlaySelector ?? rawModal.overlay_selector ?? '',
        title: rawModal.title ?? '',
        dismissText: rawModal.dismissText ?? rawModal.dismiss_text ?? '',
        dismissSelector: rawModal.dismissSelector ?? rawModal.dismiss_selector ?? '',
        phase: 'post_login',
      });
    }
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillFailureQuirk(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(payload.route || '');
    const frame = scrubKnowledgeText(payload.frame || '', 180);
    const errorCode = scrubKnowledgeText(payload.errorCode ?? payload.error_code ?? '', 60);
    const failedTarget = scrubKnowledgeText(payload.failedTarget ?? payload.failed_target ?? '', 180);
    const workingTarget = scrubKnowledgeText(payload.workingTarget ?? payload.working_target ?? '', 180);
    const note = scrubKnowledgeText(payload.note || '', 320);
    const overlaySelector = scrubKnowledgeText(payload.overlaySelector ?? payload.overlay_selector ?? '', 180);
    const dismissText = scrubKnowledgeText(payload.dismissText ?? payload.dismiss_text ?? '', 80);
    if (!errorCode && !failedTarget && !workingTarget && !note && !overlaySelector && !dismissText) {
      return { updated: false, key: '' };
    }
    const idTail = failedTarget || overlaySelector || dismissText || note.slice(0, 40) || 'general';
    const key = scrubKnowledgeText(`quirk:${route || 'app'}:${errorCode || 'error'}:${idTail}`, 120);
    const summaryParts = [
      errorCode ? `错误 ${errorCode}` : '',
      route ? `路由 ${route}` : '',
      frame ? `子帧 ${frame}` : '',
      failedTarget ? `失败定位 ${failedTarget}` : '',
      workingTarget ? `建议定位 ${workingTarget}` : '',
      overlaySelector ? `遮罩 ${overlaySelector}` : '',
      dismissText ? `关闭按钮「${dismissText}」` : '',
      note || '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'quirks.md', [{
      key,
      title: `[失败经验] ${errorCode ? `[${errorCode}] ` : ''}${route || failedTarget || '页面交互异常'}`,
      kind: 'selector_quirk',
      route,
      frame,
      error_code: errorCode,
      failed_target: failedTarget,
      working_target: workingTarget,
      overlay_selector: overlaySelector,
      dismiss_text: dismissText,
      note,
      content: summaryParts.join('；'),
    }]);
    if (overlaySelector || dismissText) {
      distillModalDismissal(projectId, {
        route,
        overlaySelector,
        dismissText,
        title: note || '',
        phase: 'page',
      });
    }
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillDiagBug(projectId, payload = {}) {
  if (!projectId || !isRecord(payload)) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(payload.route || '');
    const rawStatus = payload.httpStatus ?? payload.http_status ?? '';
    const httpStatus = rawStatus !== '' && rawStatus !== null && rawStatus !== undefined ? Number(rawStatus) || scrubKnowledgeText(rawStatus, 24) : '';
    const contentType = scrubKnowledgeText(payload.contentType ?? payload.content_type ?? '', 100);
    const symptom = scrubKnowledgeText(payload.symptom || '', 280);
    const caseId = scrubKnowledgeText(payload.caseId ?? payload.case_id ?? '', 80);
    if (!route && !symptom && !httpStatus) {
      return { updated: false, key: '' };
    }
    const key = scrubKnowledgeText(`bug:${route || 'app'}:${httpStatus || contentType || symptom.slice(0, 40) || caseId || 'diag'}`, 120);
    const summaryParts = [
      route ? `接口/页面 ${route}` : '',
      httpStatus ? `HTTP ${httpStatus}` : '',
      contentType ? `Content-Type ${contentType}` : '',
      symptom || '',
      caseId ? `关联用例 ${caseId}` : '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'quirks.md', [{
      key,
      title: `[已知缺陷] ${route || caseId || '异常响应'}${httpStatus ? ` (${httpStatus})` : ''}`,
      kind: 'product_bug',
      route,
      ...(httpStatus ? { http_status: httpStatus } : {}),
      content_type: contentType,
      symptom,
      case_ids: caseId ? [caseId] : [],
      content: summaryParts.join('；'),
    }]);
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

function routeRelevanceScore(entryRoute, targetRoute, entryOrigin = '', targetOrigin = '') {
  const eOrigin = String(entryOrigin || '').toLowerCase();
  const tOrigin = String(targetOrigin || '').toLowerCase();
  if (eOrigin && tOrigin && eOrigin !== tOrigin) return -1;
  const eRoute = normalizeRoute(entryRoute);
  const tRoute = normalizeRoute(targetRoute);
  if (!tRoute) return eRoute ? 1 : 2;
  if (!eRoute) return 2;
  if (eRoute === tRoute) return 10;
  if (tRoute.startsWith(`${eRoute}/`) || eRoute.startsWith(`${tRoute}/`)) return 6;
  const eStem = eRoute.split('/').filter(Boolean)[0] || '';
  const tStem = tRoute.split('/').filter(Boolean)[0] || '';
  if (eStem && tStem && eStem === tStem) return 3;
  return 0;
}

function overlayMatchScore(entryOverlay, targetOverlay) {
  if (!targetOverlay) return 0;
  const cleanTarget = String(targetOverlay).trim().toLowerCase();
  const cleanEntry = String(entryOverlay || '').trim().toLowerCase();
  if (!cleanEntry) return 1;
  if (cleanEntry === cleanTarget) return 12;
  const targetStem = normalizeOverlayStem(cleanTarget);
  const entryStem = normalizeOverlayStem(cleanEntry);
  if (entryStem && targetStem && (entryStem === targetStem || targetStem.includes(entryStem) || entryStem.includes(targetStem))) {
    return 9;
  }
  return -1;
}

function collectPlainMarkdownFallbackEntries(relFile, rawText) {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out = [];
  let heading = '';
  for (const line of lines) {
    if (line.startsWith('# ')) continue;
    if (line.startsWith('## ')) {
      heading = line.replace(/^#+\s*/, '').trim();
      continue;
    }
    if (line.startsWith('<!--')) continue;
    const text = scrubKnowledgeText(line.replace(/^[-*]\s*/, ''), 220);
    if (!text) continue;
    out.push({
      key: `plain:${relFile}:${heading || out.length + 1}`,
      title: heading || relFile,
      kind: 'ai_note',
      content: text,
      _file: relFile,
    });
    if (out.length >= 6) break;
  }
  return out;
}

function collectProjectKnowledgeEntries(projectId) {
  const entries = [];
  const nonStubFiles = [];
  for (const [name, full] of knowledgeMod.files(projectId)) {
    const ext = extname(name).toLowerCase();
    if (!INDEXABLE_EXTENSIONS.has(ext) || name === knowledgeMod.REGRESSION_HINTS_FILE) continue;
    let raw = '';
    try {
      raw = stripBom(readFileSync(full, 'utf8'));
    } catch {
      continue;
    }
    if (isStarterStub(name, raw)) continue;
    nonStubFiles.push(name);
    const parsed = [...parseStructuredMarkdown(raw).values()];
    if (parsed.length > 0) {
      for (const entry of parsed) entries.push({ ...entry, _file: name });
    } else {
      entries.push(...collectPlainMarkdownFallbackEntries(name, raw));
    }
  }
  return { entries, nonStubFiles };
}

function formatDigestBullet(entry) {
  const kind = entry.kind || 'note';
  if (kind === 'modal_dismiss') {
    const act = entry.dismiss_text ? `点「${entry.dismiss_text}」` : (entry.dismiss_selector || '关闭弹窗');
    const target = entry.overlay_selector ? `${entry.overlay_selector} ` : '';
    const scope = entry.route || entry.phase || '全局';
    return `- [弹窗/${scope}] ${target}${act}${entry.modal_title ? `（${entry.modal_title}）` : ''}`;
  }
  if (kind === 'login_flow') {
    const parts = [
      entry.entry_url && entry.final_login_url && entry.entry_url !== entry.final_login_url
        ? `${entry.entry_url} -> ${entry.final_login_url}`
        : (entry.final_login_url || entry.entry_url || ''),
      entry.landed_url ? `落地 ${entry.landed_url}` : '',
      entry.auth_case_id ? `用例 ${entry.auth_case_id}` : '',
      entry.post_login_modal ? `弹窗 ${entry.post_login_modal}` : '',
    ].filter(Boolean);
    return `- [登录] ${parts.join('；') || entry.content}`;
  }
  if (kind === 'frame_map') {
    return `- [子帧/${entry.route || 'app'}] ${entry.menu_path ? `${entry.menu_path} -> ` : ''}${entry.frame_selector || entry.frame_url_pattern || entry.content}`;
  }
  if (kind === 'nav_prefix') {
    const stepCount = Array.isArray(entry.prefix_actions) ? entry.prefix_actions.length : 0;
    return `- [前缀/${entry.route || entry.module || 'app'}] ${stepCount ? `${stepCount}步 ` : ''}${entry.frame_selector ? `子帧 ${entry.frame_selector} ` : ''}${entry.content}`;
  }
  if (kind === 'product_bug') {
    const status = entry.http_status ? `HTTP ${entry.http_status} ` : '';
    const ctype = entry.content_type ? `${entry.content_type} ` : '';
    return `- [缺陷/${entry.route || 'app'}] ${status}${ctype}${entry.symptom || entry.content}`;
  }
  if (kind === 'selector_quirk') {
    const code = entry.error_code ? `${entry.error_code} ` : '';
    const fix = entry.working_target ? `改用 ${entry.working_target}` : (entry.note || entry.content);
    return `- [坑点/${entry.route || 'app'}] ${code}${fix}`;
  }
  const routeTag = entry.route ? `/${entry.route}` : '';
  return `- [${kind}${routeTag}] ${entry.title || entry.key}：${entry.content}`;
}

function clampString(text, maxChars) {
  const limit = Math.max(40, Number(maxChars) || 300);
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

export function buildSiteKnowledgeDigest(projectId, { url = '', route = '', maxChars = 800 } = {}) {
  if (!projectId) return null;
  try {
    const { entries, nonStubFiles } = collectProjectKnowledgeEntries(projectId);
    if (entries.length === 0) return null;
    const targetRoute = normalizeRoute(route || url);
    const targetOrigin = extractOrigin(url);
    const budget = Math.max(80, Number(maxChars) || 800);

    const scored = entries
      .map((entry) => {
        const rel = routeRelevanceScore(entry.route, targetRoute, entry.origin, targetOrigin);
        if (rel < 0) return null;
        const kindScore = KIND_PRIORITY[entry.kind] ?? 30;
        return { entry, score: kindScore + rel * 12 };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || String(b.entry.updated_at || '').localeCompare(String(a.entry.updated_at || '')));

    if (scored.length === 0) return null;

    const lines = [];
    const hitKeys = [];
    const includedFiles = new Set();
    let used = 0;

    for (const { entry } of scored) {
      const bullet = clampString(formatDigestBullet(entry), Math.min(220, budget));
      const nextLen = used + (lines.length > 0 ? 1 : 0) + bullet.length;
      if (nextLen > budget) {
        if (lines.length === 0) {
          lines.push(clampString(bullet, budget));
          hitKeys.push(entry.key);
          if (entry._file) includedFiles.add(entry._file);
        }
        break;
      }
      lines.push(bullet);
      hitKeys.push(entry.key);
      if (entry._file) includedFiles.add(entry._file);
      used = nextLen;
    }

    const text = lines.join('\n');
    const summary = `${hitKeys.length} 条站点知识（来源：${[...includedFiles].join(', ') || nonStubFiles.join(', ')}）`;
    return {
      text,
      summary,
      entries_count: hitKeys.length,
      files: includedFiles.size > 0 ? [...includedFiles] : nonStubFiles,
      hit_keys: hitKeys,
    };
  } catch {
    return null;
  }
}

export function lookupRuntimeRules(projectId, { url = '', route = '', overlaySelector = '' } = {}) {
  const empty = { modal_dismissals: [], frame_maps: [], nav_prefixes: [] };
  if (!projectId) return empty;
  try {
    const targetRoute = normalizeRoute(route || url);
    const targetOrigin = extractOrigin(url);
    const allEntries = RUNTIME_RULE_FILES.flatMap((f) => readStructuredEntriesForFile(projectId, f));
    if (allEntries.length === 0) return empty;

    const modalScored = [];
    const frameScored = [];
    const prefixScored = [];

    for (const entry of allEntries) {
      const rel = routeRelevanceScore(entry.route, targetRoute, entry.origin, targetOrigin);
      if (rel < 0) continue;

      if (entry.kind === 'modal_dismiss') {
        const ovScore = overlayMatchScore(entry.overlay_selector, overlaySelector);
        if (overlaySelector && ovScore < 0) continue;
        modalScored.push({
          score: ovScore * 10 + rel * 5,
          item: {
            key: entry.key,
            origin: entry.origin || '',
            route: entry.route || '',
            overlay_selector: entry.overlay_selector || '',
            title: entry.modal_title || entry.title || '',
            dismiss_text: entry.dismiss_text || '',
            dismiss_selector: entry.dismiss_selector || '',
            phase: entry.phase || 'page',
            content: entry.content || '',
            updated_at: entry.updated_at || '',
          },
        });
      } else if (entry.kind === 'frame_map') {
        if (targetRoute && rel === 0 && entry.route) continue;
        frameScored.push({
          score: rel * 10 + (Array.isArray(entry.verified_anchors) ? entry.verified_anchors.length : 0),
          item: {
            key: entry.key,
            route: entry.route || '',
            menu_path: entry.menu_path || '',
            frame_selector: entry.frame_selector || '',
            frame_url_pattern: entry.frame_url_pattern || '',
            verified_anchors: Array.isArray(entry.verified_anchors) ? entry.verified_anchors : [],
            title: entry.title || '',
            content: entry.content || '',
            updated_at: entry.updated_at || '',
          },
        });
      } else if (entry.kind === 'nav_prefix') {
        if (targetRoute && rel === 0 && entry.route) continue;
        prefixScored.push({
          score: rel * 10 + (Array.isArray(entry.prefix_actions) ? Math.min(entry.prefix_actions.length, 5) : 0),
          item: {
            key: entry.key,
            route: entry.route || '',
            module: entry.module || '',
            prefix_actions: Array.isArray(entry.prefix_actions) ? entry.prefix_actions : [],
            frame_selector: entry.frame_selector || '',
            entry_url: entry.entry_url || '',
            title: entry.title || '',
            content: entry.content || '',
            updated_at: entry.updated_at || '',
          },
        });
      }
    }

    const byScoreDesc = (a, b) => b.score - a.score || String(b.item.updated_at).localeCompare(String(a.item.updated_at));
    return {
      modal_dismissals: modalScored.sort(byScoreDesc).map((r) => r.item),
      frame_maps: frameScored.sort(byScoreDesc).map((r) => r.item),
      nav_prefixes: prefixScored.sort(byScoreDesc).map((r) => r.item),
    };
  } catch {
    return empty;
  }
}

function tokenizeQueryText(raw) {
  const clean = String(raw ?? '').toLowerCase();
  const tokens = clean.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  return [...new Set(tokens)];
}

function extractEntryKeyFromSnippet(content) {
  if (typeof content !== 'string') return '';
  const match = /<!--\s*kb-entry:(\{.*?\})\s*-->/.exec(content);
  if (!match) return '';
  try {
    const parsed = JSON.parse(match[1]);
    return typeof parsed?.key === 'string' ? parsed.key : '';
  } catch {
    return '';
  }
}

function scoreStructuredEntryForError(entry, { targetRoute, lowerCode, lowerTarget, queryTokens }) {
  let score = 0;
  const hay = [
    entry.key,
    entry.title,
    entry.kind,
    entry.route,
    entry.overlay_selector,
    entry.modal_title,
    entry.dismiss_text,
    entry.dismiss_selector,
    entry.frame,
    entry.frame_selector,
    entry.frame_url_pattern,
    entry.error_code,
    entry.failed_target,
    entry.working_target,
    entry.symptom,
    entry.note,
    entry.content,
  ].filter(Boolean).join(' ').toLowerCase();

  if (targetRoute && entry.route) {
    const rel = routeRelevanceScore(entry.route, targetRoute);
    if (rel >= 10) score += 4;
    else if (rel >= 6) score += 2.5;
    else if (rel >= 3) score += 1;
  }

  if (lowerCode) {
    if (String(entry.error_code || '').toLowerCase() === lowerCode) score += 5;
    else if (hay.includes(lowerCode)) score += 3;
    else if (lowerCode.includes('occluded') && entry.kind === 'modal_dismiss') score += 4;
    else if ((lowerCode.includes('not_found') || lowerCode.includes('stale') || lowerCode.includes('frame'))
      && (entry.kind === 'selector_quirk' || entry.kind === 'frame_map')) score += 2.5;
    else if ((lowerCode.includes('5xx') || lowerCode.includes('download') || lowerCode.includes('http'))
      && entry.kind === 'product_bug') score += 3;
  }

  if (lowerTarget) {
    const targetStem = normalizeOverlayStem(lowerTarget);
    const entryOvStem = normalizeOverlayStem(entry.overlay_selector || '');
    if (hay.includes(lowerTarget)) score += 4;
    else if (entryOvStem && targetStem && (targetStem.includes(entryOvStem) || entryOvStem.includes(targetStem))) {
      score += 4;
    }
  }

  let tokenHits = 0;
  for (const tok of queryTokens) {
    if (hay.includes(tok)) tokenHits += 1;
  }
  score += Math.min(tokenHits * 1.2, 4.8);
  return score;
}

export function queryErrorQuirks(projectId, { route = '', errorCode = '', target = '', limit = 2 } = {}) {
  if (!projectId) return [];
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20) : 2;
  const targetRoute = normalizeRoute(route);
  const cleanCode = scrubKnowledgeText(errorCode, 60);
  const cleanTarget = scrubKnowledgeText(target, 180);
  const queryText = [targetRoute, cleanCode, cleanTarget].filter(Boolean).join(' ').trim();
  if (!queryText) return [];

  try {
    const merged = new Map();

    const addHit = (hit) => {
      const dedupeKey = hit.key || `${hit.file}::${hit.title}`;
      const existing = merged.get(dedupeKey);
      if (!existing || hit.score > existing.score) {
        merged.set(dedupeKey, hit);
      }
    };

    try {
      const stairRes = knowledgeMod.search(projectId, queryText.slice(0, 480), { limit: Math.max(cap * 2, 6) });
      for (const m of Array.isArray(stairRes?.matches) ? stairRes.matches : []) {
        const file = String(m.path || '').trim();
        if (!file || file === 'index.md' || file === knowledgeMod.REGRESSION_HINTS_FILE) continue;
        const snippet = scrubKnowledgeText(m.snippet || m.content || '', 260);
        if (!snippet) continue;
        const key = extractEntryKeyFromSnippet(m.content || m.snippet || '');
        addHit({
          file,
          title: scrubKnowledgeText(m.leaf_title || m.section_title || m.title || file, 140),
          snippet,
          score: Number(m.score) || 1,
          key,
        });
      }
    } catch {
      // Fall back to structured entry scoring if STAIR abstains or errors.
    }

    const lowerCode = cleanCode.toLowerCase();
    const lowerTarget = cleanTarget.toLowerCase();
    const queryTokens = tokenizeQueryText(queryText);
    for (const file of QUERY_FALLBACK_FILES) {
      for (const entry of readStructuredEntriesForFile(projectId, file)) {
        const score = scoreStructuredEntryForError(entry, { targetRoute, lowerCode, lowerTarget, queryTokens });
        if (score < 2.2) continue;
        addHit({
          file,
          title: entry.title || entry.key,
          snippet: scrubKnowledgeText(entry.content || formatDigestBullet(entry), 260),
          score: Number(score.toFixed(2)),
          key: entry.key,
        });
      }
    }

    return [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, cap);
  } catch {
    return [];
  }
}

function formatCompactionPiece(entry) {
  if (entry.kind === 'modal_dismiss') {
    const act = entry.dismiss_text ? `点「${entry.dismiss_text}」` : (entry.dismiss_selector || '关闭');
    return `[弹窗]${entry.route || '全局'}:${act}${entry.overlay_selector ? `(${entry.overlay_selector})` : ''}`;
  }
  if (entry.kind === 'frame_map') {
    return `[子帧]${entry.route || 'app'}:${entry.frame_selector || entry.frame_url_pattern}`;
  }
  if (entry.kind === 'product_bug') {
    return `[缺陷]${entry.route || 'app'}:${entry.http_status ? `${entry.http_status} ` : ''}${entry.symptom || entry.content}`;
  }
  if (entry.kind === 'login_flow') {
    return `[登录]${entry.final_login_url || entry.route || ''}${entry.post_login_modal ? `(${entry.post_login_modal})` : ''}`;
  }
  if (entry.kind === 'selector_quirk') {
    return `[坑点]${entry.route || 'app'}:${entry.error_code ? `${entry.error_code} ` : ''}${entry.working_target || entry.note || entry.content}`;
  }
  return `[${entry.kind || '提示'}]${entry.route || ''}:${entry.content}`;
}

export function buildCompactionSiteQuirks(projectId, { maxChars = 300 } = {}) {
  if (!projectId) return null;
  try {
    const budget = Math.max(40, Number(maxChars) || 300);
    const entries = RUNTIME_RULE_FILES
      .flatMap((file) => readStructuredEntriesForFile(projectId, file))
      .filter((entry) => COMPACTION_KINDS.has(entry.kind))
      .sort((a, b) => (
        (KIND_PRIORITY[b.kind] ?? 0) - (KIND_PRIORITY[a.kind] ?? 0)
        || String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      ));
    if (entries.length === 0) return null;

    const pieces = [];
    let used = 0;
    for (const entry of entries) {
      const piece = clampString(formatCompactionPiece(entry), Math.min(110, budget));
      const nextLen = used + (pieces.length > 0 ? 2 : 0) + piece.length;
      if (nextLen > budget) {
        if (pieces.length === 0) pieces.push(clampString(piece, budget));
        break;
      }
      pieces.push(piece);
      used = nextLen;
    }
    return pieces.length > 0 ? clampString(pieces.join('; '), budget) : null;
  } catch {
    return null;
  }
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

function extractFailureDiagnosticsList({ failure, failures, diagnostics, error, verdict, items }) {
  const rawList = [];
  if (isRecord(failure)) rawList.push(failure);
  if (Array.isArray(failures)) rawList.push(...failures.filter(isRecord));
  if (isRecord(diagnostics)) rawList.push(diagnostics);
  if (Array.isArray(diagnostics)) rawList.push(...diagnostics.filter(isRecord));
  if (isRecord(error)) rawList.push(error);
  if (isRecord(verdict) && (verdict.error_code || verdict.category || verdict.failure_category || verdict.reason || verdict.diagnostics)) {
    rawList.push(isRecord(verdict.diagnostics) ? { ...verdict, ...verdict.diagnostics } : verdict);
  }
  for (const item of items) {
    if (isRecord(item.failure)) rawList.push(item.failure);
    if (isRecord(item.diagnostics)) rawList.push(item.diagnostics);
  }
  return rawList;
}

function distillCaseFailures(projectId, route, diagList) {
  for (const diag of diagList.slice(0, 8)) {
    const rawCode = String(
      diag.errorCode || diag.error_code || diag.category || diag.failure_category || diag.code || '',
    ).trim();
    const reason = String(diag.note || diag.reason || diag.message || diag.actual || '').trim();
    const inferredCode = rawCode || (
      /target_occluded|遮挡|shade|layer/i.test(reason)
        ? 'target_occluded'
        : /locator_not_found|找不到元素|not_found/i.test(reason)
          ? 'locator_not_found'
          : /iframe|frame_mismatch|子帧/i.test(reason)
            ? 'iframe_mismatch'
            : ''
    );
    const overlaySelector = String(
      diag.overlaySelector || diag.overlay_selector || diag.mask?.selector || diag.layer?.selector || '',
    ).trim();
    const dismissText = String(
      diag.dismissText
      || diag.dismiss_text
      || (Array.isArray(diag.mask?.buttons) ? diag.mask.buttons[0] : '')
      || '',
    ).trim();
    if (!inferredCode && !overlaySelector && !dismissText && !diag.failed_target && !diag.failedTarget) continue;
    distillFailureQuirk(projectId, {
      route: diag.route || diag.url || route,
      frame: diag.frame || diag.frame_selector || diag.active_frame_url || '',
      errorCode: inferredCode,
      failedTarget: diag.failedTarget || diag.failed_target || diag.target || diag.selector || '',
      workingTarget: diag.workingTarget || diag.working_target || '',
      note: reason,
      overlaySelector,
      dismissText,
    });
  }
}

export async function syncCaseKnowledge(projectId, {
  submitted = [],
  publishedIds = [],
  landedUrl = '',
  pathInfo = null,
  declaredBug = '',
  stagedId = '',
  failure = null,
  failures = [],
  diagnostics = null,
  error = null,
  verdict = null,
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
        key: `bug:${route || primary.module || 'app'}:${(primary.title || cid).slice(0, 48)}`,
        title: `[已知缺陷] ${primary.title || cid}`,
        kind: 'product_bug',
        module: String(primary.module || ''),
        route,
        case_ids: [cid],
        symptom: declaredBug,
        content: declaredBug,
      }]);
    }

    const failureDiagnostics = extractFailureDiagnosticsList({
      failure,
      failures,
      diagnostics,
      error,
      verdict,
      items,
    });
    if (failureDiagnostics.length > 0) {
      distillCaseFailures(projectId, route, failureDiagnostics);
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
      if (item.as_login || item.kind === 'login') {
        distillLoginFlow(projectId, {
          entryUrl: String(item.entry_url || item.start_url || item.automation?.start_url || startUrl).trim(),
          finalLoginUrl: String(item.final_login_url || item.login_url || item.start_url || startUrl).trim(),
          landedUrl: effUrl,
          postLoginModal: item.post_login_modal || '',
          authCaseId: pubId,
        });
      }
      if (pathInfo?.frame_key || pathInfo?.frame_selector) {
        distillFrameMap(projectId, {
          route: pathInfo.route || route,
          frameSelector: pathInfo.frame_selector || pathInfo.frame_key || '',
          frameUrlPattern: pathInfo.frame_url || '',
        });
      }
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
      const raw = stripBom(readFileSync(full, 'utf8'));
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
