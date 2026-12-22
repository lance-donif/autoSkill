// Format-native hierarchical ToC leaf parsers for STAIR (Markdown, PlainText, YAML, JSON, CSV, HTML, XML).
import { textOrEmpty } from './core/text.mts';
import { stripBom } from './files.mts';
import {
  cleanHeading,
  makeSectionId,
  MAX_FOLDED_RECORD_CHARS,
  MAX_JSON_LEAF_CHARS,
  MAX_PARSE_DEPTH,
  PRIMARY_RECORD_KEYS,
} from './knowledge-stair-tokenize.mts';

export interface DocumentLeaf {
  section_id: string;
  leaf_title: string;
  section_title: string;
  toc_path: string;
  ancestors: string;
  level: number;
  offset: number;
  length: number;
  content: string;
  is_leaf: boolean;
  is_schema_leaf?: boolean;
  is_folded_json?: boolean;
  primary_text?: string;
}

interface MarkdownNode {
  level: number;
  title: string;
  lineIndex: number;
  offset: number;
}

interface PlainHeader {
  title: string;
  lineIndex: number;
  offset: number;
}

interface YamlStackItem {
  indent: number;
  key: string;
  offset: number;
  lineIndex: number;
}

interface YamlBlock {
  indent: number;
  key: string;
  ancestors: string[];
  offset: number;
  lineIndex: number;
}

interface HtmlHeading {
  level: number;
  title: string;
  index: number;
  endIndex: number;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function parseMarkdownLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/);
  const nodes: MarkdownNode[] = [];
  let inFence = false;
  let fenceChar = '';
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineLen = line.length + 1;
    const trimmed = line.trim();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0] ?? '';
      } else if (trimmed[0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      charPos += lineLen;
      continue;
    }

    if (!inFence) {
      const atx = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (atx) {
        nodes.push({
          level: (atx[1] ?? '').length,
          title: cleanHeading(atx[2]),
          lineIndex: i,
          offset: charPos,
        });
      } else {
        const bracket = /^【([^】]{1,80})】\s*$/.exec(trimmed);
        if (bracket) {
          nodes.push({
            level: 2,
            title: cleanHeading(bracket[1]),
            lineIndex: i,
            offset: charPos,
          });
        }
      }
    }
    charPos += lineLen;
  }

  if (!nodes.length) {
    return parsePlainTextLeaves(relPath, text);
  }

  const stack: MarkdownNode[] = [];
  const enriched = nodes.map((node, idx) => {
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (!top || top.level < node.level) break;
      stack.pop();
    }
    const ancestors = stack.map((s) => s.title);
    const nextNode = idx + 1 < nodes.length ? nodes[idx + 1] : undefined;
    const nextOffset = nextNode ? nextNode.offset : text.length;
    const nextLine = nextNode ? nextNode.lineIndex : lines.length;
    const bodyLines = lines.slice(node.lineIndex + 1, nextLine);
    const bodyText = bodyLines.join('\n').trim();
    const hasChild = nextNode !== undefined && nextNode.level > node.level;
    stack.push(node);
    return {
      ...node,
      ancestors,
      nextOffset,
      bodyText,
      hasChild,
    };
  });

  const leaves: DocumentLeaf[] = [];
  for (const item of enriched) {
    if (item.hasChild && item.bodyText.length < 40) continue;
    const tocPath = [...item.ancestors, item.title].join(' > ');
    const fullSection = text.slice(item.offset, item.nextOffset).trim();
    if (!fullSection) continue;
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: item.title,
      section_title: item.title,
      toc_path: tocPath,
      ancestors: item.ancestors.join(' > '),
      level: item.level,
      offset: item.offset,
      length: item.nextOffset - item.offset,
      content: fullSection,
      is_leaf: true,
    });
  }

  if (!leaves.length) {
    return parsePlainTextLeaves(relPath, text);
  }
  return leaves;
}

function parsePlainTextLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/);
  const headers: PlainHeader[] = [];
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();
    const mBracket = /^【([^】]{1,80})】/.exec(trimmed);
    const mBanner = /^={2,}\s*([^=]{2,80}?)\s*={2,}$/.exec(trimmed);
    const mDash = /^-{3,}\s*([^-]{2,80}?)\s*-{3,}$/.exec(trimmed);
    const mSection = /^(?:Section|SECTION|Part|PART|Chapter)\s+[0-9A-Za-z.]+[:\s-]+(.+)$/.exec(trimmed);
    const mNum = /^(\d+(?:\.\d+){1,3})\s+([^\s].{1,70})$/.exec(trimmed);
    const hit = mBracket?.[1] || mBanner?.[1] || mDash?.[1] || (mSection ? trimmed : null) || (mNum ? trimmed : null);
    if (hit) {
      headers.push({ title: cleanHeading(hit), lineIndex: i, offset: charPos });
    }
    charPos += line.length + 1;
  }

  if (headers.length >= 2) {
    const leaves: DocumentLeaf[] = [];
    for (let i = 0; i < headers.length; i += 1) {
      const cur = headers[i];
      if (!cur) continue;
      const next = i + 1 < headers.length ? headers[i + 1] : undefined;
      const end = next ? next.offset : text.length;
      const content = text.slice(cur.offset, end).trim();
      if (!content) continue;
      leaves.push({
        section_id: makeSectionId(relPath, leaves.length + 1, cur.title),
        leaf_title: cur.title,
        section_title: cur.title,
        toc_path: `${relPath} > ${cur.title}`,
        ancestors: relPath,
        level: 2,
        offset: cur.offset,
        length: end - cur.offset,
        content,
        is_leaf: true,
      });
    }
    if (leaves.length) return leaves;
  }

  const leaves: DocumentLeaf[] = [];
  const paraRe = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  for (const m of text.matchAll(paraRe)) {
    const content = m[0].trim();
    if (!content) continue;
    const firstLine = (content.split(/\r?\n/, 1)[0] ?? '').trim();
    const title = cleanHeading(firstLine.slice(0, 64));
    const offset = m.index ?? 0;
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, `${title}_${offset}`),
      leaf_title: title,
      section_title: title,
      toc_path: `${relPath} > ${title}`,
      ancestors: relPath,
      level: 2,
      offset,
      length: m[0].length,
      content,
      is_leaf: true,
    });
  }
  return leaves;
}

function parseYamlLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/);
  const stack: YamlStackItem[] = [];
  const blocks: YamlBlock[] = [];
  let charPos = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineLen = line.length + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      charPos += lineLen;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const keyMatch = /^(?:-\s+)?(["']?[^:#\n]+?["']?)\s*:(?:\s+(.*))?$/.exec(trimmed);
    if (keyMatch) {
      const key = cleanHeading((keyMatch[1] ?? '').replace(/^["']|["']$/g, ''));
      const val = (keyMatch[2] ?? '').trim();
      while (stack.length) {
        const top = stack[stack.length - 1];
        if (!top || top.indent < indent) break;
        stack.pop();
      }
      const ancestors = stack.map((s) => s.key);
      stack.push({ indent, key, offset: charPos, lineIndex: i });
      if (indent <= 6 && (!val || val.startsWith('|') || val.startsWith('>'))) {
        blocks.push({ indent, key, ancestors, offset: charPos, lineIndex: i });
      }
    }
    charPos += lineLen;
  }

  if (!blocks.length) {
    return parsePlainTextLeaves(relPath, text);
  }

  const leaves: DocumentLeaf[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const cur = blocks[i];
    if (!cur) continue;
    let endOffset = text.length;
    let hasChild = false;
    for (let j = i + 1; j < blocks.length; j += 1) {
      const nxt = blocks[j];
      if (!nxt) continue;
      if (nxt.indent > cur.indent) {
        hasChild = true;
      } else {
        endOffset = nxt.offset;
        break;
      }
    }
    const snippet = text.slice(cur.offset, endOffset).trim();
    if (!snippet) continue;
    if (hasChild && snippet.length > 900) continue;
    const tocPath = [...cur.ancestors, cur.key].join(' > ');
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: cur.key,
      section_title: cur.key,
      toc_path: tocPath,
      ancestors: cur.ancestors.join(' > '),
      level: cur.ancestors.length + 1,
      offset: cur.offset,
      length: endOffset - cur.offset,
      content: snippet,
      is_leaf: true,
    });
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

// Fast bounded JSON size estimator to avoid full JSON.stringify() on huge nested payloads.
function estimateJsonSize(val: unknown, limit: number, acc = 0, depth = 0): number {
  if (acc > limit) return acc;
  if (depth > MAX_PARSE_DEPTH) return limit + 1;
  if (val === null || val === undefined) return acc + 4;
  if (typeof val === 'string') return acc + val.length + 2;
  if (typeof val !== 'object') return acc + 8;
  let total = acc + 2;
  if (Array.isArray(val)) {
    if (val.length > 32) return limit + 1;
    for (let i = 0; i < val.length; i += 1) {
      total = estimateJsonSize(val[i], limit, total + 2, depth + 1);
      if (total > limit) return total;
    }
    return total;
  }
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length > 48) return limit + 1;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k === undefined) continue;
    total = estimateJsonSize(rec[k], limit, total + k.length + 4, depth + 1);
    if (total > limit) return total;
  }
  return total;
}

// Detect whether a JSON object is a structural container holding a child array of identifiable record objects.
function isRecordContainerObject(obj: unknown, depth: number): boolean {
  if (depth > 2 || !isPlainObject(obj)) return false;
  for (const val of Object.values(obj)) {
    if (!Array.isArray(val) || val.length < 3) continue;
    const sample = Math.min(val.length, 5);
    let identifiable = 0;
    for (let i = 0; i < sample; i += 1) {
      const el: unknown = val[i];
      if (isPlainObject(el)) {
        const hasId = Boolean(el.id || el.code || el.name || el.title || el.key || el.role || el.path || el.file);
        if (hasId && Object.keys(el).length >= 2) identifiable += 1;
      }
    }
    if (identifiable >= Math.ceil(sample * 0.6)) return true;
  }
  return false;
}

// Fold oversized nested JSON payloads inside a single record into a compact, bounded representation.
function foldJsonValue(val: unknown, depth: number): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return val.length > 800 ? `${val.slice(0, 800)}…` : val;
  }
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    if (depth >= 2 && val.length > 4) return `[Array(${val.length})]`;
    if (val.length <= 6 && estimateJsonSize(val, 280) <= 280) return val;
    if (depth >= 2) return `[Array(${val.length})]`;
    const preview: unknown[] = val.slice(0, 2).map((el) => foldJsonValue(el, depth + 1));
    if (val.length > 2) preview.push(`... (${val.length} items)`);
    return preview;
  }
  if (estimateJsonSize(val, 320) <= 320) return val;
  const rec = val as Record<string, unknown>;
  if (depth >= 2) {
    const keys = Object.keys(rec);
    return `{Object(${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ', ...' : ''})}`;
  }
  const folded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    folded[k] = foldJsonValue(v, depth + 1);
  }
  return folded;
}

function foldJsonRecord(record: Record<string, unknown>, maxChars = MAX_FOLDED_RECORD_CHARS): string {
  const folded: Record<string, unknown> = {};
  // Keep scalar fields first so primary identifiers, questions, titles, and queries are never truncated.
  for (const [k, v] of Object.entries(record)) {
    if (v === null || typeof v !== 'object') {
      folded[k] = typeof v === 'string' && v.length > 900 ? `${v.slice(0, 900)}…` : v;
    }
  }
  for (const [k, v] of Object.entries(record)) {
    if (v !== null && typeof v === 'object') {
      folded[k] = foldJsonValue(v, 1);
    }
  }
  const out = JSON.stringify(folded, null, 2);
  return out.length <= maxChars ? out : `${out.slice(0, maxChars)}…`;
}

function parseJsonLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const text = stripBom(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return parsePlainTextLeaves(relPath, text);
  }

  const isSchemaDoc = isPlainObject(parsed) && Boolean(
    Array.isArray(parsed.tables)
    || parsed.properties
    || parsed.definitions
    || parsed.$defs
    || parsed.ddl
    || parsed.nullSemantics !== undefined,
  );

  const compactSchemaEntity = (obj: Record<string, unknown>): string => {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      clean[k] = v;
    }
    if (estimateJsonSize(clean, MAX_JSON_LEAF_CHARS) <= MAX_JSON_LEAF_CHARS) {
      return JSON.stringify(clean, null, 2);
    }
    return foldJsonRecord(clean, MAX_FOLDED_RECORD_CHARS);
  };

  const extractPrimaryRecordText = (obj: Record<string, unknown>): string => {
    const parts: string[] = [];
    for (let i = 0; i < PRIMARY_RECORD_KEYS.length; i += 1) {
      const key = PRIMARY_RECORD_KEYS[i];
      if (key === undefined) continue;
      const val = obj[key];
      if (typeof val === 'string' && val.trim()) {
        parts.push(val.trim().slice(0, 320));
      }
    }
    return parts.length ? parts.join(' ') : '';
  };

  const leaves: DocumentLeaf[] = [];
  const pushLeaf = (
    title: string,
    pathParts: readonly string[],
    content: string,
    meta: Partial<Pick<DocumentLeaf, 'is_schema_leaf' | 'is_folded_json' | 'primary_text'>> = {},
  ): void => {
    const tocPath = pathParts.join(' > ') || relPath;
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: title,
      section_title: title,
      toc_path: tocPath,
      ancestors: pathParts.slice(0, -1).join(' > '),
      level: Math.max(1, pathParts.length),
      offset: 0,
      length: content.length,
      content,
      is_leaf: true,
      ...meta,
    });
  };

  const visit = (val: unknown, pathParts: string[], depth = 0): void => {
    if (val === null || val === undefined) return;
    if (depth >= MAX_PARSE_DEPTH) {
      const title = pathParts[pathParts.length - 1] ?? relPath;
      const tocPath = pathParts.join(' > ') || relPath;
      pushLeaf(title, pathParts, `${tocPath}: [Nested JSON depth>${MAX_PARSE_DEPTH}]`);
      return;
    }
    if (Array.isArray(val)) {
      const allSimpleOrMatrix = val.every((x) => x === null || typeof x !== 'object' || Array.isArray(x));
      if (val.length === 0 || allSimpleOrMatrix) {
        const bounded = estimateJsonSize(val, 1200) <= 1200
          ? JSON.stringify(val)
          : `${JSON.stringify(val.slice(0, 5))} ... (${val.length} items)`;
        const title = pathParts[pathParts.length - 1] ?? relPath;
        const tocPath = pathParts.join(' > ') || relPath;
        pushLeaf(title, pathParts, `${tocPath}: ${bounded}`);
        return;
      }

      for (let i = 0; i < val.length; i += 1) {
        const item: unknown = val[i];
        if (isPlainObject(item)) {
          const itemLabel = cleanHeading(
            item.id || item.code || item.name || item.title || item.key || item.role || item.path || item.file || `[${i}]`,
          );
          const fullPath = [...pathParts, itemLabel];
          if (isRecordContainerObject(item, pathParts.length)) {
            visit(item, fullPath, depth + 1);
          } else if (isSchemaDoc) {
            const isFolded = estimateJsonSize(item, MAX_JSON_LEAF_CHARS) > MAX_JSON_LEAF_CHARS;
            pushLeaf(
              itemLabel,
              fullPath,
              compactSchemaEntity(item),
              isFolded ? { is_schema_leaf: true, is_folded_json: true } : { is_schema_leaf: true },
            );
          } else {
            const primaryText = extractPrimaryRecordText(item);
            const meta = primaryText ? { primary_text: primaryText } : {};
            if (estimateJsonSize(item, MAX_JSON_LEAF_CHARS) <= MAX_JSON_LEAF_CHARS) {
              pushLeaf(itemLabel, fullPath, JSON.stringify(item, null, 2), meta);
            } else {
              pushLeaf(itemLabel, fullPath, foldJsonRecord(item, MAX_FOLDED_RECORD_CHARS), { ...meta, is_folded_json: true });
            }
          }
        } else {
          visit(item, [...pathParts, `[${i}]`], depth + 1);
        }
      }
      return;
    }

    if (isPlainObject(val)) {
      const entries = Object.entries(val);
      if (pathParts.length >= 1 && estimateJsonSize(val, 1600) <= 1600) {
        const serialized = isSchemaDoc ? compactSchemaEntity(val) : JSON.stringify(val, null, 2);
        if (serialized.length <= 1600) {
          pushLeaf(pathParts[pathParts.length - 1] ?? relPath, pathParts, serialized, isSchemaDoc ? { is_schema_leaf: true } : {});
          return;
        }
      }
      const scalars: Record<string, unknown> = {};
      const children: Array<[string, unknown]> = [];
      for (const [k, v] of entries) {
        if (v !== null && typeof v === 'object') children.push([k, v]);
        else {
          scalars[k] = v;
        }
      }
      if (Object.keys(scalars).length > 0 && children.length > 0) {
        const scalarStr = isSchemaDoc ? compactSchemaEntity(scalars) : JSON.stringify(scalars, null, 2);
        const title = pathParts[pathParts.length - 1] ?? 'metadata';
        pushLeaf(title, [...pathParts, 'summary'], scalarStr, isSchemaDoc ? { is_schema_leaf: true } : {});
      }
      for (const [k, v] of children) {
        visit(v, [...pathParts, k], depth + 1);
      }
      return;
    }

    const title = pathParts[pathParts.length - 1] ?? relPath;
    const tocPath = pathParts.join(' > ') || relPath;
    pushLeaf(title, pathParts, `${tocPath}: ${String(val)}`);
  };

  visit(parsed, [], 0);
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

function splitCsvRow(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else if (ch !== undefined) {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseCsvLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const text = stripBom(rawText);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return parsePlainTextLeaves(relPath, text);

  const firstLine = lines[0] ?? '';
  const headers = splitCsvRow(firstLine);
  const leaves: DocumentLeaf[] = [];
  let charOffset = firstLine.length + 1;

  for (let i = 1; i < lines.length; i += 1) {
    const rowLine = lines[i] ?? '';
    const cells = splitCsvRow(rowLine);
    if (!cells.some(Boolean)) continue;
    const pairs = headers.map((h, idx) => `${h || `col${idx}`}: ${cells[idx] ?? ''}`);
    const primary = cleanHeading(cells[0] || `row_${i}`);
    const secondaryVal = cells[2] || cells[1];
    const secondary = secondaryVal ? ` (${cleanHeading(secondaryVal)})` : '';
    const title = `${primary}${secondary}`.slice(0, 80);
    const content = pairs.join(' | ');
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, `${primary}_${i}`),
      leaf_title: title,
      section_title: title,
      toc_path: `${relPath} > ${title}`,
      ancestors: relPath,
      level: 2,
      offset: charOffset,
      length: rowLine.length,
      content,
      is_leaf: true,
    });
    charOffset += rowLine.length + 1;
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, text);
}

function decodeHtmlEntities(s: unknown): string {
  return textOrEmpty(s)
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

function stripTags(html: unknown): string {
  return decodeHtmlEntities(
    textOrEmpty(html)
      .replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
  );
}

function parseHtmlLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const cleaned = stripBom(rawText)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ');

  const headingRe = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const headings: HtmlHeading[] = [];
  for (const m of cleaned.matchAll(headingRe)) {
    const title = cleanHeading(stripTags(m[2]));
    const index = m.index ?? 0;
    if (title) {
      headings.push({ level: Number(m[1]), title, index, endIndex: index + m[0].length });
    }
  }

  if (!headings.length) {
    return parsePlainTextLeaves(relPath, stripTags(cleaned));
  }

  const stack: HtmlHeading[] = [];
  const leaves: DocumentLeaf[] = [];
  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i];
    if (!cur) continue;
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (!top || top.level < cur.level) break;
      stack.pop();
    }
    const ancestors = stack.map((s) => s.title);
    const next = i + 1 < headings.length ? headings[i + 1] : undefined;
    const nextStart = next ? next.index : cleaned.length;
    const hasChild = next !== undefined && next.level > cur.level;
    const bodyText = stripTags(cleaned.slice(cur.endIndex, nextStart));
    stack.push(cur);
    if (hasChild && bodyText.length < 40) continue;
    const tocPath = [...ancestors, cur.title].join(' > ');
    const content = `${cur.title}\n${bodyText}`.trim();
    leaves.push({
      section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
      leaf_title: cur.title,
      section_title: cur.title,
      toc_path: tocPath,
      ancestors: ancestors.join(' > '),
      level: cur.level,
      offset: cur.index,
      length: nextStart - cur.index,
      content,
      is_leaf: true,
    });
  }
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, stripTags(cleaned));
}

function parseXmlLeaves(relPath: string, rawText: string): DocumentLeaf[] {
  const cleaned = stripBom(rawText)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\?xml[\s\S]*?\?>/gi, ' ');

  const leaves: DocumentLeaf[] = [];
  const tagRe = /<([A-Za-z_][\w:.-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const visitXml = (xml: string, ancestors: readonly string[], depth = 0): boolean => {
    if (depth >= MAX_PARSE_DEPTH) return false;
    let found = false;
    for (const m of xml.matchAll(tagRe)) {
      found = true;
      const tag = m[1] ?? '';
      const attrs = (m[2] ?? '').trim();
      const inner = m[3] ?? '';
      const idAttr = /(?:id|name|code|key|type)=["']([^"']+)["']/i.exec(attrs);
      const label = idAttr ? `${tag}:${idAttr[1]}` : tag;
      const plain = stripTags(inner);
      const fullPath = [...ancestors, label];
      const hasChildTag = /<[A-Za-z_][\w:.-]*[\s>]/.test(inner);
      if (hasChildTag && depth + 1 < MAX_PARSE_DEPTH && (ancestors.length === 0 || plain.length > 700)) {
        visitXml(inner, fullPath, depth + 1);
      } else if (plain || attrs) {
        const tocPath = fullPath.join(' > ');
        const content = `${label}${attrs ? ` (${attrs})` : ''}: ${plain}`.trim();
        leaves.push({
          section_id: makeSectionId(relPath, leaves.length + 1, tocPath),
          leaf_title: label,
          section_title: label,
          toc_path: tocPath,
          ancestors: ancestors.join(' > '),
          level: fullPath.length,
          offset: m.index ?? 0,
          length: m[0].length,
          content,
          is_leaf: true,
        });
      }
    }
    return found;
  };

  visitXml(cleaned, [], 0);
  return leaves.length ? leaves : parsePlainTextLeaves(relPath, stripTags(cleaned));
}

export function extractDocumentLeaves(relPath: string, rawText: string, ext: string): DocumentLeaf[] {
  const lowerExt = String(ext || '').toLowerCase();
  if (lowerExt === '.md') return parseMarkdownLeaves(relPath, rawText);
  if (lowerExt === '.yaml' || lowerExt === '.yml') return parseYamlLeaves(relPath, rawText);
  if (lowerExt === '.json') return parseJsonLeaves(relPath, rawText);
  if (lowerExt === '.csv') return parseCsvLeaves(relPath, rawText);
  if (lowerExt === '.html') return parseHtmlLeaves(relPath, rawText);
  if (lowerExt === '.xml') return parseXmlLeaves(relPath, rawText);
  return parsePlainTextLeaves(relPath, rawText);
}
