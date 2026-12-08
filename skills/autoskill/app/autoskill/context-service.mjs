// Bounded project, case and knowledge reads independent of presentation adapters.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import * as dependencyGraph from './dependency-graph.mjs';
import { isRecord } from './files.mjs';
import * as inPageAsserter from './in-page-asserter.mjs';
import * as knowledgeFiles from './knowledge.mjs';
import { withProjectLock } from './locking.mjs';
import * as pageScope from './page-scope.mjs';
import * as paging from './paging.mjs';
import * as projects from './projects.mjs';
import * as ir from './replay/ir.mjs';
import * as secrets from './secrets.mjs';
import * as sessions from './sessions.mjs';

const KNOWLEDGE_PRIORITY = ['flows.md', 'routes.md', 'quirks.md', 'glossary.md'];
const KNOWLEDGE_RANK = new Map(KNOWLEDGE_PRIORITY.map((n, i) => [n, i]));
const LEGACY_INDEX_STARTER = '# 知识库\n\n- [名词词典](glossary.md)\n- [页面路径](routes.md)\n- [系统坑点](quirks.md)';
const CONTEXT_PREVIEW_CHARS = 1500;

function caseSummary(item) {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    module: item.module,
    revision: item.revision,
    requirement_ids: item.requirement_ids,
    lifecycle: item.lifecycle,
    depends_on: projects.dependsOn(item),
    replayable: ir.is_replayable(item),
    content_revision: paging.revision(item),
  };
}

function casePage(projectId, pool, {
  limit = 50, cursor = null, allItems = false, kind = null, module = null, requirement = null, query = '',
} = {}) {
  const q = String(query || '').toLowerCase();
  const selected = pool.filter((item) => (
    (!kind || item.kind === kind)
    && (module === null || module === undefined || item.module === module)
    && (!requirement || (item.requirement_ids ?? []).includes(requirement))
    && (!q || `${item.id} ${item.title}`.toLowerCase().includes(q))
  ));
  selected.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const filters = { project: projectId, kind, module, requirement, query };
  const { selected: rows, page } = paging.select(selected, {
    contentRevision: paging.revision(selected),
    query: filters,
    cursor,
    limit,
    allItems,
  });
  return { cases: rows.map(caseSummary), page };
}

export function cases(projectId, {
  limit = 50, cursor = null, allItems = false, kind = null, module = null, requirement = null, query = '',
} = {}) {
  const pool = withProjectLock(projectId, () => projects.cases(projectId));
  return casePage(projectId, pool, { limit, cursor, allItems, kind, module, requirement, query });
}

export function getCase(projectId, caseId) {
  const item = withProjectLock(projectId, () => projects.case(projectId, caseId));
  return { case: item, content_revision: paging.revision(item) };
}

function isStarterOrStub(name, text) {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
  if (!normalized) return true;
  if (normalized.includes('待补充；未提供不代表不存在') && normalized.length < 120) return true;
  const starter = knowledgeFiles.STARTER_FILES[name];
  if (starter !== undefined && normalized === starter.trim()) return true;
  if (name === 'index.md' && normalized === LEGACY_INDEX_STARTER) return true;
  const lines = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length === 1 && lines[0].startsWith('#');
}

function knowledgeIndex(projectId) {
  const found = [];
  for (const [name, file] of knowledgeFiles.files(projectId)) {
    const size = statSync(file).size;
    const contentHash = createHash('sha256').update(readFileSync(file)).digest('hex');
    const lower = file.toLowerCase();
    const readable = ['.md', '.txt', '.json', '.csv'].some((ext) => lower.endsWith(ext));
    if (readable && size < 1024) {
      const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      if (isStarterOrStub(name, text)) continue;
    }
    found.push({
      file: `knowledge/${name}`,
      bytes: size,
      content_revision: contentHash,
      text: readable,
      content_loaded: false,
    });
  }
  found.sort((a, b) => {
    const rankA = KNOWLEDGE_RANK.get(a.file.slice('knowledge/'.length)) ?? KNOWLEDGE_PRIORITY.length;
    const rankB = KNOWLEDGE_RANK.get(b.file.slice('knowledge/'.length)) ?? KNOWLEDGE_PRIORITY.length;
    if (rankA !== rankB) return rankA - rankB;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
  return found;
}

export function readKnowledge(projectId, file, {
  offset = 0, length = 12000, contentRevision = null, allItems = false,
} = {}) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 1) {
    throw new paging.PageError('正文偏移需非负，读取长度需要是正整数');
  }
  const relative = file.startsWith('knowledge/') ? file.slice('knowledge/'.length) : file;
  const path = knowledgeFiles.filePath(projectId, relative);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('知识文件不存在；请先用 knowledge list 查看文件路径');
  }
  const chunks = [];
  let total = 0;
  const digest = createHash('sha256');
  const decoder = new StringDecoder('utf8');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(65536);
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      const slice = buf.subarray(0, bytesRead);
      if (bytesRead > 0) digest.update(slice);
      const chunk = bytesRead > 0 ? decoder.write(slice) : decoder.end();
      // StringDecoder keeps UTF-8 sequences intact; page by code point, not UTF-16 code unit.
      const points = Array.from(chunk);
      const start = Math.max(0, offset - total);
      const end = allItems ? points.length : Math.min(points.length, offset + length - total);
      if (end > start) chunks.push(points.slice(start, end).join(''));
      total += points.length;
      if (bytesRead === 0) break;
    }
  } finally {
    closeSync(fd);
  }
  const currentRevision = digest.digest('hex');
  if (contentRevision && currentRevision !== contentRevision) {
    throw new paging.PageError('知识文件内容已变化；请从开头重新读取', 'cursor_expired');
  }
  const content = chunks.join('');
  const nextOffset = allItems ? total : Math.min(total, offset + length);
  const more = nextOffset < total;
  return {
    file: `knowledge/${relative.replaceAll('\\', '/')}`,
    content,
    offset,
    next_offset: more ? nextOffset : null,
    total_length: total,
    has_more: more,
    content_revision: currentRevision,
  };
}

export function knowledge(projectId, {
  limit = 50, cursor = null, allItems = false, query = '', previewChars = 0,
} = {}) {
  const q = String(query || '').toLowerCase();
  const pool = knowledgeIndex(projectId).filter((row) => row.file.toLowerCase().includes(q));
  const { selected: rows, page } = paging.select(pool, {
    contentRevision: paging.revision(pool),
    query: { project: projectId, query },
    limit,
    cursor,
    allItems,
  });
  if (previewChars) {
    for (const row of rows) {
      if (row.text) {
        const res = readKnowledge(projectId, row.file, { length: previewChars, contentRevision: row.content_revision });
        row.content = res.content;
        row.truncated = res.has_more;
        row.content_loaded = true;
      }
    }
  }
  return { knowledge: rows, page };
}

const ROUTE_TOKEN_RE = /(https?:\/\/[^\s)`"'>]+|#\/[A-Za-z0-9_./?-]+|(?:^|[\s:`"'(])(\/[A-Za-z0-9_./#?-]+))/;
const ROLE_ROUTE_HINTS = [
  ['create_product', /(?:create_product|商品管理|新增商品|发布商品|创建商品|\bproducts?\b)/i],
  ['create_order', /(?:create_order|下单|商城前台|购物车|结算|订单创建|\bcheckout\b|\bcart\b|\bstorefront\b)/i],
  ['order_page', /(?:order_page|订单管理|订单列表|我的订单|\borders\b)/i],
];

function extractRoutesFromKnowledgeRows(rows) {
  const routes = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const content = typeof row?.content === 'string' ? row.content : '';
    if (!content) continue;
    if (String(row.file || '').toLowerCase().endsWith('.json')) {
      try {
        const parsed = JSON.parse(content);
        const map = isRecord(parsed?.routes) ? parsed.routes : (isRecord(parsed?.entries) ? parsed.entries : null);
        if (map) {
          for (const [k, v] of Object.entries(map)) {
            if (typeof v === 'string' && v.trim() && !routes[k]) routes[k] = v.trim();
          }
        }
      } catch {
        // Ignore malformed JSON preview chunks.
      }
    }
    for (const line of content.split(/\r?\n/)) {
      const match = ROUTE_TOKEN_RE.exec(line);
      const token = (match?.[2] || match?.[1] || '').trim();
      if (!token) continue;
      for (const [role, pattern] of ROLE_ROUTE_HINTS) {
        if (!routes[role] && pattern.test(line)) {
          routes[role] = token;
        }
      }
    }
  }
  return routes;
}

function extractEndpointsFromConfig(config) {
  const endpoints = {};
  const candidates = [
    String(config?.base_url || '').trim(),
    ...(Array.isArray(config?.allowed_origins) ? config.allowed_origins.map((u) => String(u || '').trim()) : []),
  ].filter(Boolean);
  for (const env of Array.isArray(config?.environments) ? config.environments : []) {
    if (!isRecord(env) || !env.base_url) continue;
    const url = String(env.base_url).trim();
    const label = `${String(env.id || '')} ${String(env.name || '')} ${url}`;
    if (!endpoints.admin && /(?:admin|merchant|manage|portal|console|后台|商家)/i.test(label)) {
      endpoints.admin = url;
    }
    if (!endpoints.storefront && /(?:shop|store|mall|front|h5|buyer|商城|前台)/i.test(label)) {
      endpoints.storefront = url;
    }
  }
  for (const url of candidates) {
    if (!endpoints.admin && /(?:admin|merchant|manage|portal|console)/i.test(url)) {
      endpoints.admin = url;
    }
    if (!endpoints.storefront && /(?:shop|store|mall|front|buyer)/i.test(url)) {
      endpoints.storefront = url;
    }
  }
  return endpoints;
}

function readPrdTextIfAvailable(prdPath) {
  if (!prdPath || typeof prdPath !== 'string' || !prdPath.trim()) return null;
  const clean = prdPath.trim();
  if (!['.md', '.markdown', '.txt', '.json'].some((ext) => clean.toLowerCase().endsWith(ext))) return null;
  try {
    if (statSync(clean, { throwIfNoEntry: false })?.isFile()) {
      return readFileSync(clean, 'utf8').replace(/^\uFEFF/, '');
    }
  } catch {
    // Ignore unreadable optional PRD path in read-only context lookup.
  }
  return null;
}

export function context(projectId, {
  limit = 50,
  cursor = null,
  knowledgeLimit = 5,
  knowledgeCursor = null,
  allItems = false,
  prompt = '',
  prdPath = null,
  targetUrl = '',
} = {}) {
  const { meta, config, auth, pool } = withProjectLock(projectId, () => ({
    meta: projects.meta(projectId),
    config: projects.config(projectId),
    auth: projects.auth(projectId),
    pool: projects.cases(projectId),
  }));
  const login = pool.find((item) => item.id === auth.ui_case) ?? null;
  const wanted = new Set();
  for (const item of pool) {
    for (const name of secrets.references(item)) wanted.add(name);
  }
  const missing = [...wanted].sort().filter((name) => secrets.getSecret(name) === null);
  const saved = sessions.summary(projectId);

  const inferredScope = pageScope.inferTargetScope({ prompt, targetUrl });
  const scopedExisting = pageScope.selectScopedExistingCases(pool, { prompt, targetUrl, auth });
  const hasExplicitScope = Boolean(String(targetUrl || '').trim() || String(prompt || '').trim());
  const effectivePool = (hasExplicitScope && !allItems)
    ? [...scopedExisting.login_cases, ...scopedExisting.matched_page_cases]
    : pool;
  const caseResult = casePage(projectId, effectivePool, { limit, cursor, allItems });

  const targetScope = {
    mode: inferredScope.mode,
    target_route: inferredScope.target_route,
    module_hint: inferredScope.module_hint,
    scope_fence_rule: inferredScope.scope_fence_rule,
    shared_login_cases: scopedExisting.login_cases.map(caseSummary),
    matched_page_cases: scopedExisting.matched_page_cases.map(caseSummary),
    matched_page_cases_count: scopedExisting.matched_page_cases.length,
    total_project_cases: scopedExisting.total_project_cases,
    omitted_unrelated_cases: scopedExisting.omitted_unrelated_cases,
  };

  const knowledgeResult = knowledge(projectId, {
    limit: knowledgeLimit,
    cursor: knowledgeCursor,
    allItems,
    previewChars: CONTEXT_PREVIEW_CHARS,
  });
  const steps = missing.length ? [`先补齐凭据：${missing.map((n) => `autoskill secret set ${n}`).join('；')}`] : [];
  steps.push(`回放已有用例：autoskill run ${projectId}；用 cases 和 knowledge 分页读取详细资料`);
  if (!login) {
    steps.unshift('尚未定义登录用例；需要登录时先 record start --as-login，使用 check 验证后保存');
  }
  const knownRoutes = extractRoutesFromKnowledgeRows(knowledgeResult.knowledge);
  const endpoints = extractEndpointsFromConfig(config);
  const targetPage = dependencyGraph.inferTargetPageRole(prompt, meta);
  const dagPlan = dependencyGraph.buildBoundedDag({
    targetPage,
    prompt,
    knowledge: { routes: knownRoutes },
    endpoints,
    prdPath,
  });
  const prdContent = readPrdTextIfAvailable(prdPath);
  const reportTrack = {
    ...inPageAsserter.selectReportTrack({ prdPath, prdContent }),
    extracted_formulas: prdContent ? dependencyGraph.extractPrdFormulas(prdContent) : [],
  };
  return {
    project: {
      id: projectId,
      name: meta.name || projectId,
      category: meta.category ?? '',
      base_url: config.base_url ?? '',
      start_url: meta.start_url || config.base_url || '',
      allowed_origins: config.allowed_origins ?? [],
    },
    login: {
      ui_case: auth.ui_case ?? null,
      api_case: auth.api_case ?? null,
      title: login ? login.title : null,
      saved_session: saved.saved,
      saved_at: saved.saved_at,
      note: login ? '优先复用已有登录；人工认证后保留原会话继续' : '尚未定义登录方式',
    },
    target_scope: targetScope,
    missing_secrets: missing,
    cases: caseResult.cases,
    knowledge: knowledgeResult.knowledge,
    dag_plan: dagPlan,
    report_track: reportTrack,
    next_steps: steps,
    page: { cases: caseResult.page, knowledge: knowledgeResult.page },
  };
}

function urlOriginAndSite(value) {
  const raw = String(value ?? '').trim();
  if (!raw || /\s/.test(raw)) return ['', ''];
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    try {
      const parsed = new URL(raw);
      if (!parsed.host) return ['', ''];
      const netloc = parsed.host.toLowerCase();
      return [`${parsed.protocol.toLowerCase()}//${netloc}`, netloc.replace(/^www\./, '')];
    } catch {
      return ['', ''];
    }
  }
  if (!raw.includes('://') && (raw.includes('.') || raw.includes(':') || raw.includes('/'))) {
    try {
      const parsed = new URL(`https://${raw}`);
      if (parsed.host) return ['', parsed.host.toLowerCase().replace(/^www\./, '')];
    } catch {
      return ['', ''];
    }
  }
  return ['', ''];
}

function projectUrls(project) {
  const urls = [String(project.base_url ?? ''), String(project.start_url ?? '')];
  for (const env of project.environments ?? []) {
    if (isRecord(env) && env.base_url) urls.push(String(env.base_url));
  }
  return urls.filter((item) => item.trim());
}

function matchProject(query, allProjects) {
  const active = allProjects.filter((p) => !p.broken);
  if (!query) return [null, null];
  for (const p of active) {
    if (p.id === query) return [p.id, 'id'];
  }
  const [queryOrigin, querySite] = urlOriginAndSite(query);
  if (queryOrigin || querySite) {
    if (queryOrigin) {
      for (const p of active) {
        const origins = new Set(projectUrls(p).map((u) => urlOriginAndSite(u)[0]).filter(Boolean));
        if (origins.has(queryOrigin)) return [p.id, 'url'];
      }
    }
    if (querySite) {
      for (const p of active) {
        const sites = new Set(projectUrls(p).map((u) => urlOriginAndSite(u)[1]).filter(Boolean));
        if (sites.has(querySite)) return [p.id, 'url'];
      }
    }
  }
  const folded = query.toLowerCase();
  for (const p of active) {
    if (String(p.name ?? '').trim().toLowerCase() === folded) return [p.id, 'name'];
  }
  return [null, null];
}

export function resolveContext(projectOrUrl, {
  limit = 50,
  cursor = null,
  knowledgeLimit = 10,
  knowledgeCursor = null,
  allItems = false,
  prompt = '',
  prdPath = null,
  targetUrl = '',
} = {}) {
  const query = String(projectOrUrl ?? '').trim();
  const allProjects = projects.list_all();
  const [matchedId, matchedBy] = matchProject(query, allProjects);
  if (matchedId !== null) {
    const resolvedTargetUrl = targetUrl || (matchedBy === 'url' ? query : '');
    return {
      ...context(matchedId, {
        limit,
        cursor,
        knowledgeLimit,
        knowledgeCursor,
        allItems,
        prompt,
        prdPath,
        targetUrl: resolvedTargetUrl,
      }),
      matched: true,
      matched_by: matchedBy,
    };
  }
  const [queryOrigin, querySite] = urlOriginAndSite(query);
  if (!(queryOrigin || querySite)) {
    throw new Error(`项目 ${projectOrUrl} 不存在`);
  }
  return {
    matched: false,
    query: projectOrUrl,
    projects: allProjects.filter((p) => !p.broken).map((p) => ({
      id: p.id,
      name: p.name ?? p.id,
      base_url: p.base_url ?? '',
      start_url: p.start_url ?? '',
    })),
    next_steps: ['未匹配到已有项目；用 autoskill project create --name <名称> --url <地址> 创建后继续'],
  };
}

export { getCase as case };
export const read_knowledge = readKnowledge;
export const resolve_context = resolveContext;
