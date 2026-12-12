// The list of things one task has to test, owned by the server: registered once, ticked off by saved cases.
// Supports both simple title checklists and structured feature_id/scenario_id/page/source entries.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { localPath, workspace } from './paths.mjs';
import { is_safe_upload_path } from './replay/ir.mjs';
import { decodeXmlEntities, loadWorkbook } from './xlsx.mjs';
import { openZip } from './zip.mjs';

const SAFE_ID = /[^A-Za-z0-9._-]/g;
export const MAX_SCOPE_ITEMS = 2000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// One page of a requirement document, sized to stay under the host's 8,192-character pruning threshold with the envelope.
export const DOCUMENT_PAGE_CHARS = 6000;
const CASE_SHEET = '功能测试用例';
const COLUMN_PATTERNS = {
  title: /用例名称|用例标题|测试项|标题|名称|title|name/i,
  module: /功能需求追踪|所属模块|子项目|模块|module/i,
  feature_id: /功能点编号|功能编号|feature[_\s-]?id/i,
  scenario_id: /场景编号|scenario[_\s-]?id/i,
  requirement_id: /需求编号|需求ID|requirement[_\s-]?id|req[_\s-]?id/i,
  page: /页面|路由|地址|page|route|url/i,
  source: /来源|source/i,
  preconditions: /前置条件|前提|precondition/i,
  steps: /测试步骤|操作步骤|步骤|steps?/i,
  expected: /预期结果|期望结果|预期|expected/i,
};

export class ScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScopeError';
    this.code = 'validation_error';
  }
}

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const multiline = (value) => String(value ?? '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
// Titles are compared without the words every case title starts with and without punctuation.
const titleKey = (value) => clean(value).toLowerCase().replace(/^(?:验证|测试|检查|校验)/, '').replace(/[\s，。、；：,.;:!！?？()（）【】[\]"'“”‘’\-_/]/g, '');

function scopeFile(projectId, root = workspace()) {
  return join(localPath(root), 'test-scope', `${String(projectId || '').replace(SAFE_ID, '_') || 'default'}.json`);
}

export function taskKey(projectId, hostId, sessionId) {
  const task = sessionId || hostId;
  return task ? createHash('sha256').update(JSON.stringify([projectId, task])).digest('hex') : projectId;
}

function readStored(projectId, root) {
  try {
    const data = JSON.parse(readFileSync(scopeFile(projectId, root), 'utf8'));
    return data && typeof data === 'object' && Array.isArray(data.items) ? data : null;
  } catch {
    return null;
  }
}

function writeStored(projectId, source, items, root) {
  const file = scopeFile(projectId, root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ schema: 2, project_id: projectId, source, items, updated_at: new Date().toISOString() }, null, 2));
  renameSync(`${file}.tmp`, file);
}

function optionalStructuredFields(source) {
  const fields = {};
  const pairs = [
    ['feature_id', clean(source.feature_id), 120],
    ['feature_name', clean(source.feature_name), 200],
    ['scenario_id', clean(source.scenario_id), 120],
    ['scenario_type', clean(source.scenario_type), 60],
    ['requirement_id', clean(source.requirement_id), 120],
    ['page', clean(source.page ?? source.route ?? source.url), 200],
    ['source', clean(source.source), 80],
    ['method', clean(source.method), 60],
    ['priority', clean(source.priority), 20],
  ];
  for (const [key, value, maxLen] of pairs) {
    if (value) fields[key] = value.slice(0, maxLen);
  }
  if (source.out_of_scope === true) {
    fields.out_of_scope = true;
    const reason = clean(source.out_of_scope_reason ?? source.reason);
    if (reason) fields.out_of_scope_reason = reason.slice(0, 200);
  }
  return fields;
}

function normalizeItem(raw) {
  const source = typeof raw === 'string' ? { title: raw } : raw;
  if (!source || typeof source !== 'object') return null;
  const structured = optionalStructuredFields(source);
  const fallbackTitle = clean(`${structured.feature_id || ''} ${structured.scenario_id || ''}`);
  const title = clean(source.title ?? source.name ?? structured.feature_name ?? fallbackTitle).slice(0, 200);
  if (!title) return null;
  const steps = Array.isArray(source.steps) ? source.steps.map(clean).filter(Boolean) : multiline(source.steps);
  const expected = Array.isArray(source.expected) ? source.expected.map(clean).filter(Boolean) : multiline(source.expected);
  return {
    title,
    ...structured,
    ...(clean(source.module) ? { module: clean(source.module).slice(0, 80) } : {}),
    ...(clean(source.preconditions) ? { preconditions: clean(source.preconditions).slice(0, 300) } : {}),
    ...(steps.length ? { steps: steps.slice(0, 30) } : {}),
    ...(expected.length ? { expected: expected.slice(0, 30) } : {}),
  };
}

/** The checklist of a project, or null when none was registered. Items are numbered from 1. */
export function readScope(projectId, { root = workspace() } = {}) {
  const stored = projectId ? readStored(projectId, root) : null;
  if (!stored?.items.length) return null;
  return { source: String(stored.source || 'items'), items: stored.items.map((item, index) => ({ n: index + 1, ...item })) };
}

/**
 * Register the checklist. The same list sent again keeps what was already ticked; `append` adds to the existing list;
 * a different list replaces it, because it describes a new task.
 */
export function setScope(projectId, rawItems, { source = 'items', append = false, root = workspace() } = {}) {
  const incoming = (Array.isArray(rawItems) ? rawItems : []).map(normalizeItem).filter(Boolean);
  if (!incoming.length) throw new ScopeError('scope.set 需要 items（要测的条目标题或结构化条目数组）或 file（用例/需求文件的绝对路径）');
  const stored = readStored(projectId, root);
  const definition = ({ done, run_ids, ...spec }) => JSON.stringify(spec);
  const items = append ? [...(stored?.items ?? [])] : [];
  const seen = new Set(items.map(definition));
  for (const item of incoming) {
    const key = definition(item);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  if (!append && stored && JSON.stringify(items.map(definition)) === JSON.stringify(stored.items.map(definition))) {
    return readScope(projectId, { root });
  }
  if (items.length > MAX_SCOPE_ITEMS) throw new ScopeError(`清单最多 ${MAX_SCOPE_ITEMS} 条，这次共 ${items.length} 条：先按模块分批测`);
  writeStored(projectId, append && stored?.source ? stored.source : source, items, root);
  return readScope(projectId, { root });
}

function findTickIndex(items, { item, title, scenarioId, featureId }) {
  const number = Number(item);
  if (item !== null && item !== '' && Number.isInteger(number) && number >= 1 && number <= items.length) {
    return number - 1;
  }
  const cleanSc = clean(scenarioId);
  if (cleanSc) {
    const scMatches = items.filter((entry) => entry.scenario_id === cleanSc);
    if (scMatches.length === 1) return items.indexOf(scMatches[0]);
  }
  const cleanFeat = clean(featureId);
  if (cleanFeat && !cleanSc) {
    const featMatches = items.filter((entry) => entry.feature_id === cleanFeat);
    if (featMatches.length === 1) return items.indexOf(featMatches[0]);
  }
  const wanted = titleKey(title);
  if (wanted) {
    const matches = items.filter((c) => titleKey(c.title) === wanted);
    if (matches.length === 1) return items.indexOf(matches[0]);
  }
  return -1;
}

/**
 * Mark the item a saved case covers: by its number, unique scenario_id/feature_id, or unique title.
 * Returns the item, or null when the case is outside the list.
 */
export function tickScope(
  projectId,
  { item = null, title = '', scenarioId = '', scenario_id = '', featureId = '', feature_id = '', caseId = '', runIds = [] } = {},
  { root = workspace() } = {},
) {
  const stored = projectId ? readStored(projectId, root) : null;
  if (!stored || !caseId) return null;
  const index = findTickIndex(stored.items, {
    item,
    title,
    scenarioId: scenarioId || scenario_id,
    featureId: featureId || feature_id,
  });
  if (index < 0) return null;
  stored.items[index] = { ...stored.items[index], done: caseId, run_ids: runIds };
  writeStored(projectId, stored.source, stored.items, root);
  return { n: index + 1, ...stored.items[index] };
}

/** Counts and the next open items, for the status line and the report gate. */
export function scopeProgress(scope, { next = 3 } = {}) {
  if (!scope) return null;
  const open = scope.items.filter((item) => !item.done && !item.out_of_scope);
  return {
    total: scope.items.length,
    done: scope.items.filter((item) => Boolean(item.done)).length,
    remaining: open.slice(0, next).map((item) => ({
      n: item.n,
      title: item.title,
      ...(item.feature_id ? { feature_id: item.feature_id } : {}),
      ...(item.scenario_id ? { scenario_id: item.scenario_id } : {}),
      ...(item.requirement_id ? { requirement_id: item.requirement_id } : {}),
      ...(item.page ? { page: item.page } : {}),
      ...(item.source ? { source: item.source } : {}),
      ...(item.steps ? { steps: item.steps } : {}),
      ...(item.expected ? { expected: item.expected } : {}),
    })),
  };
}

function workbookCases(file) {
  const book = loadWorkbook(file);
  const sheet = book.has(CASE_SHEET) ? book.getSheet(CASE_SHEET) : book.worksheets[0];
  const rows = [...sheet.iter_rows({ values_only: true })].map((row) => row.map((cell) => String(cell ?? '').trim()));
  // The header is the first of the leading rows that names a title column; anything above it is a banner.
  const headerAt = rows.slice(0, 6).findIndex((row) => row.some((cell) => cell && cell.length <= 12 && COLUMN_PATTERNS.title.test(cell)));
  if (headerAt < 0) return { cases: [], rows };
  const columns = {};
  for (const [field, pattern] of Object.entries(COLUMN_PATTERNS)) {
    const at = rows[headerAt].findIndex((cell, index) => cell && pattern.test(cell) && !Object.values(columns).includes(index));
    if (at >= 0) columns[field] = at;
  }
  const cases = rows.slice(headerAt + 1)
    .map((row) => Object.fromEntries(Object.entries(columns).map(([field, at]) => [field, row[at] ?? ''])))
    .filter((item) => clean(item.title));
  return { cases, rows };
}

function wordText(file) {
  const xml = openZip(file).readText('word/document.xml');
  return xml.split(/<\/w:p>/).map((paragraph) => decodeXmlEntities(
    paragraph.replace(/<w:tab\b[^>]*\/>/g, '\t').replace(/<w:br\b[^>]*\/>/g, '\n').replace(/<\/w:tc>/g, ' | ').replace(/<[^>]+>/g, ''),
  ).trim()).filter(Boolean).join('\n');
}

/**
 * Read a file the user supplied. A test-case workbook becomes checklist items directly; a requirement document comes back
 * as text, one page at a time, for the model to turn into items.
 */
export function readScopeSource(path, { offset = 0 } = {}) {
  const file = String(path || '').trim();
  if (!file || !isAbsolute(file)) throw new ScopeError('file 需要是用户给的文件的绝对路径（.xlsx 用例表，或 .docx / .md / .txt 需求文档）');
  if (!is_safe_upload_path(file)) throw new ScopeError('这个路径不能读取');
  if (!existsSync(file) || !statSync(file).isFile()) throw new ScopeError(`找不到文件：${file}`);
  if (statSync(file).size > MAX_FILE_BYTES) throw new ScopeError('文件超过 20MB，先拆小再读');
  const kind = extname(file).toLowerCase();
  let text = '';
  try {
    if (kind === '.xlsx') {
      const { cases, rows } = workbookCases(file);
      if (cases.length) return { kind: 'cases', items: cases };
      text = rows.filter((row) => row.some(Boolean)).map((row) => row.filter(Boolean).join(' | ')).join('\n');
    } else if (kind === '.docx') {
      text = wordText(file);
    } else if (['.md', '.txt', '.csv', '.json'].includes(kind)) {
      text = readFileSync(file, 'utf8');
    } else {
      throw new ScopeError('只能读 .xlsx / .docx / .md / .txt / .csv / .json；其他格式请先另存为这几种之一');
    }
  } catch (error) {
    if (error instanceof ScopeError) throw error;
    throw new ScopeError(`文件读不出来（${String(error?.message || error).slice(0, 160)}）：确认它没有损坏、没有加密`);
  }
  const start = Math.max(0, Math.min(Number(offset) || 0, text.length));
  const page = text.slice(start, start + DOCUMENT_PAGE_CHARS);
  const nextOffset = start + page.length;
  return { kind: 'text', text: page, total_chars: text.length, ...(nextOffset < text.length ? { next_offset: nextOffset } : {}) };
}
