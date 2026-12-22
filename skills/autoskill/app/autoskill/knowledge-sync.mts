import { textOrEmpty } from './core/text.mts';
import { existsSync, readFileSync } from 'node:fs';
import { extname, posix } from 'node:path';
import { atomicWrite, isRecord, sha256, stripBom } from './files.mts';
import * as knowledgeMod from './knowledge.mts';
import { INDEXABLE_EXTENSIONS } from './knowledge-stair.mts';
import { withProjectLock } from './locking.mts';
import * as observedTestIds from './observed-testids.mts';
import { withWorkspace, workspace } from './paths.mts';

type Rec = Record<string, unknown>;
type KnowledgeEntry = Rec & { key: string; _file?: string };
type PrefixAction = Record<string, string | number | boolean>;

function asRec(value: unknown): Rec | null {
  return isRecord(value) ? (value as Rec) : null;
}

const ENTRY_MARKER_RE = /^<!--\s*kb-entry:(\{.*\})\s*-->$/;
const MAX_ENTRIES_PER_FILE = 200;
const MAX_QUIRKS_PER_FILE = 40;
const MAX_BYTES_PER_FILE = 32 * 1024;
const QUIRK_DEDUPE_KINDS = new Set(['selector_quirk', 'modal_dismiss', 'blocker']);
const TRANSIENT_SCRIPT_ERROR_RE = /\bTypeError:[^\n]{0,80}is not a function\b|\bReferenceError:|\bCannot read propert(?:y|ies) of (?:undefined|null)\b|\bis not defined\b|\bECONNRESET\b|\bERR_CONNECTION_REFUSED\b/i;
const RUNTIME_RULE_FILES = Object.freeze(['quirks.md', 'routes.md', 'flows.md', 'business-rules.md']);
const QUERY_FALLBACK_FILES = Object.freeze(['quirks.md', 'routes.md', 'flows.md', 'business-rules.md']);

const FILE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'routes.md': '# 页面路径',
  'flows.md': '# 业务流与上下游依赖',
  'quirks.md': '# 系统坑点',
  'glossary.md': '# 名词词典',
  'business-rules.md': '# 业务规则',
  'regression-hints.md': '# 回归与特性验证提示',
});

const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_])(["']?)(?:bearer|token|apikey|api_key|secret|password|passwd|pwd|authorization|sessionid|cookie)\1\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"`}\]]+)/gi,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
  /\{\{SECRET:[^}]+\}\}/gi,
];

const SCRIPT_LOCATOR_CATEGORIES = new Set(['locator_not_found', 'entry_not_found', 'missing_variable', 'script_locator']);
const EXECUTION_CATEGORIES = new Set(['timeout', 'environment', 'missing_secret', 'unauthorized_origin', 'blocked']);
const SCRIPT_LOCATOR_REASON_RE = /\bSyntaxError\b|is not a valid selector|invalid selector|querySelector(?:All)?.*failed|shadow.*(?:SyntaxError|selector)/i;
const RENDERED_ENTRY_BULLET_RE = /^-\s*(?:类型|模块|路由|弹窗处理|子帧映射|失败模式|响应特征|需求偏差|关联用例|前置链路|要点|更新时间)：/;

const STRUCTURED_STRING_FIELDS: ReadonlyArray<readonly [string, number]> = Object.freeze([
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
  ['req_id', 80],
  ['deviation_type', 60],
  ['requirement_expected', 320],
  ['observed_actual', 400],
  ['evidence_ref', 240],
  ['source', 60],
  ['recorded_at', 48],
]);

const KIND_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  modal_dismiss: 100,
  login_flow: 95,
  requirement_deviation: 92,
  frame_map: 90,
  product_bug: 88,
  business_rule: 86,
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
  'requirement_deviation',
  'business_rule',
  'selector_quirk',
  'blocker',
  'out_of_scope',
  'login_flow',
]);

export function scrubKnowledgeText(raw: unknown, maxLen = 600): string {
  let text = textOrEmpty(raw).replaceAll('\0', '').trim();
  for (const pattern of SECRET_PATTERNS) {
    text = pattern.source.includes('://')
      ? text.replace(pattern, '$1[REDACTED]@')
      : text.replace(pattern, '[REDACTED]');
  }
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function scrubStringArray(raw: unknown, maxItems = 16, maxLen = 120): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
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

function scrubPrefixAction(action: unknown): PrefixAction | null {
  if (typeof action === 'string') {
    const clean = scrubKnowledgeText(action, 160);
    return clean ? { raw: clean } : null;
  }
  const rec = asRec(action);
  if (!rec) return null;
  const out: PrefixAction = {};
  const allowedKeys = [
    'action', 'type', 'op', 'cmd', 'target', 'selector', 'locator', 'ref',
    'text', 'name', 'role', 'value', 'url', 'frame', 'frame_selector', 'frame_url', 'key',
  ];
  for (const k of allowedKeys) {
    const val = rec[k];
    if (val === undefined || val === null || val === '') continue;
    if (typeof val === 'boolean' || typeof val === 'number') {
      out[k] = val;
    } else if (typeof val === 'string') {
      const cleaned = scrubKnowledgeText(val, 180);
      if (cleaned) out[k] = cleaned;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function scrubPrefixActions(raw: unknown, maxItems = 20): PrefixAction[] {
  if (!Array.isArray(raw)) return [];
  const out: PrefixAction[] = [];
  for (const item of raw) {
    const cleaned = scrubPrefixAction(item);
    if (cleaned) {
      out.push(cleaned);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function extractOrigin(rawUrl: unknown): string {
  const clean = textOrEmpty(rawUrl).trim();
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    if (/^https?:$/i.test(parsed.protocol)) return parsed.origin.toLowerCase();
  } catch {
    // Ignore non-URL strings.
  }
  return '';
}

function normalizeRoute(raw: unknown): string {
  const clean = textOrEmpty(raw).trim();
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
    const noQuery = clean.split('?')[0] ?? '';
    const normalized = noQuery.length > 1 ? noQuery.replace(/\/+$/, '') : noQuery;
    return scrubKnowledgeText(normalized || '/', 180);
  }
  return scrubKnowledgeText(clean, 180);
}

function normalizeSelectorValue(raw: unknown): string {
  const rec = asRec(raw);
  if (rec) {
    const value = textOrEmpty(rec.value);
    if (!value) return '';
    if (rec.by === 'id') return `#${value}`;
    if (rec.by === 'testid') return `[data-testid=${JSON.stringify(value)}]`;
    return value;
  }
  return textOrEmpty(raw);
}

function normalizeOverlayStem(selector: unknown): string {
  return textOrEmpty(selector)
    .trim()
    .toLowerCase()
    .replace(/\d+(?=$|[\s.,#:[\]>+~])/g, '');
}

function normalizeTargetFile(rawFile: unknown, fallback = 'quirks.md'): string {
  const cleaned = String(rawFile || fallback)
    .trim()
    .replace(/^knowledge\//, '');
  const rel = knowledgeMod.relativePath(cleaned || fallback);
  const firstSegment = rel.split('/', 1)[0] ?? '';
  if (firstSegment.toLowerCase() === 'raw') {
    throw new Error('原始资料目录只读，请写入顶层 Markdown 知识文件');
  }
  if (extname(rel).toLowerCase() !== '.md') {
    throw new Error('知识库文件需以 .md 结尾');
  }
  return rel;
}

function defaultHeaderFor(relFile: string): string {
  if (FILE_HEADERS[relFile]) return FILE_HEADERS[relFile] ?? `# ${relFile}`;
  const stem = posix.basename(relFile, '.md');
  return `# ${stem}`;
}

interface ParsedStructuredMarkdown {
  entries: Map<string, KnowledgeEntry>;
  freeformSections: string[];
}

function splitStructuredMarkdown(rawText: string, relFile: string): ParsedStructuredMarkdown {
  const entries = new Map<string, KnowledgeEntry>();
  const freeformSections: string[] = [];
  if (typeof rawText !== 'string' || !rawText.trim() || isStarterStub(relFile, rawText)) {
    return { entries, freeformSections };
  }
  const lines = rawText.split(/\r?\n/);
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trimStart().startsWith('## ')) {
      if (current.length > 0) blocks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current);

  for (let idx = 0; idx < blocks.length; idx += 1) {
    const block = blocks[idx];
    if (!block) continue;
    let markerFound = false;
    for (const line of block) {
      const match = ENTRY_MARKER_RE.exec(line.trim());
      if (!match?.[1]) continue;
      markerFound = true;
      try {
        const parsed = JSON.parse(match[1]) as unknown;
        const rec = asRec(parsed);
        if (rec && typeof rec.key === 'string' && rec.key) {
          entries.set(rec.key, rec as KnowledgeEntry);
        }
      } catch (parseErr) {
        const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
        console.warn(`[autoskill:knowledge-sync] skipping malformed marker line: ${reason}`);
      }
    }
    if (markerFound) {
      const headingLine = block[0]?.trimStart().startsWith('## ') ? block[0] : '';
      const extraLines = block
        .slice(headingLine ? 1 : 0)
        .filter((line) => {
          const trimmed = line.trim();
          return trimmed.length > 0 && !ENTRY_MARKER_RE.test(trimmed) && !RENDERED_ENTRY_BULLET_RE.test(trimmed);
        });
      if (extraLines.length > 0) {
        freeformSections.push(headingLine ? [headingLine, ...extraLines].join('\n') : extraLines.join('\n'));
      }
      continue;
    }
    const trimmedLines = [...block];
    if (idx === 0 && !trimmedLines[0]?.trimStart().startsWith('## ')) {
      const firstNonEmpty = trimmedLines.findIndex((l) => l.trim().length > 0);
      if (firstNonEmpty >= 0 && /^#\s+/.test(trimmedLines[firstNonEmpty] ?? '')) {
        trimmedLines.splice(firstNonEmpty, 1);
      }
    }
    while (trimmedLines.length > 0 && !trimmedLines[0]?.trim()) {
      trimmedLines.shift();
    }
    while (trimmedLines.length > 0 && !trimmedLines[trimmedLines.length - 1]?.trim()) {
      trimmedLines.pop();
    }
    if (trimmedLines.length > 0) {
      freeformSections.push(trimmedLines.join('\n'));
    }
  }
  return { entries, freeformSections };
}

function parseStructuredMarkdown(rawText: string): Map<string, KnowledgeEntry> {
  return splitStructuredMarkdown(rawText, '').entries;
}

function normalizeQuirkSignature(raw: unknown): string {
  return textOrEmpty(raw)
    .toLowerCase()
    .replace(/@e\d+/g, '@ref')
    .replace(/:nth-(?:of-type|child)\(\d+\)/g, ':nth')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, 'ts')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'uuid')
    .replace(/\b[0-9a-f]{8,}\b/g, 'hex')
    .replace(/:\d+:\d+/g, '')
    .replace(/\d+(?=$|[\s.,#:[\]>+~])/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

function quirkDedupeSignature(entry: KnowledgeEntry): string | null {
  const kind = textOrEmpty(entry.kind).trim().toLowerCase();
  if (!QUIRK_DEDUPE_KINDS.has(kind)) return null;
  const route = normalizeRoute(entry.route ?? '');
  const sigSource = kind === 'modal_dismiss'
    ? (entry.overlay_selector || entry.dismiss_selector || entry.dismiss_text || entry.modal_title || entry.title || entry.key)
    : (entry.error_code
      ? `${String(entry.error_code)}:${String(entry.failed_target || entry.overlay_selector || entry.dismiss_text || entry.note || entry.title || '')}`
      : (entry.failed_target || entry.overlay_selector || entry.note || entry.title || entry.key));
  const sig = normalizeQuirkSignature(sigSource);
  return sig ? `${kind}|${route}|${sig}` : null;
}

function dedupeQuirkEntries(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  const out: KnowledgeEntry[] = [];
  const sigIndex = new Map<string, number>();
  for (const entry of entries) {
    const sig = quirkDedupeSignature(entry);
    if (!sig) {
      out.push(entry);
      continue;
    }
    const existingIdx = sigIndex.get(sig);
    if (existingIdx === undefined) {
      sigIndex.set(sig, out.length);
      out.push(entry);
    } else {
      const prev = out[existingIdx];
      if (!prev || textOrEmpty(entry.updated_at) >= textOrEmpty(prev.updated_at)) {
        out[existingIdx] = entry;
      }
    }
  }
  return out;
}

function capSelectorQuirks(entries: KnowledgeEntry[], maxQuirks: number): KnowledgeEntry[] {
  const quirkIndices = entries
    .map((entry, idx) => ({ idx, kind: textOrEmpty(entry.kind), updatedAt: textOrEmpty(entry.updated_at) }))
    .filter((item) => item.kind === 'selector_quirk');
  if (quirkIndices.length <= maxQuirks) return entries;
  quirkIndices.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.idx - b.idx);
  const dropped = new Set(quirkIndices.slice(0, quirkIndices.length - maxQuirks).map((item) => item.idx));
  return entries.filter((_, idx) => !dropped.has(idx));
}

function evictOverflowEntries(entries: KnowledgeEntry[], maxCount: number): KnowledgeEntry[] {
  const deduped = capSelectorQuirks(dedupeQuirkEntries(entries), MAX_QUIRKS_PER_FILE);
  if (deduped.length <= maxCount) return deduped;
  const ranked = deduped.map((entry, idx) => ({
    idx,
    priority: KIND_PRIORITY[textOrEmpty(entry.kind)] ?? 30,
    updatedAt: textOrEmpty(entry.updated_at),
  }));
  ranked.sort((a, b) => (
    a.priority - b.priority
    || a.updatedAt.localeCompare(b.updatedAt)
    || a.idx - b.idx
  ));
  const dropCount = deduped.length - maxCount;
  const dropped = new Set(ranked.slice(0, dropCount).map((item) => item.idx));
  return deduped.filter((_, idx) => !dropped.has(idx));
}

function renderStructuredFileContent(header: string, freeformSections: string[], entries: KnowledgeEntry[]): string {
  const bodyLines = [header, ''];
  for (const section of freeformSections) {
    bodyLines.push(section, '');
  }
  for (const entry of entries) {
    bodyLines.push(...renderEntryLines(entry));
  }
  return `${bodyLines.join('\n').trimEnd()}\n`;
}

function enforceByteBudget(
  header: string,
  freeformSections: string[],
  entries: KnowledgeEntry[],
  maxBytes: number,
): { entries: KnowledgeEntry[]; content: string } {
  let current = entries;
  let content = renderStructuredFileContent(header, freeformSections, current);
  while (Buffer.byteLength(content, 'utf8') > maxBytes && current.length > 1) {
    let dropIdx = -1;
    let lowestPriority = 86;
    let oldestTime = '';
    for (let idx = 0; idx < current.length; idx += 1) {
      const entry = current[idx];
      if (!entry) continue;
      const priority = KIND_PRIORITY[textOrEmpty(entry.kind)] ?? 30;
      if (priority >= 86) continue;
      const updatedAt = textOrEmpty(entry.updated_at);
      if (dropIdx === -1 || priority < lowestPriority || (priority === lowestPriority && updatedAt < oldestTime)) {
        dropIdx = idx;
        lowestPriority = priority;
        oldestTime = updatedAt;
      }
    }
    if (dropIdx === -1) break;
    current = current.filter((_, idx) => idx !== dropIdx);
    content = renderStructuredFileContent(header, freeformSections, current);
  }
  return { entries: current, content };
}

function readStructuredEntriesForFile(projectId: string, relFile: string): KnowledgeEntry[] {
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

function renderEntryLines(entry: KnowledgeEntry): string[] {
  const persisted: Rec = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k.startsWith('_') || v === undefined || v === null || v === '') continue;
    persisted[k] = v;
  }
  const lines = [
    `## ${String(entry.title || entry.key || '未命名条目').replace(/[\r\n]+/g, ' ').replace(/^#+\s*/, '').trim()}`,
    `<!-- kb-entry:${JSON.stringify(persisted)} -->`,
  ];
  if (entry.kind) lines.push(`- 类型：${String(entry.kind)}`);
  if (entry.module) lines.push(`- 模块：${String(entry.module)}`);
  if (entry.route) lines.push(`- 路由：${String(entry.route)}`);
  if (entry.overlay_selector || entry.dismiss_text || entry.dismiss_selector) {
    const parts = [
      entry.overlay_selector ? `遮罩 ${String(entry.overlay_selector)}` : '',
      entry.dismiss_text ? `按钮「${String(entry.dismiss_text)}」` : '',
      entry.dismiss_selector ? `定位 ${String(entry.dismiss_selector)}` : '',
      entry.phase ? `阶段 ${String(entry.phase)}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 弹窗处理：${parts.join('，')}`);
  }
  if (entry.frame_selector || entry.frame_url_pattern) {
    const parts = [
      entry.menu_path ? `菜单 ${String(entry.menu_path)}` : '',
      entry.frame_selector ? `选择器 ${String(entry.frame_selector)}` : '',
      entry.frame_url_pattern ? `地址 ${String(entry.frame_url_pattern)}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 子帧映射：${parts.join('，')}`);
  }
  if (entry.error_code || entry.failed_target || entry.working_target) {
    const parts = [
      entry.error_code ? `错误码 ${String(entry.error_code)}` : '',
      entry.frame ? `子帧 ${String(entry.frame)}` : '',
      entry.failed_target ? `失败定位 ${String(entry.failed_target)}` : '',
      entry.working_target ? `可用定位 ${String(entry.working_target)}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 失败模式：${parts.join('，')}`);
  }
  if (entry.http_status || entry.content_type) {
    const parts = [
      entry.http_status ? `HTTP ${String(entry.http_status)}` : '',
      entry.content_type ? `Content-Type ${String(entry.content_type)}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 响应特征：${parts.join('，')}`);
  }
  if (entry.req_id || entry.deviation_type) {
    const parts = [
      entry.req_id ? `需求ID ${String(entry.req_id)}` : '',
      entry.deviation_type ? `偏差类型 ${String(entry.deviation_type)}` : '',
      entry.requirement_expected ? `需求预期 ${String(entry.requirement_expected)}` : '',
      entry.observed_actual ? `实际观测 ${String(entry.observed_actual)}` : '',
      entry.evidence_ref ? `观测证据 ${String(entry.evidence_ref)}` : '',
    ].filter(Boolean);
    if (parts.length) lines.push(`- 需求偏差：${parts.join('，')}`);
  }
  if (Array.isArray(entry.case_ids) && entry.case_ids.length > 0) {
    lines.push(`- 关联用例：${entry.case_ids.join(', ')}`);
  }
  if (Array.isArray(entry.setup_cases) && entry.setup_cases.length > 0) {
    lines.push(`- 前置链路：${entry.setup_cases.join(' -> ')}`);
  }
  if (entry.content) lines.push(`- 要点：${String(entry.content)}`);
  if (entry.updated_at) lines.push(`- 更新时间：${String(entry.updated_at)}`);
  lines.push('');
  return lines;
}

function atomicWriteUtf8(fullPath: string, content: string): void {
  atomicWrite(fullPath, content);
}

function mergeStructuredEntry(prev: KnowledgeEntry | undefined, item: Rec, key: string, nowIso: string): KnowledgeEntry {
  const mergedCases = [...new Set([
    ...(Array.isArray(prev?.case_ids) ? prev.case_ids : []),
    ...(Array.isArray(item.case_ids) ? item.case_ids : []),
  ].map((c) => scrubKnowledgeText(c, 80)).filter(Boolean))];
  const mergedSetup = [...new Set([
    ...(Array.isArray(prev?.setup_cases) ? prev.setup_cases : []),
    ...(Array.isArray(item.setup_cases) ? item.setup_cases : []),
  ].map((c) => scrubKnowledgeText(c, 80)).filter(Boolean))];

  const merged: KnowledgeEntry = {
    key,
    title: scrubKnowledgeText(item.title || prev?.title || key, 140),
    ...(item.kind || prev?.kind ? { kind: scrubKnowledgeText(item.kind || prev?.kind, 40) } : {}),
    ...(item.module || prev?.module ? { module: scrubKnowledgeText(item.module || prev?.module, 80) } : {}),
    ...(item.route || prev?.route ? { route: scrubKnowledgeText(item.route || prev?.route, 180) } : {}),
    ...(mergedCases.length ? { case_ids: mergedCases.slice(0, 25) } : {}),
    ...(mergedSetup.length ? { setup_cases: mergedSetup.slice(0, 12) } : {}),
    content: scrubKnowledgeText(item.content ?? item.detail ?? item.summary ?? prev?.content ?? '', 600),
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

export function upsertKnowledgeEntries(
  projectId: string,
  relFileRaw: string,
  incomingList: unknown[],
  options: { root?: string } = {},
): Rec | null {
  if (!projectId || !Array.isArray(incomingList) || incomingList.length === 0) return null;
  const relFile = normalizeTargetFile(relFileRaw);
  const run = (): Rec | null => withProjectLock(projectId, () => {
    const fullPath = knowledgeMod.filePath(projectId, relFile);
    let existingText = '';
    if (existsSync(fullPath)) {
      existingText = stripBom(readFileSync(fullPath, 'utf8'));
    }
    const { entries: map, freeformSections } = splitStructuredMarkdown(existingText, relFile);
    const nowIso = new Date().toISOString();
    for (const rawItem of incomingList) {
      const item = asRec(rawItem);
      if (!item) continue;
      const key = scrubKnowledgeText(item.key || item.title || '', 120);
      if (!key) continue;
      map.set(key, mergeStructuredEntry(map.get(key), item, key, nowIso));
    }
    const bounded = evictOverflowEntries([...map.values()], MAX_ENTRIES_PER_FILE);
    const header = defaultHeaderFor(relFile);
    const { entries: allEntries, content: finalContent } = enforceByteBudget(header, freeformSections, bounded, MAX_BYTES_PER_FILE);
    atomicWriteUtf8(fullPath, finalContent);
    (knowledgeMod as { invalidateProjectIndex?: (id: string) => void }).invalidateProjectIndex?.(projectId);
    const bytes = Buffer.byteLength(finalContent, 'utf8');
    const contentRevision = sha256(finalContent);
    return {
      project_id: projectId,
      file: `knowledge/${relFile}`,
      bytes,
      total_entries: allEntries.length,
      content_revision: contentRevision,
    };
  }) as Rec | null;
  return options.root ? withWorkspace(options.root, run) : run();
}

export function upsertAiKnowledgeNote(projectId: string, payload: Rec = {}): Rec {
  const relFile = normalizeTargetFile(payload.file || 'quirks.md');
  const title = scrubKnowledgeText(payload.title || payload.key || '', 140);
  const content = scrubKnowledgeText(payload.content || payload.summary || payload.note || '', 600);
  if (!title && !content) {
    throw new Error('knowledge.upsert 需要提供非空的 title 或 content');
  }
  const effectiveTitle = title || content.slice(0, 48);
  const key = scrubKnowledgeText(payload.key || `${String(payload.module || '')}:${effectiveTitle}`, 120) || effectiveTitle;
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

export function distillModalDismissal(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const rawOrigin = rec.origin || '';
    const rawRoute = rec.route || '';
    const origin = extractOrigin(rawOrigin) || extractOrigin(rawRoute) || scrubKnowledgeText(rawOrigin, 180);
    const route = normalizeRoute(rawRoute);
    const rawOverlay = rec.overlaySelector ?? rec.overlay_selector ?? '';
    const overlaySelector = scrubKnowledgeText(normalizeSelectorValue(rawOverlay), 180);
    const modalTitle = scrubKnowledgeText(rec.title ?? rec.modal_title ?? '', 100);
    const dismissText = scrubKnowledgeText(rec.dismissText ?? rec.dismiss_text ?? '', 80);
    const dismissSelector = scrubKnowledgeText(rec.dismissSelector ?? rec.dismiss_selector ?? '', 180);
    const phase = scrubKnowledgeText(rec.phase || 'page', 40) || 'page';
    if (TRANSIENT_SCRIPT_ERROR_RE.test(modalTitle) && !overlaySelector && !dismissText && !dismissSelector) {
      return { updated: false, key: '' };
    }
    if (!overlaySelector && !dismissText && !dismissSelector && !modalTitle) {
      return { updated: false, key: '' };
    }
    const idPart = normalizeQuirkSignature(overlaySelector || dismissText || dismissSelector || modalTitle) || 'modal';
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

export function distillFrameMap(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(rec.route || '');
    const rawMenu = rec.menuPath ?? rec.menu_path ?? '';
    const menuPath = Array.isArray(rawMenu)
      ? scrubKnowledgeText(rawMenu.map((m) => String(m ?? '').trim()).filter(Boolean).join(' > '), 180)
      : scrubKnowledgeText(rawMenu, 180);
    const frameSelector = scrubKnowledgeText(rec.frameSelector ?? rec.frame_selector ?? '', 180);
    const frameUrlPattern = scrubKnowledgeText(rec.frameUrlPattern ?? rec.frame_url_pattern ?? '', 200);
    const verifiedAnchors = scrubStringArray(rec.verifiedAnchors ?? rec.verified_anchors ?? [], 12, 120);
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

export function distillNavPrefix(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const entryUrl = scrubKnowledgeText(rec.entryUrl ?? rec.entry_url ?? '', 240);
    const route = normalizeRoute(rec.route || entryUrl);
    const mod = scrubKnowledgeText(rec.module || '', 80);
    const frameSelector = scrubKnowledgeText(rec.frameSelector ?? rec.frame_selector ?? '', 180);
    const prefixActions = scrubPrefixActions(rec.prefixActions ?? rec.prefix_actions ?? [], 20);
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

export function distillLoginFlow(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const entryUrl = scrubKnowledgeText(rec.entryUrl ?? rec.entry_url ?? '', 240);
    const finalLoginUrl = scrubKnowledgeText(rec.finalLoginUrl ?? rec.final_login_url ?? '', 240);
    const landedUrl = scrubKnowledgeText(rec.landedUrl ?? rec.landed_url ?? '', 240);
    const authCaseId = scrubKnowledgeText(rec.authCaseId ?? rec.auth_case_id ?? '', 80);
    const rawModal = rec.postLoginModal ?? rec.post_login_modal ?? '';
    const modalRec = asRec(rawModal);
    const postLoginModal = modalRec
      ? scrubKnowledgeText(
          [modalRec.title, modalRec.dismissText ?? modalRec.dismiss_text, modalRec.overlaySelector ?? modalRec.overlay_selector]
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
    if (modalRec && (modalRec.overlaySelector || modalRec.overlay_selector || modalRec.dismissText || modalRec.dismiss_text || modalRec.dismissSelector || modalRec.dismiss_selector)) {
      distillModalDismissal(projectId, {
        origin,
        route: normalizeRoute(landedUrl || finalLoginUrl || entryUrl),
        overlaySelector: modalRec.overlaySelector ?? modalRec.overlay_selector ?? '',
        title: modalRec.title ?? '',
        dismissText: modalRec.dismissText ?? modalRec.dismiss_text ?? '',
        dismissSelector: modalRec.dismissSelector ?? modalRec.dismiss_selector ?? '',
        phase: 'post_login',
      });
    }
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillFailureQuirk(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(rec.route || '');
    const frame = scrubKnowledgeText(rec.frame || '', 180);
    const errorCode = scrubKnowledgeText(rec.errorCode ?? rec.error_code ?? '', 60);
    const failedTarget = scrubKnowledgeText(rec.failedTarget ?? rec.failed_target ?? '', 180);
    const workingTarget = scrubKnowledgeText(rec.workingTarget ?? rec.working_target ?? '', 180);
    const note = scrubKnowledgeText(rec.note || '', 200);
    const overlaySelector = scrubKnowledgeText(rec.overlaySelector ?? rec.overlay_selector ?? '', 180);
    const dismissText = scrubKnowledgeText(rec.dismissText ?? rec.dismiss_text ?? '', 80);
    if (TRANSIENT_SCRIPT_ERROR_RE.test(note) && errorCode !== 'target_occluded') {
      return { updated: false, key: '' };
    }
    if (!errorCode && !failedTarget && !workingTarget && !note && !overlaySelector && !dismissText) {
      return { updated: false, key: '' };
    }
    const idTail = normalizeQuirkSignature(failedTarget || overlaySelector || dismissText || note) || 'general';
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
      content: scrubKnowledgeText(summaryParts.join('；'), 280),
    }]);
    if (overlaySelector && !TRANSIENT_SCRIPT_ERROR_RE.test(note)) {
      distillModalDismissal(projectId, {
        route,
        overlaySelector,
        dismissText,
        title: scrubKnowledgeText(overlaySelector || dismissText || route, 60),
        phase: 'page',
      });
    }
    return { updated: Boolean(res), key };
  } catch {
    return { updated: false, key: '' };
  }
}

export function distillDiagBug(projectId: string, payload: unknown = {}): { updated: boolean; key: string } {
  const rec = asRec(payload);
  if (!projectId || !rec) return { updated: false, key: '' };
  try {
    const route = normalizeRoute(rec.route || '');
    const rawStatus = rec.httpStatus ?? rec.http_status ?? '';
    const httpStatus = rawStatus !== '' && rawStatus !== null && rawStatus !== undefined ? Number(rawStatus) || scrubKnowledgeText(rawStatus, 24) : '';
    const contentType = scrubKnowledgeText(rec.contentType ?? rec.content_type ?? '', 100);
    const symptom = scrubKnowledgeText(rec.symptom || '', 280);
    const caseId = scrubKnowledgeText(rec.caseId ?? rec.case_id ?? '', 80);
    if (!route && !symptom && !httpStatus) {
      return { updated: false, key: '' };
    }
    const key = scrubKnowledgeText(`bug:${route || 'app'}:${String(httpStatus) || contentType || symptom.slice(0, 40) || caseId || 'diag'}`, 120);
    const summaryParts = [
      route ? `接口/页面 ${route}` : '',
      httpStatus ? `HTTP ${String(httpStatus)}` : '',
      contentType ? `Content-Type ${contentType}` : '',
      symptom || '',
      caseId ? `关联用例 ${caseId}` : '',
    ].filter(Boolean);
    const res = upsertKnowledgeEntries(projectId, 'quirks.md', [{
      key,
      title: `[已知缺陷] ${route || caseId || '异常响应'}${httpStatus ? ` (${String(httpStatus)})` : ''}`,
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

function routeRelevanceScore(entryRoute: unknown, targetRoute: string, entryOrigin: unknown = '', targetOrigin = ''): number {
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

function overlayMatchScore(entryOverlay: unknown, targetOverlay: unknown): number {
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

function collectPlainMarkdownFallbackEntries(relFile: string, rawText: string): KnowledgeEntry[] {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: KnowledgeEntry[] = [];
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

function collectProjectKnowledgeEntries(projectId: string): { entries: KnowledgeEntry[]; nonStubFiles: string[] } {
  const entries: KnowledgeEntry[] = [];
  const nonStubFiles: string[] = [];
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
      for (const entry of parsed) {
        entries.push({ ...entry, _file: name });
      }
    } else {
      entries.push(...collectPlainMarkdownFallbackEntries(name, raw));
    }
  }
  return { entries, nonStubFiles };
}

function formatDigestBullet(entry: KnowledgeEntry): string {
  const kind = String(entry.kind || 'note');
  if (kind === 'modal_dismiss') {
    const act = entry.dismiss_text ? `点「${String(entry.dismiss_text)}」` : String(entry.dismiss_selector || '关闭弹窗');
    const target = entry.overlay_selector ? `${String(entry.overlay_selector)} ` : '';
    const scope = String(entry.route || entry.phase || '全局');
    return `- [弹窗/${scope}] ${target}${act}${entry.modal_title ? `（${String(entry.modal_title)}）` : ''}`;
  }
  if (kind === 'login_flow') {
    const parts = [
      entry.entry_url && entry.final_login_url && entry.entry_url !== entry.final_login_url
        ? `${String(entry.entry_url)} -> ${String(entry.final_login_url)}`
        : String(entry.final_login_url || entry.entry_url || ''),
      entry.landed_url ? `落地 ${String(entry.landed_url)}` : '',
      entry.auth_case_id ? `用例 ${String(entry.auth_case_id)}` : '',
      entry.post_login_modal ? `弹窗 ${String(entry.post_login_modal)}` : '',
    ].filter(Boolean);
    return `- [登录] ${parts.join('；') || textOrEmpty(entry.content)}`;
  }
  if (kind === 'frame_map') {
    return `- [子帧/${String(entry.route || 'app')}] ${entry.menu_path ? `${String(entry.menu_path)} -> ` : ''}${String(entry.frame_selector || entry.frame_url_pattern || entry.content || '')}`;
  }
  if (kind === 'nav_prefix') {
    const stepCount = Array.isArray(entry.prefix_actions) ? entry.prefix_actions.length : 0;
    return `- [前缀/${String(entry.route || entry.module || 'app')}] ${stepCount ? `${stepCount}步 ` : ''}${entry.frame_selector ? `子帧 ${String(entry.frame_selector)} ` : ''}${textOrEmpty(entry.content)}`;
  }
  if (kind === 'product_bug') {
    const status = entry.http_status ? `HTTP ${String(entry.http_status)} ` : '';
    const ctype = entry.content_type ? `${String(entry.content_type)} ` : '';
    return `- [缺陷/${String(entry.route || 'app')}] ${status}${ctype}${String(entry.symptom || entry.content || '')}`;
  }
  if (kind === 'requirement_deviation') {
    const reqTag = entry.req_id ? `${String(entry.req_id)} ` : '';
    const devType = entry.deviation_type ? `${String(entry.deviation_type)} ` : '';
    return `- [需求偏差/${String(entry.route || 'app')}] ${reqTag}${devType}${String(entry.observed_actual || entry.content || '')}`;
  }
  if (kind === 'business_rule') {
    return `- [业务规则/${String(entry.route || 'app')}] ${String(entry.title || entry.key)}：${textOrEmpty(entry.content)}`;
  }
  if (kind === 'selector_quirk') {
    const code = entry.error_code ? `${String(entry.error_code)} ` : '';
    const fix = entry.working_target ? `改用 ${String(entry.working_target)}` : String(entry.note || entry.content || '');
    return `- [坑点/${String(entry.route || 'app')}] ${code}${fix}`;
  }
  const routeTag = entry.route ? `/${String(entry.route)}` : '';
  return `- [${kind}${routeTag}] ${String(entry.title || entry.key)}：${textOrEmpty(entry.content)}`;
}

function clampString(text: string, maxChars: number): string {
  const limit = Math.max(40, Number(maxChars) || 300);
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

export function buildSiteKnowledgeDigest(projectId: string, { url = '', route = '', maxChars = 800 }: { url?: string; route?: string; maxChars?: number } = {}): Rec | null {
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
        const kindScore = KIND_PRIORITY[textOrEmpty(entry.kind)] ?? 30;
        return { entry, score: kindScore + rel * 12 };
      })
      .filter((item): item is { entry: KnowledgeEntry; score: number } => item !== null)
      .sort((a, b) => b.score - a.score || String(b.entry.updated_at || '').localeCompare(String(a.entry.updated_at || '')));

    if (scored.length === 0) return null;

    const lines: string[] = [];
    const hitKeys: string[] = [];
    const includedFiles = new Set<string>();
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

export function lookupRuntimeRules(projectId: string, { url = '', route = '', overlaySelector = '' }: { url?: string; route?: string; overlaySelector?: string } = {}): {
  modal_dismissals: Rec[];
  frame_maps: Rec[];
  nav_prefixes: Rec[];
} {
  const empty = { modal_dismissals: [] as Rec[], frame_maps: [] as Rec[], nav_prefixes: [] as Rec[] };
  if (!projectId) return empty;
  try {
    const targetRoute = normalizeRoute(route || url);
    const targetOrigin = extractOrigin(url);
    const allEntries = RUNTIME_RULE_FILES.flatMap((f) => readStructuredEntriesForFile(projectId, f));
    if (allEntries.length === 0) return empty;

    const modalScored: Array<{ score: number; item: Rec }> = [];
    const frameScored: Array<{ score: number; item: Rec }> = [];
    const prefixScored: Array<{ score: number; item: Rec }> = [];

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

    const byScoreDesc = (a: { score: number; item: Rec }, b: { score: number; item: Rec }) => b.score - a.score || String(b.item.updated_at).localeCompare(String(a.item.updated_at));
    return {
      modal_dismissals: modalScored.sort(byScoreDesc).map((r) => r.item),
      frame_maps: frameScored.sort(byScoreDesc).map((r) => r.item),
      nav_prefixes: prefixScored.sort(byScoreDesc).map((r) => r.item),
    };
  } catch {
    return empty;
  }
}

function tokenizeQueryText(raw: string): string[] {
  const clean = String(raw ?? '').toLowerCase();
  const tokens = clean.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g) || [];
  return [...new Set(tokens)];
}

function extractEntryKeyFromSnippet(content: unknown): string {
  if (typeof content !== 'string') return '';
  const match = /<!--\s*kb-entry:(\{.*?\})\s*-->/.exec(content);
  if (!match?.[1]) return '';
  try {
    const parsed = asRec(JSON.parse(match[1]));
    return typeof parsed?.key === 'string' ? parsed.key : '';
  } catch {
    return '';
  }
}

function scoreStructuredEntryForError(entry: KnowledgeEntry, { targetRoute, lowerCode, lowerTarget, queryTokens }: {
  targetRoute: string;
  lowerCode: string;
  lowerTarget: string;
  queryTokens: string[];
}): number {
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
      && (entry.kind === 'selector_quirk' || entry.kind === 'frame_map')) {
      score += 2.5;
    }
    else if ((lowerCode.includes('5xx') || lowerCode.includes('download') || lowerCode.includes('http'))
      && entry.kind === 'product_bug') {
      score += 3;
    }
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

type QuirkHit = { file: string; title: string; snippet: string; score: number; key: string };

export function queryErrorQuirks(projectId: string, { route = '', errorCode = '', target = '', limit = 2 }: { route?: string; errorCode?: string; target?: string; limit?: number } = {}): QuirkHit[] {
  if (!projectId) return [];
  const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 20) : 2;
  const targetRoute = normalizeRoute(route);
  const cleanCode = scrubKnowledgeText(errorCode, 60);
  const cleanTarget = scrubKnowledgeText(target, 180);
  const queryText = [targetRoute, cleanCode, cleanTarget].filter(Boolean).join(' ').trim();
  if (!queryText) return [];

  try {
    const merged = new Map<string, QuirkHit>();

    const addHit = (hit: QuirkHit): void => {
      const dedupeKey = hit.key || `${hit.file}::${hit.title}`;
      const existing = merged.get(dedupeKey);
      if (!existing || hit.score > existing.score) {
        merged.set(dedupeKey, hit);
      }
    };

    try {
      const stairRes = knowledgeMod.search(projectId, queryText.slice(0, 480), { limit: Math.max(cap * 2, 6) }) as Rec | null;
      const matches = Array.isArray(stairRes?.matches) ? stairRes.matches : [];
      for (const rawM of matches) {
        const m = asRec(rawM);
        if (!m) continue;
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
          title: String(entry.title || entry.key),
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

function formatCompactionPiece(entry: KnowledgeEntry): string {
  if (entry.kind === 'modal_dismiss') {
    const act = entry.dismiss_text ? `点「${String(entry.dismiss_text)}」` : String(entry.dismiss_selector || '关闭');
    return `[弹窗]${String(entry.route || '全局')}:${act}${entry.overlay_selector ? `(${String(entry.overlay_selector)})` : ''}`;
  }
  if (entry.kind === 'frame_map') {
    return `[子帧]${String(entry.route || 'app')}:${String(entry.frame_selector || entry.frame_url_pattern || '')}`;
  }
  if (entry.kind === 'product_bug') {
    return `[缺陷]${String(entry.route || 'app')}:${entry.http_status ? `${String(entry.http_status)} ` : ''}${String(entry.symptom || entry.content || '')}`;
  }
  if (entry.kind === 'requirement_deviation') {
    return `[需求偏差]${String(entry.req_id || entry.route || 'app')}:${String(entry.deviation_type || '')} ${String(entry.observed_actual || entry.content || '')}`.trim();
  }
  if (entry.kind === 'business_rule') {
    return `[业务规则]${String(entry.route || 'app')}:${String(entry.content || entry.title || '')}`;
  }
  if (entry.kind === 'login_flow') {
    return `[登录]${String(entry.final_login_url || entry.route || '')}${entry.post_login_modal ? `(${String(entry.post_login_modal)})` : ''}`;
  }
  if (entry.kind === 'selector_quirk') {
    return `[坑点]${String(entry.route || 'app')}:${entry.error_code ? `${String(entry.error_code)} ` : ''}${String(entry.working_target || entry.note || entry.content || '')}`;
  }
  return `[${String(entry.kind || '提示')}]${String(entry.route || '')}:${textOrEmpty(entry.content)}`;
}

export function buildCompactionSiteQuirks(projectId: string, { maxChars = 300 }: { maxChars?: number } = {}): string | null {
  if (!projectId) return null;
  try {
    const budget = Math.max(40, Number(maxChars) || 300);
    const entries = RUNTIME_RULE_FILES
      .flatMap((file) => readStructuredEntriesForFile(projectId, file))
      .filter((entry) => COMPACTION_KINDS.has(textOrEmpty(entry.kind)))
      .sort((a, b) => (
        (KIND_PRIORITY[textOrEmpty(b.kind)] ?? 0) - (KIND_PRIORITY[textOrEmpty(a.kind)] ?? 0)
        || String(b.updated_at || '').localeCompare(String(a.updated_at || ''))
      ));
    if (entries.length === 0) return null;

    const pieces: string[] = [];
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

export function syncInventoryKnowledge(projectId: string, body: Rec = {}, inventory: Rec | null = null): void {
  try {
    const invPages = Array.isArray(inventory?.pages) ? inventory.pages : [];
    const rawPages = Array.isArray(body?.pages) ? body.pages : [];
    const pages = [...invPages, ...rawPages];
    const features = Array.isArray(inventory?.features) ? (inventory.features as Rec[]) : [];
    const entries: Rec[] = [];
    for (const rawPg of pages.slice(-40)) {
      const pg = asRec(rawPg);
      if (!pg) continue;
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
        : `已盘点页面${pg.title ? `（${String(pg.title)}）` : ''}`;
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

function buildFlowEntryForCase(item: Rec, publishedId: string, route: string, setupStageIds: string[], pathInfo: Rec | null): { routeEntry: Rec | null; flowEntry: Rec | null } {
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
  const pathRoute = String(pathInfo?.route || route);
  const routeEntry = pathInfo?.case_id
    ? {
        key: `nav:${pathRoute}`,
        title: `[导航路径] ${pathRoute}`,
        kind: 'navigation_path',
        module: mod,
        route: pathRoute,
        case_ids: [pathInfo.case_id],
        setup_cases: setupStageIds,
        content: `进入 ${pathRoute}${pathInfo.frame_key ? `（子帧 ${String(pathInfo.frame_key)}）` : ''} 的已验真前置路径用例`,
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

function extractFailureDiagnosticsList({ failure, failures, diagnostics, error, verdict, items }: {
  failure: unknown;
  failures: unknown;
  diagnostics: unknown;
  error: unknown;
  verdict: unknown;
  items: Rec[];
}): Rec[] {
  const rawList: Rec[] = [];
  const fRec = asRec(failure);
  if (fRec) rawList.push(fRec);
  if (Array.isArray(failures)) rawList.push(...failures.filter((x): x is Rec => isRecord(x)));
  const dRec = asRec(diagnostics);
  if (dRec) rawList.push(dRec);
  if (Array.isArray(diagnostics)) rawList.push(...diagnostics.filter((x): x is Rec => isRecord(x)));
  const eRec = asRec(error);
  if (eRec) rawList.push(eRec);
  const vRec = asRec(verdict);
  if (vRec && (vRec.error_code || vRec.category || vRec.failure_category || vRec.reason || vRec.diagnostics)) {
    const vDiag = asRec(vRec.diagnostics);
    rawList.push(vDiag ? { ...vRec, ...vDiag } : vRec);
  }
  for (const item of items) {
    const itemFailure = asRec(item.failure);
    if (itemFailure) rawList.push(itemFailure);
    const itemDiag = asRec(item.diagnostics);
    if (itemDiag) rawList.push(itemDiag);
  }
  return rawList;
}

function distillCaseFailures(projectId: string, route: string, diagList: Rec[]): void {
  for (const diag of diagList.slice(0, 8)) {
    const rawCode = String(
      diag.errorCode || diag.error_code || diag.category || diag.failure_category || diag.code || '',
    ).trim();
    const reason = String(diag.note || diag.reason || diag.message || diag.actual || '').trim();
    if (TRANSIENT_SCRIPT_ERROR_RE.test(reason)) continue;
    const inferredCode = rawCode || (
      /target_occluded|遮挡|shade|layer/i.test(reason)
        ? 'target_occluded'
        : /locator_not_found|找不到元素|not_found/i.test(reason)
          ? 'locator_not_found'
          : /iframe|frame_mismatch|子帧/i.test(reason)
            ? 'iframe_mismatch'
            : ''
    );
    const mask = asRec(diag.mask);
    const layer = asRec(diag.layer);
    const overlaySelector = String(
      diag.overlaySelector || diag.overlay_selector || mask?.selector || layer?.selector || '',
    ).trim();
    const maskButtons = Array.isArray(mask?.buttons) ? mask.buttons : [];
    const dismissText = String(
      diag.dismissText
      || diag.dismiss_text
      || maskButtons[0]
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

export async function syncCaseKnowledge(projectId: string, {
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
}: {
  submitted?: unknown[];
  publishedIds?: string[];
  landedUrl?: string;
  pathInfo?: Rec | null;
  declaredBug?: string;
  stagedId?: string;
  failure?: unknown;
  failures?: unknown[];
  diagnostics?: unknown;
  error?: unknown;
  verdict?: unknown;
} = {}): Promise<void> {
  if (!projectId) return;
  try {
    const items = Array.isArray(submitted) ? submitted.filter((x): x is Rec => isRecord(x)) : [];
    const primary: Rec = items[0] ?? {};
    const primaryAuto = asRec(primary.automation);
    const startUrl = String(primary.start_url || primaryAuto?.start_url || '').trim();
    const effUrl = landedUrl || startUrl;
    const route = effUrl ? observedTestIds.routeKey(effUrl) : '';
    const setupStages = Array.isArray(primaryAuto?.setup_cases) ? primaryAuto.setup_cases : [];
    const setupIds = setupStages.map((s) => String(asRec(s)?.case_id || '').trim()).filter(Boolean);

    if (declaredBug) {
      const cid = stagedId || String(primary.case_id || '').trim() || 'pending';
      upsertKnowledgeEntries(projectId, 'quirks.md', [{
        key: `bug:${route || String(primary.module || 'app')}:${String(primary.title || cid).slice(0, 48)}`,
        title: `[已知缺陷] ${String(primary.title || cid)}`,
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
    const routeEntries: Rec[] = [];
    const flowEntries: Rec[] = [];
    for (let idx = 0; idx < publishedIds.length; idx += 1) {
      const pubId = String(publishedIds[idx] ?? '');
      const item = items[idx] ?? primary;
      const itemAuto = asRec(item.automation);
      const { routeEntry, flowEntry } = buildFlowEntryForCase(item, pubId, route, setupIds, pathInfo);
      if (routeEntry) routeEntries.push(routeEntry);
      if (flowEntry) flowEntries.push(flowEntry);
      if (item.as_login || item.kind === 'login') {
        distillLoginFlow(projectId, {
          entryUrl: String(item.entry_url || item.start_url || itemAuto?.start_url || startUrl).trim(),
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
        key: `${String(item.module || '默认模块')}:${route || pubId}`,
        feature: String(item.feature_id || item.title || pubId),
        module: String(item.module || '默认模块'),
        route,
        case_ids: [pubId],
        replay_mode: setupIds.length > 0 ? 'chained_replay' : 'direct_replay',
        status: 'verified',
        summary: scrubKnowledgeText(item.title || pubId, 160),
      } as Parameters<typeof knowledgeMod.recordRegressionHint>[1]).catch(() => null);
    }
    if (routeEntries.length > 0) upsertKnowledgeEntries(projectId, 'routes.md', routeEntries);
    if (flowEntries.length > 0) upsertKnowledgeEntries(projectId, 'flows.md', flowEntries);
  } catch {
    // Passive knowledge distillation must never break case.submit.
  }
}

export function syncOutOfScopeKnowledge(projectId: string, outOfScopeList: unknown[] = []): void {
  if (!projectId || !Array.isArray(outOfScopeList) || outOfScopeList.length === 0) return;
  try {
    const entries: Rec[] = [];
    for (const rawItem of outOfScopeList.slice(0, 30)) {
      const item = asRec(rawItem);
      if (!item) continue;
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

export function syncBlockerKnowledge(projectId: string, blocker: unknown): void {
  const rec = asRec(blocker);
  if (!projectId || !rec) return;
  try {
    const cat = String(rec.category || 'env_blocker').trim();
    const reason = String(rec.reason || '').trim();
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

export function syncReportDeviationsKnowledge(
  projectId: string,
  snapshot: unknown,
  options: { root?: string } = {},
): { deviations: number; bugs: number } {
  const snap = asRec(snapshot);
  if (!projectId || !snap) return { deviations: 0, bugs: 0 };
  const targetRoot = options.root ?? workspace();
  try {
    const rawCases = Array.isArray(snap.cases) ? snap.cases : [];
    const deviationEntries: Rec[] = [];
    const bugEntries: Rec[] = [];
    for (const rawItem of rawCases) {
      const item = asRec(rawItem);
      if (!item) continue;
      const def = asRec(item.definition);
      const ext = asRec(def?.extensions);
      const caseId = String(def?.id || item.case_id || '').trim();
      const moduleName = String(item.resolved_module || def?.module || '').trim();
      const auto = asRec(ext?.automation);
      const route = auto?.start_url ? normalizeRoute(auto.start_url) : '';
      const dev = asRec(ext?.requirement_deviation) ?? asRec(item.requirement_deviation);
      if (dev && dev.flagged === true) {
        const reqId = textOrEmpty(dev.req_id).trim() || caseId || 'unknown';
        const devType = String(dev.type ?? 'requirement_mismatch').trim();
        const reqExpected = textOrEmpty(dev.requirement_expected).trim();
        const observedActual = textOrEmpty(dev.observed_actual).trim();
        const evidenceRef = textOrEmpty(dev.evidence_ref ?? item.run_id).trim();
        const source = dev.source === 'source_reconcile' ? 'source_reconcile' : 'runtime_observation';
        deviationEntries.push({
          key: `deviation:${reqId}:${caseId || 'case'}`,
          title: `[需求偏差] ${reqId} ${String(def?.title || caseId || devType)}`,
          kind: 'requirement_deviation',
          module: moduleName,
          route,
          case_ids: caseId ? [caseId] : [],
          req_id: reqId,
          deviation_type: devType,
          requirement_expected: reqExpected,
          observed_actual: observedActual,
          evidence_ref: evidenceRef,
          source,
          ...(dev.recorded_at ? { recorded_at: String(dev.recorded_at) } : {}),
          content: `预期：${reqExpected || '未提供'}；实际：${observedActual || '未提供'}`,
        });
        continue;
      }
      const recording = asRec(item.recording_result) ?? asRec(ext?.recording_result);
      const recordingReason = textOrEmpty(recording?.reason).trim();
      const recordingCat = textOrEmpty(recording?.category).trim();
      const res = asRec(item.result);
      const detail = asRec(res?.detail);
      const resCat = textOrEmpty(res?.category).trim();
      const resReason = textOrEmpty(res?.reason ?? detail?.business_reason).trim();
      const isNonProductFailure = (cat: string, text: string): boolean => (
        SCRIPT_LOCATOR_CATEGORIES.has(cat)
        || EXECUTION_CATEGORIES.has(cat)
        || SCRIPT_LOCATOR_REASON_RE.test(text)
      );
      if (recording?.status === 'Fail' && recordingReason && !isNonProductFailure(recordingCat, recordingReason)) {
        bugEntries.push({
          key: `bug:${route || moduleName || 'app'}:${String(def?.title || caseId || recordingReason).slice(0, 48)}`,
          title: `[已知缺陷] ${String(def?.title || caseId || 'product_bug')}`,
          kind: 'product_bug',
          module: moduleName,
          route,
          case_ids: caseId ? [caseId] : [],
          symptom: recordingReason,
          content: recordingReason,
        });
      } else if (
        (res?.status === 'Fail' || detail?.business_status === 'Fail')
        && resReason
        && !isNonProductFailure(resCat, resReason)
      ) {
        bugEntries.push({
          key: `bug:${route || moduleName || 'app'}:${String(def?.title || caseId || resReason).slice(0, 48)}`,
          title: `[已知缺陷] ${String(def?.title || caseId || 'product_bug')}`,
          kind: 'product_bug',
          module: moduleName,
          route,
          case_ids: caseId ? [caseId] : [],
          symptom: resReason,
          content: resReason,
        });
      }
    }
    const sources = asRec(snap.sources);
    const reconcile = asRec(sources?.reconcile) ?? asRec(snap.reconcile);
    const conflicts = Array.isArray(reconcile?.conflicts) ? reconcile.conflicts : [];
    for (const rawConflict of conflicts.slice(0, 50)) {
      const c = asRec(rawConflict);
      if (!c) continue;
      const fieldId = textOrEmpty(c.field ?? c.id).trim();
      const property = textOrEmpty(c.property).trim();
      const valuesRec = asRec(c.values);
      const reqValue = valuesRec && valuesRec.requirement !== undefined && valuesRec.requirement !== null
        ? String(valuesRec.requirement)
        : '';
      const observedParts = valuesRec
        ? Object.entries(valuesRec)
          .filter(([src, val]) => src !== 'requirement' && val !== undefined && val !== null)
          .map(([src, val]) => `${src}=${String(val)}`)
        : [];
      const sourcesList = Array.isArray(c.sources)
        ? c.sources.map((s) => String(s ?? '').trim()).filter(Boolean)
        : [];
      const message = textOrEmpty(c.message).trim();
      const reqExpected = reqValue
        ? `${property ? `${property}: ` : ''}${reqValue}`
        : message;
      const observedActual = observedParts.length > 0
        ? observedParts.join('; ')
        : message;
      const summary = [
        message,
        observedParts.length > 0 ? observedParts.join('; ') : '',
        sourcesList.length > 0 ? `来源: ${sourcesList.join(', ')}` : '',
      ].filter(Boolean).join('；').slice(0, 400);
      if (!fieldId && !summary) continue;
      deviationEntries.push({
        key: `deviation:reconcile:${String(c.id ?? fieldId) || summary.slice(0, 40)}`,
        title: `[来源冲突] ${fieldId || '约束冲突'}${property ? ` (${property})` : ''}`,
        kind: 'requirement_deviation',
        deviation_type: 'constraint_conflict',
        req_id: fieldId,
        requirement_expected: reqExpected,
        observed_actual: observedActual,
        evidence_ref: textOrEmpty(c.id).trim(),
        source: 'source_reconcile',
        content: summary,
      });
    }
    const gaps = asRec(reconcile?.gaps);
    const unimplemented = Array.isArray(gaps?.unimplemented_requirements) ? gaps.unimplemented_requirements : [];
    for (const rawUnimpl of unimplemented.slice(0, 50)) {
      const u = asRec(rawUnimpl);
      if (!u) continue;
      const reqId = textOrEmpty(u.id ?? u.req_id).trim();
      const title = textOrEmpty(u.title).trim();
      const reason = String(u.reason ?? '未在 DOM 或运行证据中观察到对应实现').trim();
      if (!reqId && !title) continue;
      deviationEntries.push({
        key: `deviation:unimpl:${reqId || title.slice(0, 40)}`,
        title: `[未实现需求] ${reqId || title}`,
        kind: 'requirement_deviation',
        deviation_type: 'unimplemented_requirement',
        req_id: reqId,
        requirement_expected: title || reqId,
        observed_actual: reason,
        source: 'source_reconcile',
        content: reason,
      });
    }
    if (deviationEntries.length > 0) {
      upsertKnowledgeEntries(projectId, 'business-rules.md', deviationEntries, { root: targetRoot });
    }
    if (bugEntries.length > 0) {
      upsertKnowledgeEntries(projectId, 'quirks.md', bugEntries, { root: targetRoot });
    }
    return { deviations: deviationEntries.length, bugs: bugEntries.length };
  } catch {
    return { deviations: 0, bugs: 0 };
  }
}

function isStarterStub(name: string, rawText: string): boolean {
  const normalized = rawText.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  if (!normalized) return true;
  if (normalized.includes('待补充；未提供不代表不存在') && normalized.length < 120) return true;
  const starter = (knowledgeMod.STARTER_FILES as Readonly<Record<string, string>>)[name];
  if (starter !== undefined && normalized === starter.trim()) return true;
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length === 1 && Boolean(lines[0]?.startsWith('#'));
}

export function summarizeProjectKnowledge(projectId: string): Rec | null {
  if (!projectId) return null;
  try {
    const files: Rec[] = [];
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
