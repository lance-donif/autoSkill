import { textOrEmpty } from '../core/text.mts';
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';

type UnknownRecord = Record<string, unknown>;

export interface RequirementConstraint {
  field: string;
  source: 'requirement';
  type?: string;
  required?: boolean;
  min?: number;
  max?: number;
  minlength?: number;
  maxlength?: number;
  pattern?: string;
  enum?: unknown[];
}

export interface RequirementRecord {
  id: string;
  title: string;
  module: string;
  description: string;
  routes: string[];
  endpoints: string[];
  acceptance_criteria: string[];
  constraints: RequirementConstraint[];
  source: 'requirement';
}

export interface RequirementsParseOptions {
  module?: string;
  format?: string;
  raw?: boolean;
}

export interface ParsedRequirementsResult {
  source: 'requirement';
  requirements: RequirementRecord[];
  count: number;
}

interface MarkdownState {
  module: string;
  current: RequirementRecord | null;
  items: RequirementRecord[];
  seq: number;
  inAc: boolean;
}

const REQ_ID_RE = /\b((?:REQ|FR|NFR|US|SR|AC|R)[-_]?\d+(?:\.\d+)?)\b/i;
const ENDPOINT_RE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_/:{}-]+)/g;
const ROUTE_RE = /(?:^|[\s(`'"：:])(\/[a-zA-Z][a-zA-Z0-9_/:{}-]*)/g;

function isRecord(value: unknown): value is UnknownRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value);
}

function toFiniteNum(value: unknown): number | undefined {
  if (
    value === undefined
    || value === null
    || typeof value === 'boolean'
    || (typeof value === 'string' && value.trim() === '')
  ) {
    return undefined;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeConstraint(raw: unknown): RequirementConstraint | null {
  if (!isRecord(raw) || !raw.field) return null;
  const item: RequirementConstraint = { field: String(raw.field).trim(), source: 'requirement' };
  if (raw.type) item.type = String(raw.type);
  if (raw.required !== undefined) item.required = Boolean(raw.required);
  const min = toFiniteNum(raw.min);
  const max = toFiniteNum(raw.max);
  const minLen = toFiniteNum(raw.minlength);
  const maxLen = toFiniteNum(raw.maxlength);
  if (min !== undefined) item.min = min;
  if (max !== undefined) item.max = max;
  if (minLen !== undefined) item.minlength = minLen;
  if (maxLen !== undefined) item.maxlength = maxLen;
  if (raw.pattern !== undefined) item.pattern = String(raw.pattern);
  const enumVals = Array.isArray(raw.enum) ? raw.enum : (Array.isArray(raw.options) ? raw.options : null);
  if (enumVals && enumVals.length > 0) item.enum = enumVals;
  return item;
}

function parseInlineConstraintLine(line: string): RequirementConstraint | null {
  const match = /^\s*(?:[-*]\s*)?(?:`?([a-zA-Z_][\w.]*)`?)\s*[:：]\s*(.+)$/.exec(line);
  if (!match) return null;
  const field = match[1] ?? '';
  const body = match[2] ?? '';
  if (!/(?:required|必填|min|max|minlength|maxlength|长度|pattern|enum|options|范围|类型)/i.test(body)) {
    return null;
  }
  const raw: UnknownRecord = { field };
  if (/\brequired\s*=\s*false\b|非必填|可选/i.test(body)) raw.required = false;
  else if (/\brequired\b|必填/i.test(body)) raw.required = true;

  const minLen = /\bminlength\s*[:=]\s*(\d+)/i.exec(body);
  const maxLen = /\bmaxlength\s*[:=]\s*(\d+)/i.exec(body);
  const lenRange = /(?:长度|length)\s*[:：=]?\s*(\d+)\s*[-~到]\s*(\d+)/i.exec(body);
  if (minLen?.[1]) raw.minlength = Number(minLen[1]);
  if (maxLen?.[1]) raw.maxlength = Number(maxLen[1]);
  if (lenRange?.[1] && lenRange[2]) {
    raw.minlength = Number(lenRange[1]);
    raw.maxlength = Number(lenRange[2]);
  }

  const minNum = /\bmin\s*[:=]\s*(-?\d+(?:\.\d+)?)/i.exec(body);
  const maxNum = /\bmax\s*[:=]\s*(-?\d+(?:\.\d+)?)/i.exec(body);
  if (minNum?.[1]) raw.min = Number(minNum[1]);
  if (maxNum?.[1]) raw.max = Number(maxNum[1]);

  const patternMatch = /\bpattern\s*[:=]\s*\/((?:\\.|[^/\\])+)\//.exec(body);
  if (patternMatch?.[1]) raw.pattern = patternMatch[1];

  const enumMatch = /\b(?:enum|options)\s*[:=]\s*\[([^\]]+)\]/i.exec(body);
  if (enumMatch?.[1]) {
    raw.enum = enumMatch[1].split(',').map((s) => s.trim().replace(/^['"`]|['"`]$/g, '')).filter(Boolean);
  }
  return normalizeConstraint(raw);
}

function extractRoutesAndEndpoints(text: string, target: RequirementRecord): void {
  for (const match of text.matchAll(ENDPOINT_RE)) {
    const method = match[1];
    const path = match[2];
    if (method && path) pushUnique(target.endpoints, `${method.toUpperCase()} ${path}`);
  }
  for (const match of text.matchAll(ROUTE_RE)) {
    const raw = match[1];
    if (!raw) continue;
    const candidate = raw.replace(/[.,;)]+$/, '');
    if (candidate.startsWith('/api/')) continue;
    pushUnique(target.routes, candidate);
  }
}

function createRequirement(index: number, partial: UnknownRecord = {}): RequirementRecord {
  const reqId = partial.id || partial.req_id || partial.requirement_id || `REQ-${String(index).padStart(3, '0')}`;
  return {
    id: String(reqId).trim(),
    title: textOrEmpty(partial.title ?? partial.name).trim(),
    module: String(partial.module ?? partial.category ?? 'default').trim() || 'default',
    description: textOrEmpty(partial.description).trim(),
    routes: asStringArray(partial.routes),
    endpoints: asStringArray(partial.endpoints),
    acceptance_criteria: asStringArray(partial.acceptance_criteria),
    constraints: Array.isArray(partial.constraints)
      ? partial.constraints.map((c) => normalizeConstraint(c)).filter((c): c is RequirementConstraint => c !== null)
      : [],
    source: 'requirement',
  };
}

export function parseRequirementsJson(input: unknown): RequirementRecord[] {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch {
      return [];
    }
  }
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : (isRecord(parsed) && Array.isArray(parsed.requirements) ? parsed.requirements : (parsed ? [parsed] : []));
  const requirements: RequirementRecord[] = [];
  let seq = 1;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const ac = Array.isArray(raw.acceptance_criteria)
      ? raw.acceptance_criteria
      : (Array.isArray(raw.ac) ? raw.ac : []);
    const item = createRequirement(seq, { ...raw, acceptance_criteria: ac });
    extractRoutesAndEndpoints(`${item.title} ${item.description} ${item.acceptance_criteria.join(' ')}`, item);
    requirements.push(item);
    seq += 1;
  }
  return requirements;
}

function finalizeCurrent(current: RequirementRecord | null, list: RequirementRecord[]): void {
  if (!current) return;
  current.description = current.description.trim();
  if (current.title || current.acceptance_criteria.length > 0 || current.constraints.length > 0) {
    list.push(current);
  }
}

function handleMarkdownLine(line: string, state: MarkdownState): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
  if (heading?.[1] && heading[2]) {
    const level = heading[1].length;
    const text = heading[2].trim();
    const idMatch = REQ_ID_RE.exec(text);
    if (level === 1 || (level === 2 && !idMatch)) {
      finalizeCurrent(state.current, state.items);
      state.current = null;
      state.module = text;
      state.inAc = false;
      return;
    }
    finalizeCurrent(state.current, state.items);
    const reqId = idMatch?.[1] ? idMatch[1].toUpperCase() : `REQ-${String(state.seq).padStart(3, '0')}`;
    state.seq += 1;
    const title = idMatch ? text.replace(idMatch[0], '').replace(/^[\s:：-]+/, '').trim() : text;
    state.current = createRequirement(state.seq - 1, { id: reqId, title: title || text, module: state.module });
    state.inAc = false;
    extractRoutesAndEndpoints(text, state.current);
    return;
  }

  if (/^(?:acceptance criteria|验收标准|ac)\s*[:：]?$/i.test(trimmed)) {
    state.inAc = true;
    return;
  }

  const bulletReq = /^[-*]\s+((?:REQ|FR|NFR|US|SR|R)[-_]?\d+(?:\.\d+)?)\s*[:：-]\s*(.+)$/i.exec(trimmed);
  if (bulletReq?.[1] && bulletReq[2] && !state.inAc) {
    finalizeCurrent(state.current, state.items);
    state.seq += 1;
    state.current = createRequirement(state.seq - 1, {
      id: bulletReq[1].toUpperCase(),
      title: bulletReq[2].trim(),
      module: state.module,
    });
    extractRoutesAndEndpoints(bulletReq[2], state.current);
    return;
  }

  if (!state.current) return;
  const constraint = parseInlineConstraintLine(trimmed);
  if (constraint) {
    state.current.constraints.push(constraint);
    return;
  }

  const checkboxOrBullet = /^[-*]\s+(?:\[[ xX]\]\s*)?(.+)$/.exec(trimmed);
  if (checkboxOrBullet?.[1] && (state.inAc || /^\[[ xX]\]|^(?:given|when|then|当|如果|应该)/i.test(checkboxOrBullet[1]) || trimmed.startsWith('- ['))) {
    pushUnique(state.current.acceptance_criteria, checkboxOrBullet[1].trim());
  } else {
    state.current.description = state.current.description
      ? `${state.current.description}\n${trimmed}`
      : trimmed;
  }
  extractRoutesAndEndpoints(trimmed, state.current);
}

export function parseRequirementsMarkdown(
  text: unknown,
  options: RequirementsParseOptions = {},
): RequirementRecord[] {
  const state: MarkdownState = {
    module: options.module ?? 'default',
    current: null,
    items: [],
    seq: 1,
    inAc: false,
  };
  for (const line of textOrEmpty(text).split(/\r?\n/)) {
    handleMarkdownLine(line, state);
  }
  finalizeCurrent(state.current, state.items);
  return state.items;
}

export function parseRequirementsText(
  text: unknown,
  options: RequirementsParseOptions = {},
): RequirementRecord[] {
  const items: RequirementRecord[] = [];
  const moduleName = options.module ?? 'default';
  let seq = 1;
  for (const rawLine of textOrEmpty(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const idMatch = /^(?:[-*]\s*)?((?:REQ|FR|NFR|US|SR|R)[-_]?\d+(?:\.\d+)?)\s*[:：-]\s*(.+)$/i.exec(line);
    const numMatch = /^\d+[.)、]\s+(.+)$/.exec(line);
    if (!idMatch && !numMatch) {
      const last = items[items.length - 1];
      if (last) {
        const constraint = parseInlineConstraintLine(line);
        if (constraint) last.constraints.push(constraint);
        else {
          pushUnique(last.acceptance_criteria, line);
        }
        extractRoutesAndEndpoints(line, last);
      }
      continue;
    }
    const reqId = idMatch?.[1] ? idMatch[1].toUpperCase() : `REQ-${String(seq).padStart(3, '0')}`;
    const title = idMatch?.[2] ? idMatch[2].trim() : (numMatch?.[1] ?? '').trim();
    const item = createRequirement(seq, { id: reqId, title, module: moduleName });
    extractRoutesAndEndpoints(title, item);
    items.push(item);
    seq += 1;
  }
  return items;
}

function readTargetText(
  target: unknown,
  options: RequirementsParseOptions,
): { text: string; format: string; obj: unknown } {
  if (typeof target !== 'string') return { text: '', format: options.format ?? 'json', obj: target ?? null };
  if (!options.raw) {
    try {
      if (statSync(target).isFile()) {
        const ext = extname(target).toLowerCase();
        const format = options.format ?? (ext === '.json' ? 'json' : (ext === '.md' ? 'markdown' : 'text'));
        return { text: readFileSync(target, 'utf8'), format, obj: null };
      }
    } catch {
      // Treat as inline text.
    }
  }
  return { text: target, format: options.format ?? 'auto', obj: null };
}

export function parseRequirements(
  target: unknown,
  options: RequirementsParseOptions = {},
): ParsedRequirementsResult {
  const { text, format, obj } = readTargetText(target, options);
  let requirements: RequirementRecord[] = [];
  if (obj !== null) {
    requirements = parseRequirementsJson(obj);
  } else {
    const trimmed = text.trim();
    if (format === 'json' || (format === 'auto' && (trimmed.startsWith('[') || trimmed.startsWith('{')))) {
      requirements = parseRequirementsJson(trimmed);
    } else if (format === 'markdown' || (format === 'auto' && /^#{1,4}\s+/m.test(trimmed))) {
      requirements = parseRequirementsMarkdown(trimmed, options);
    } else {
      requirements = parseRequirementsText(trimmed, options);
    }
  }
  return {
    source: 'requirement',
    requirements,
    count: requirements.length,
  };
}
