// The list of things one task has to test, owned by the server: registered once, ticked off by saved cases.
// Supports both simple title checklists and structured case_id/feature_id/scenario_id/page/source entries,
// and synchronizes frozen design bindings with the task lifecycle engine.
import { textOrEmpty } from './core/text.mts';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { atomicWrite, readJsonStrict, sha256 } from './files.mts';
import { withNamedLock } from './locking.mts';
import { localPath, workspace } from './paths.mts';
import { is_safe_upload_path } from './replay/ir.mts';
import { freezeDesignPlan, shouldBlockScopeAutoFreeze } from './testing/lifecycle.mts';
import { decodeXmlEntities, loadWorkbook } from './xlsx.mts';
import { openZip } from './zip.mts';

const SAFE_ID = /[^A-Za-z0-9._-]/g;
export const MAX_SCOPE_ITEMS = 2000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const DOCUMENT_PAGE_CHARS = 6000;
const CASE_SHEET = '功能测试用例';
const COLUMN_PATTERNS = {
  case_id: /用例编号|用例ID|case[_\s-]?id/i,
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

interface ScopeIdentity {
  projectId: string;
  hostId: string;
  sessionId: string;
  taskId: string;
}

interface ScopeAutoIds {
  case_id?: boolean;
  feature_id?: boolean;
  scenario_id?: boolean;
}

interface ScopeItem {
  title: string;
  case_id?: string;
  feature_id?: string;
  feature_name?: string;
  scenario_id?: string;
  scenario_type?: string;
  requirement_id?: string;
  page?: string;
  source?: string;
  method?: string;
  priority?: string;
  module?: string;
  preconditions?: string;
  steps?: string[];
  expected?: string[];
  covers?: string[];
  boundary_ids?: string[];
  equivalence_ids?: string[];
  requirement_ids?: string[];
  out_of_scope?: boolean;
  out_of_scope_reason?: string;
  auto_ids?: ScopeAutoIds;
  done?: string;
  run_ids?: unknown[];
  [key: string]: unknown;
}

interface StoredScope {
  schema?: number;
  project_id?: string;
  task_id?: string;
  host_session_id?: string;
  source?: string;
  items: ScopeItem[];
  updated_at?: string;
}

export interface ReadScopeResult {
  project_id: string;
  task_id?: string;
  source: string;
  items: Array<ScopeItem & { n: number }>;
  lifecycle_frozen?: boolean;
  freeze_blocked_reason?: string;
}

const scopeIdentityRegistry = new Map<string, ScopeIdentity>();

export class ScopeError extends Error {
  code: string;

  constructor(message: string) {
    super(message);
    this.name = 'ScopeError';
    this.code = 'validation_error';
  }
}

const clean = (value: unknown): string => textOrEmpty(value).replace(/\s+/g, ' ').trim();
const multiline = (value: unknown): string[] =>
  textOrEmpty(value)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const titleKey = (value: unknown): string =>
  clean(value)
    .toLowerCase()
    .replace(/^(?:验证|测试|检查|校验)/, '')
    .replace(/[\s，。、；：,.;:!！?？()（）【】[\]"'“”‘’\-_/]/g, '');

function scopeFile(scopeId: string, root: string = workspace()): string {
  return join(
    localPath(root),
    'test-scope',
    `${String(scopeId || '').replace(SAFE_ID, '_') || 'default'}.json`,
  );
}

export function taskKey(projectId: string, hostId?: unknown, sessionId?: unknown): string {
  const task = clean(sessionId) || clean(hostId);
  const key = task
    ? sha256(JSON.stringify([projectId, task]))
    : projectId;
  if (projectId) {
    if (scopeIdentityRegistry.size >= 512 && !scopeIdentityRegistry.has(key)) {
      const oldest = scopeIdentityRegistry.keys().next().value;
      if (oldest !== undefined) scopeIdentityRegistry.delete(oldest);
    }
    scopeIdentityRegistry.set(key, {
      projectId: clean(projectId),
      hostId: clean(hostId),
      sessionId: clean(sessionId),
      taskId: task || 'default',
    });
  }
  return key;
}

function readStored(scopeId: string, root: string): StoredScope | null {
  try {
    const data: unknown = readJsonStrict(scopeFile(scopeId, root));
    return data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)
      ? data as StoredScope
      : null;
  } catch {
    return null;
  }
}

function writeStored(
  scopeId: string,
  source: string,
  items: ScopeItem[],
  meta: Partial<ScopeIdentity>,
  root: string,
): void {
  const file = scopeFile(scopeId, root);
  mkdirSync(dirname(file), { recursive: true });
  const payload = {
    schema: 2,
    project_id: meta.projectId || scopeId,
    ...(meta.taskId ? { task_id: meta.taskId } : {}),
    ...(meta.hostId ? { host_session_id: meta.hostId } : {}),
    source,
    items,
    updated_at: new Date().toISOString(),
  };
  atomicWrite(file, JSON.stringify(payload, null, 2));
}

function optionalStructuredFields(source: Record<string, unknown>): Partial<ScopeItem> {
  const fields: Partial<ScopeItem> = {};
  const pairs: ReadonlyArray<readonly [string, string, number]> = [
    ['case_id', clean(source.case_id ?? source.id), 120],
    ['feature_id', clean(source.feature_id), 120],
    ['feature_name', clean(source.feature_name), 200],
    ['scenario_id', clean(source.scenario_id ?? source.scenario), 120],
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
  for (const listKey of ['covers', 'boundary_ids', 'equivalence_ids', 'requirement_ids'] as const) {
    const listVal = source[listKey];
    if (Array.isArray(listVal)) {
      const cleaned = [...new Set(listVal.map(clean).filter(Boolean))].slice(0, 40);
      if (cleaned.length) fields[listKey] = cleaned;
    }
  }
  if (source.out_of_scope === true) {
    fields.out_of_scope = true;
    const reason = clean(source.out_of_scope_reason ?? source.reason);
    if (reason) fields.out_of_scope_reason = reason.slice(0, 200);
  }
  return fields;
}

function normalizeItem(raw: unknown): ScopeItem | null {
  const source = typeof raw === 'string' ? { title: raw } : raw;
  if (!source || typeof source !== 'object') return null;
  const rec = source as Record<string, unknown>;
  const structured = optionalStructuredFields(rec);
  const fallbackTitle = clean(`${structured.feature_id || ''} ${structured.scenario_id || ''}`);
  const title = clean(
    rec.title ?? rec.name ?? structured.feature_name ?? fallbackTitle,
  ).slice(0, 200);
  if (!title) return null;
  const steps = Array.isArray(rec.steps)
    ? rec.steps.map(clean).filter(Boolean)
    : multiline(rec.steps);
  const expected = Array.isArray(rec.expected)
    ? rec.expected.map(clean).filter(Boolean)
    : multiline(rec.expected);
  return {
    title,
    ...structured,
    ...(clean(rec.module) ? { module: clean(rec.module).slice(0, 80) } : {}),
    ...(clean(rec.preconditions)
      ? { preconditions: clean(rec.preconditions).slice(0, 300) }
      : {}),
    ...(steps.length ? { steps: steps.slice(0, 30) } : {}),
    ...(expected.length ? { expected: expected.slice(0, 30) } : {}),
  };
}

function itemSpecSignature(item: ScopeItem): string {
  const {
    done: _done,
    run_ids: _runs,
    case_id: cid,
    feature_id: fid,
    scenario_id: sid,
    auto_ids: autoIds,
    ...spec
  } = item;
  return JSON.stringify({
    ...spec,
    case_id: autoIds?.case_id ? '' : (cid ?? ''),
    feature_id: autoIds?.feature_id ? '' : (fid ?? ''),
    scenario_id: autoIds?.scenario_id ? '' : (sid ?? ''),
  });
}

function assignDeterministicScopeIds(items: ScopeItem[]): ScopeItem[] {
  return items.map((item, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const prevAuto = item.auto_ids || {};
    const autoCase = Boolean(prevAuto.case_id || !item.case_id);
    const autoFeat = Boolean(prevAuto.feature_id || !item.feature_id);
    const autoScen = Boolean(prevAuto.scenario_id || !item.scenario_id);
    return {
      ...item,
      case_id: autoCase ? `TC-${num}` : item.case_id,
      feature_id: autoFeat ? `F-${num}` : item.feature_id,
      scenario_id: autoScen ? `S-${num}` : item.scenario_id,
      ...(autoCase || autoFeat || autoScen
        ? { auto_ids: { ...(autoCase ? { case_id: true } : {}), ...(autoFeat ? { feature_id: true } : {}), ...(autoScen ? { scenario_id: true } : {}) } }
        : {}),
    };
  });
}

function syncScopeToLifecycleFreeze(
  scopeId: string,
  items: ScopeItem[],
  root: string,
): { identity: ScopeIdentity; lifecycleFrozen: boolean; freezeBlockedReason?: string } {
  const identity = scopeIdentityRegistry.get(scopeId) || {
    projectId: /^[0-9a-f]{64}$/.test(String(scopeId || '')) ? '' : clean(scopeId),
    hostId: '',
    sessionId: '',
    taskId: 'default',
  };
  if (!identity.projectId) {
    return { identity, lifecycleFrozen: false, freezeBlockedReason: 'missing_project_id' };
  }
  const taskId = identity.taskId || identity.sessionId || identity.hostId || 'default';
  if (shouldBlockScopeAutoFreeze(identity.projectId, taskId, root)) {
    return {
      identity,
      lifecycleFrozen: false,
      freezeBlockedReason: 'inventory_or_full_coverage_requires_design_review',
    };
  }
  const cases = items
    .filter((item) => !item.out_of_scope)
    .map((item) => ({
      id: item.case_id,
      case_id: item.case_id,
      feature_id: item.feature_id,
      scenario_id: item.scenario_id,
      ...(Array.isArray(item.covers) && item.covers.length ? { covers: item.covers } : {}),
      ...(Array.isArray(item.boundary_ids) && item.boundary_ids.length ? { boundary_ids: item.boundary_ids } : {}),
      ...(Array.isArray(item.equivalence_ids) && item.equivalence_ids.length ? { equivalence_ids: item.equivalence_ids } : {}),
      ...(Array.isArray(item.requirement_ids) && item.requirement_ids.length ? { requirement_ids: item.requirement_ids } : {}),
      title: item.title,
      module: item.module || '默认模块',
      priority: item.priority || 'P1',
      preconditions: item.preconditions || '已进入目标页面',
      steps: item.steps?.length ? item.steps : [item.title],
      expected: item.expected?.length ? item.expected : [`${item.title} 符合预期`],
    }));
  if (!cases.length) {
    return { identity, lifecycleFrozen: false, freezeBlockedReason: 'no_in_scope_cases' };
  }
  const targets = new Set([identity.taskId || 'default']);
  if (identity.sessionId) targets.add(identity.sessionId);
  if (identity.hostId) targets.add(identity.hostId);
  for (const tid of targets) {
    freezeDesignPlan(
      identity.projectId,
      { cases },
      { taskId: tid, session: tid, root },
    );
  }
  return { identity, lifecycleFrozen: true };
}

export function readScope(projectId: string, { root = workspace() }: { root?: string } = {}): ReadScopeResult | null {
  const stored = projectId ? readStored(projectId, root) : null;
  if (!stored?.items.length) return null;
  return {
    project_id: stored.project_id || projectId,
    ...(stored.task_id ? { task_id: stored.task_id } : {}),
    source: String(stored.source || 'items'),
    items: stored.items.map((item, index) => ({ ...item, n: index + 1 })),
  };
}

export function setScope(
  projectId: string,
  rawItems: unknown,
  { source = 'items', append = false, syncLifecycle = true, root = workspace() }: {
    source?: string;
    append?: boolean;
    syncLifecycle?: boolean;
    root?: string;
  } = {},
): ReadScopeResult | null {
  const incoming = (Array.isArray(rawItems) ? rawItems : [])
    .map(normalizeItem)
    .filter((item): item is ScopeItem => item !== null);
  if (!incoming.length) {
    throw new ScopeError(
      'scope.set 需要 items（要测的条目标题或结构化条目数组）或 file（用例/需求文件的绝对路径）',
    );
  }
  return withNamedLock('test-scope', String(projectId || 'default'), () => {
    const stored = readStored(projectId, root);
    const prevBySig = new Map<string, ScopeItem>();
    for (const prev of stored?.items ?? []) {
      const sig = itemSpecSignature(prev);
      if (!prevBySig.has(sig)) prevBySig.set(sig, prev);
    }
    const baseItems: ScopeItem[] = append ? [...(stored?.items ?? [])] : [];
    const seen = new Set(baseItems.map(itemSpecSignature));
    for (const item of incoming) {
      const sig = itemSpecSignature(item);
      if (seen.has(sig)) continue;
      seen.add(sig);
      const matchedPrev = !append ? prevBySig.get(sig) : null;
      baseItems.push(
        matchedPrev
          ? {
              ...item,
              ...(matchedPrev.done !== undefined ? { done: matchedPrev.done } : {}),
              ...(matchedPrev.run_ids !== undefined ? { run_ids: matchedPrev.run_ids } : {}),
            }
          : item,
      );
    }
    const items = assignDeterministicScopeIds(baseItems);
    // A persisted design is projected cumulatively after each append, not imported again.
    const designProjection = source === 'design' && !syncLifecycle;
    if (!designProjection && items.length > MAX_SCOPE_ITEMS) {
      throw new ScopeError(`清单最多 ${MAX_SCOPE_ITEMS} 条，这次共 ${items.length} 条：先按模块分批测`);
    }
    const syncResult = syncLifecycle
      ? syncScopeToLifecycleFreeze(projectId, items, root)
      : {
          identity: scopeIdentityRegistry.get(projectId) || { projectId },
          lifecycleFrozen: undefined,
          freezeBlockedReason: undefined,
        };
    writeStored(projectId, append && stored?.source ? stored.source : source, items, syncResult.identity, root);
    const result = readScope(projectId, { root });
    if (!result) return null;
    if (syncResult.lifecycleFrozen === undefined) return result;
    return {
      ...result,
      lifecycle_frozen: syncResult.lifecycleFrozen,
      ...(syncResult.freezeBlockedReason ? { freeze_blocked_reason: syncResult.freezeBlockedReason } : {}),
    };
  }, root);
}

function findTickIndex(
  items: ScopeItem[],
  { item, title, caseId, scenarioId, featureId }: {
    item: unknown;
    title: unknown;
    caseId: unknown;
    scenarioId: unknown;
    featureId: unknown;
  },
): number {
  const number = Number(item);
  if (item !== null && item !== '' && Number.isInteger(number) && number >= 1 && number <= items.length) {
    return number - 1;
  }
  const cleanCid = clean(caseId);
  if (cleanCid) {
    const cMatches = items.filter((entry) => entry.case_id === cleanCid);
    if (cMatches.length === 1 && cMatches[0]) return items.indexOf(cMatches[0]);
  }
  const cleanSc = clean(scenarioId);
  if (cleanSc) {
    const scMatches = items.filter((entry) => entry.scenario_id === cleanSc);
    if (scMatches.length === 1 && scMatches[0]) return items.indexOf(scMatches[0]);
  }
  const cleanFeat = clean(featureId);
  if (cleanFeat && !cleanSc) {
    const canon = (v: unknown): string => clean(v).toUpperCase().replace(/[^\p{L}\p{N}.]+/gu, '_').replace(/^_+|_+$/g, '');
    const wantedCanon = canon(cleanFeat);
    const featMatches = items.filter(
      (entry) => entry.feature_id === cleanFeat || (wantedCanon && canon(entry.feature_id) === wantedCanon),
    );
    if (featMatches.length === 1 && featMatches[0]) return items.indexOf(featMatches[0]);
  }
  const wanted = titleKey(title);
  if (wanted) {
    const matches = items.filter((c) => titleKey(c.title) === wanted);
    if (matches.length === 1 && matches[0]) return items.indexOf(matches[0]);
  }
  return -1;
}

export function tickScope(
  projectId: string,
  {
    item = null,
    title = '',
    designCaseId = '',
    scenarioId = '',
    scenario_id = '',
    featureId = '',
    feature_id = '',
    covers = [],
    caseId = '',
    runIds = [],
  }: {
    item?: unknown;
    title?: string;
    designCaseId?: string;
    scenarioId?: string;
    scenario_id?: string;
    featureId?: string;
    feature_id?: string;
    covers?: unknown[];
    caseId?: string;
    runIds?: unknown[];
  } = {},
  { root = workspace() }: { root?: string } = {},
): (ScopeItem & { n: number; ticked_count: number }) | null {
  if (!projectId || !caseId) return null;
  return withNamedLock('test-scope', String(projectId || 'default'), () => {
    const stored = readStored(projectId, root);
    if (!stored) return null;
    const index = findTickIndex(stored.items, {
      item,
      title,
      caseId: designCaseId,
      scenarioId: scenarioId || scenario_id,
      featureId: featureId || feature_id,
    });
    const coverSet = new Set(Array.isArray(covers) ? covers.map(clean).filter(Boolean) : []);
    const primaryCovers = index >= 0 && Array.isArray(stored.items[index]?.covers) ? stored.items[index].covers : [];
    for (const extra of primaryCovers) {
      const token = clean(extra);
      if (token) coverSet.add(token);
    }
    const tickedIndices: number[] = [];
    if (index >= 0) tickedIndices.push(index);
    if (coverSet.size > 0) {
      for (let idx = 0; idx < stored.items.length; idx += 1) {
        if (idx === index) continue;
        const entry = stored.items[idx];
        if (!entry) continue;
        if (coverSet.has(clean(entry.scenario_id)) || coverSet.has(clean(entry.case_id))) {
          tickedIndices.push(idx);
        }
      }
    }
    if (!tickedIndices.length) return null;
    for (const idx of tickedIndices) {
      const existing = stored.items[idx];
      if (existing) stored.items[idx] = { ...existing, done: caseId, run_ids: runIds };
    }
    const identity = scopeIdentityRegistry.get(projectId) || {
      projectId: stored.project_id || projectId,
      taskId: stored.task_id || '',
      hostId: stored.host_session_id || '',
    };
    writeStored(projectId, String(stored.source || 'items'), stored.items, identity, root);
    const firstIdx = tickedIndices[0] ?? 0;
    const firstItem = stored.items[firstIdx];
    if (!firstItem) return null;
    return { ...firstItem, n: firstIdx + 1, ticked_count: tickedIndices.length };
  }, root);
}

export function scopeProgress(scope: ReadScopeResult | null, { next = 3 }: { next?: number } = {}) {
  if (!scope) return null;
  const open = scope.items.filter((item) => !item.done && !item.out_of_scope);
  return {
    ...(scope.source ? { source: scope.source } : {}),
    total: scope.items.length,
    done: scope.items.filter((item) => Boolean(item.done)).length,
    remaining: open.slice(0, next).map((item) => ({
      n: item.n,
      ...(item.case_id ? { case_id: item.case_id } : {}),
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

function workbookCases(file: string): { cases: Array<Record<string, string>>; rows: string[][] } {
  const book = loadWorkbook(file);
  const sheet = book.has(CASE_SHEET) ? book.getSheet(CASE_SHEET) : book.worksheets[0];
  if (!sheet) return { cases: [], rows: [] };
  const rows = [...sheet.iter_rows({ values_only: true })].map((row) =>
    row.map((cell) => String(cell ?? '').trim()),
  );
  const headerAt = rows
    .slice(0, 6)
    .findIndex((row) => row.some((cell) => cell && cell.length <= 12 && COLUMN_PATTERNS.title.test(cell)));
  if (headerAt < 0) return { cases: [], rows };
  const headerRow = rows[headerAt] ?? [];
  const columns: Record<string, number> = {};
  for (const [field, pattern] of Object.entries(COLUMN_PATTERNS)) {
    const at = headerRow.findIndex(
      (cell, index) => cell && pattern.test(cell) && !Object.values(columns).includes(index),
    );
    if (at >= 0) columns[field] = at;
  }
  const cases = rows
    .slice(headerAt + 1)
    .map((row) => Object.fromEntries(Object.entries(columns).map(([field, at]) => [field, row[at] ?? ''])))
    .filter((item) => clean(item.title));
  return { cases, rows };
}

function wordText(file: string): string {
  const xml = openZip(file).readText('word/document.xml');
  return xml
    .split(/<\/w:p>/)
    .map((paragraph) =>
      decodeXmlEntities(
        paragraph
          .replace(/<w:tab\b[^>]*\/>/g, '\t')
          .replace(/<w:br\b[^>]*\/>/g, '\n')
          .replace(/<\/w:tc>/g, ' | ')
          .replace(/<[^>]+>/g, ''),
      ).trim(),
    )
    .filter(Boolean)
    .join('\n');
}

export function readScopeSource(path: unknown, { offset = 0, full = false }: { offset?: number; full?: boolean } = {}) {
  const file = String(path || '').trim();
  if (!file || !isAbsolute(file)) {
    throw new ScopeError('file 需要是用户给的文件的绝对路径（.xlsx 用例表，或 .docx / .md / .txt / .csv / .json 需求文档）');
  }
  if (!is_safe_upload_path(file)) throw new ScopeError('这个路径不能读取');
  if (!existsSync(file) || !statSync(file).isFile()) throw new ScopeError(`找不到文件：${file}`);
  if (statSync(file).size > MAX_FILE_BYTES) throw new ScopeError('文件超过 20MB，先拆小再读');
  const kind = extname(file).toLowerCase();
  let text = '';
  try {
    if (kind === '.xlsx') {
      const { cases, rows } = workbookCases(file);
      if (cases.length) return { kind: 'cases', items: cases };
      text = rows
        .filter((row) => row.some(Boolean))
        .map((row) => row.filter(Boolean).join(' | '))
        .join('\n');
    } else if (kind === '.docx') {
      text = wordText(file);
    } else if (['.md', '.txt', '.csv', '.json'].includes(kind)) {
      text = readFileSync(file, 'utf8');
    } else {
      throw new ScopeError('只能读 .xlsx / .docx / .md / .txt / .csv / .json；其他格式请先另存为这几种之一');
    }
  } catch (error) {
    if (error instanceof ScopeError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ScopeError(
      `文件读不出来（${String(message).slice(0, 160)}）：确认它没有损坏、没有加密`,
    );
  }
  if (full) {
    return {
      kind: 'text',
      text,
      total_chars: text.length,
      source_ext: kind,
    };
  }
  const start = Math.max(0, Math.min(Number(offset) || 0, text.length));
  const page = text.slice(start, start + DOCUMENT_PAGE_CHARS);
  const nextOffset = start + page.length;
  return {
    kind: 'text',
    text: page,
    total_chars: text.length,
    source_ext: kind,
    ...(nextOffset < text.length ? { next_offset: nextOffset } : {}),
  };
}
