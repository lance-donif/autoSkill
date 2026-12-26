// Target page scope inference, vertical sub-route fencing, and scoped regression case selection for thousand-page apps.
import { detectCoverageMode, normalizeCoverageMode } from './testing/workflow-gate.mts';

export const SCOPE_MODE = 'single_page_deep_dive';
export const FULL_COVERAGE_SCOPE_MODE = 'full_coverage';

export const SCOPE_FENCE_RULE = '仅深挖本次新增/修改的目标功能页面及其纵向子流程（弹窗/配置页/详情页/发布流转），复用项目共享登录态，严禁横向点击全局导航栏漫游其他无关功能页面';
export const FULL_COVERAGE_FENCE_RULE = '全量覆盖模式：须按 entry_ledger 逐批巡航所有未扫同源路由与导航入口，并只读展开弹窗/抽屉/Tab 抓取深层控件；严禁仅测首页或单一模块后提前收工';

export function resolveScopeFenceRule(coverageMode: unknown): string {
  return String(coverageMode || '').trim() === FULL_COVERAGE_SCOPE_MODE
    ? FULL_COVERAGE_FENCE_RULE
    : SCOPE_FENCE_RULE;
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s)`"'>，。；！？]+/i;
const HASH_ROUTE_IN_TEXT_RE = /#\/[A-Za-z][A-Za-z0-9_./?-]*/;
const PATH_ROUTE_IN_TEXT_RE = /(?:^|[\s:`"'（(])(\/[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_.-]+)*)/;

const CONTAINER_SEGMENTS = new Set([
  'app',
  'apps',
  'console',
  'portal',
  'admin',
  'manage',
  'web',
  'ui',
  'v1',
  'v2',
  'v3',
  'page',
  'pages',
  'view',
  'views',
]);

const COLLECTION_LEAF_SEGMENTS = new Set([
  'index',
  'list',
  'overview',
  'home',
  'main',
]);

const DOWNSTREAM_ACTIONS = new Set([
  'config',
  'configure',
  'configuration',
  'edit',
  'editor',
  'detail',
  'details',
  'publish',
  'release',
  'preview',
  'wizard',
  'step',
  'steps',
  'create',
  'new',
  'add',
  'setup',
  'debug',
  'version',
  'versions',
]);

const DOWNSTREAM_STEP_RE = /^(?:step|wizard)[-_]?\d+$/i;
const ENTITY_ID_SEGMENT_RE = /^(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[a-z]{1,6}_[a-z0-9]{4,})$/i;
const DYNAMIC_DATE_SEGMENT_RE = /^\d{4}-\d{2}-\d{2}$/;
const DYNAMIC_HEX_SEGMENT_RE = /^(?:[0-9a-f]{24,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{16,})$/i;
const DYNAMIC_DASH_ID_RE = /^(?!step-|wizard-)[a-z]{2,8}-\d{3,}$/i;
const ENTITY_PARAM_KEY_RE = /^(?:id|[a-z0-9_]*?(?:_id|Id))$/;

const GENERIC_KEYWORDS = new Set([
  '测试',
  '用例',
  '页面',
  '功能',
  '模块',
  '系统',
  '管理',
  '列表',
  '新建',
  '新增',
  '修改',
  '编辑',
  '删除',
  '详情',
  '配置',
  '设置',
  '查看',
  '查询',
  '搜索',
  '保存',
  '提交',
  '发布',
  '验证',
  '校验',
  '正常',
  '异常',
  '回归',
  '本次',
  '迭代',
  '深挖',
  '开发',
  '优化',
  '重构',
  '平台',
  '中心',
  'test',
  'tests',
  'testing',
  'case',
  'cases',
  'page',
  'pages',
  'module',
  'modules',
  'feature',
  'features',
  'system',
  'manage',
  'management',
  'list',
  'create',
  'new',
  'add',
  'update',
  'edit',
  'delete',
  'detail',
  'details',
  'config',
  'settings',
  'view',
  'search',
  'save',
  'submit',
  'publish',
  'verify',
  'check',
]);

export interface ScopeUrlInfo {
  origin: string;
  route: string;
  baseRoute: string;
  segments: string[];
  featureSegment: string;
  params: URLSearchParams;
}

export interface RoutePatternInfo {
  origin: string;
  route: string;
  pattern: string;
  isDynamic: boolean;
  dynamicCount: number;
  segments: string[];
  queryKeys: string[];
}

export interface TargetScope {
  mode: string;
  target_route: string;
  module_hint: string;
  scope_fence_rule: string;
}

interface ScopedCaseLike {
  id?: unknown;
  module?: unknown;
  title?: unknown;
  start_url?: unknown;
  requirement_ids?: unknown;
  extensions?: {
    automation?: {
      start_url?: unknown;
      request?: {
        path?: unknown;
      };
    };
  };
}

function cleanRoutePath(rawPath: unknown): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const collapsed = withSlash.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.replace(/\/+$/, '');
  }
  return collapsed;
}

function appendQueryParams(target: URLSearchParams, queryText: string): void {
  if (!queryText) return;
  const params = new URLSearchParams(queryText);
  for (const [key, value] of params.entries()) {
    if (key && String(value).trim()) target.set(key, String(value).trim());
  }
}

export function parseScopeUrl(rawUrlOrRoute: unknown): ScopeUrlInfo {
  const raw = String(rawUrlOrRoute || '').trim();
  const params = new URLSearchParams();
  if (!raw) {
    return { origin: '', route: '', baseRoute: '', segments: [], featureSegment: '', params };
  }

  let origin = '';
  let routePart = '';

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      origin = parsed.origin.toLowerCase();
      appendQueryParams(params, parsed.search.slice(1));
      if (parsed.hash?.startsWith('#/')) {
        const hashBody = parsed.hash.slice(1);
        const qIdx = hashBody.indexOf('?');
        routePart = qIdx === -1 ? hashBody : hashBody.slice(0, qIdx);
        if (qIdx !== -1) appendQueryParams(params, hashBody.slice(qIdx + 1));
      } else {
        routePart = parsed.pathname || '/';
      }
    } catch {
      routePart = raw.split('?')[0] ?? '';
    }
  } else {
    let body = raw;
    if (body.startsWith('/#/')) body = body.slice(2);
    else if (body.startsWith('#/')) body = body.slice(1);
    else if (body.startsWith('#')) body = body.slice(1);
    const hashIdx = body.indexOf('#/');
    if (hashIdx !== -1) {
      const beforeHash = body.slice(0, hashIdx);
      const qBefore = beforeHash.indexOf('?');
      if (qBefore !== -1) appendQueryParams(params, beforeHash.slice(qBefore + 1));
      body = body.slice(hashIdx + 1);
    }
    const qIdx = body.indexOf('?');
    routePart = qIdx === -1 ? body : body.slice(0, qIdx);
    if (qIdx !== -1) appendQueryParams(params, body.slice(qIdx + 1));
  }

  const route = cleanRoutePath(routePart);
  const segments = route ? route.split('/').filter(Boolean) : [];
  let baseSegments = [...segments];
  const lastSeg = baseSegments.at(-1);
  if (baseSegments.length >= 2 && lastSeg && COLLECTION_LEAF_SEGMENTS.has(lastSeg.toLowerCase())) {
    baseSegments = baseSegments.slice(0, -1);
  }
  const baseRoute = baseSegments.length ? `/${baseSegments.join('/')}` : route;
  const featureSegment = pickFeatureSegment(baseSegments);

  return { origin, route, baseRoute, segments, featureSegment, params };
}

export function normalizeRoute(rawUrlOrRoute: unknown): string {
  return parseScopeUrl(rawUrlOrRoute).route;
}

export function isDynamicRouteSegment(segment: unknown): boolean {
  const token = String(segment || '').trim();
  if (!token) return false;
  if (DYNAMIC_DATE_SEGMENT_RE.test(token)) return true;
  if (ENTITY_ID_SEGMENT_RE.test(token)) return true;
  if (DYNAMIC_HEX_SEGMENT_RE.test(token)) return true;
  return DYNAMIC_DASH_ID_RE.test(token);
}

function dynamicSegmentPlaceholder(segment: unknown): string {
  const token = String(segment || '').trim();
  if (DYNAMIC_DATE_SEGMENT_RE.test(token)) return ':date';
  return ':id';
}

export function extractRoutePatternInfo(
  rawUrlOrRoute: unknown,
  { includeQueryKeys = false }: { includeQueryKeys?: boolean } = {},
): RoutePatternInfo {
  const parsed = parseScopeUrl(rawUrlOrRoute);
  let dynamicCount = 0;
  const patternSegments = parsed.segments.map((seg) => {
    if (isDynamicRouteSegment(seg)) {
      dynamicCount += 1;
      return dynamicSegmentPlaceholder(seg);
    }
    return seg.toLowerCase();
  });
  const basePattern = patternSegments.length > 0 ? `/${patternSegments.join('/')}` : (parsed.route || '');
  const queryKeys = [...new Set(parsed.params.keys())].sort();
  const pattern = includeQueryKeys && queryKeys.length > 0 && basePattern
    ? `${basePattern}?${queryKeys.join('&')}`
    : basePattern;
  return {
    origin: parsed.origin,
    route: parsed.route,
    pattern,
    isDynamic: dynamicCount > 0,
    dynamicCount,
    segments: patternSegments,
    queryKeys,
  };
}

export function normalizeDynamicRoute(
  rawUrlOrRoute: unknown,
  options: { includeQueryKeys?: boolean } = {},
): string {
  return extractRoutePatternInfo(rawUrlOrRoute, options).pattern;
}

function singularize(word: unknown): string {
  const lower = String(word || '').toLowerCase();
  if (lower.length <= 3) return lower;
  if (lower.endsWith('ies') && lower.length > 4) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('ses') || lower.endsWith('xes') || lower.endsWith('zes')) return lower.slice(0, -2);
  if (lower.endsWith('s') && !lower.endsWith('ss') && !lower.endsWith('us') && !lower.endsWith('is')) {
    return lower.slice(0, -1);
  }
  return lower;
}

function isDownstreamActionToken(token: unknown): boolean {
  const lower = String(token || '').trim().toLowerCase().replace(/\.(?:html?|jsp|php|aspx?)$/i, '');
  if (!lower) return false;
  return DOWNSTREAM_ACTIONS.has(lower) || DOWNSTREAM_STEP_RE.test(lower);
}

function pickFeatureSegment(segments: string[]): string {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (!seg) continue;
    const lower = seg.toLowerCase();
    if (ENTITY_ID_SEGMENT_RE.test(seg)) continue;
    if (isDownstreamActionToken(lower)) continue;
    if (COLLECTION_LEAF_SEGMENTS.has(lower)) continue;
    if (i === 0 && segments.length > 1 && CONTAINER_SEGMENTS.has(lower)) continue;
    return seg;
  }
  return segments.at(-1) || '';
}

function extractRouteFromPrompt(prompt: unknown): string {
  const text = String(prompt || '');
  if (!text) return '';
  const urlMatch = URL_IN_TEXT_RE.exec(text);
  if (urlMatch) {
    const parsed = parseScopeUrl(urlMatch[0]);
    if (parsed.route && parsed.route !== '/') return parsed.route;
  }
  const hashMatch = HASH_ROUTE_IN_TEXT_RE.exec(text);
  if (hashMatch) {
    const parsed = parseScopeUrl(hashMatch[0]);
    if (parsed.route && parsed.route !== '/') return parsed.route;
  }
  const pathMatch = PATH_ROUTE_IN_TEXT_RE.exec(text);
  if (pathMatch?.[1]) {
    const parsed = parseScopeUrl(pathMatch[1]);
    if (parsed.route && parsed.route !== '/') return parsed.route;
  }
  return '';
}

function extractModuleHintFromPrompt(prompt: unknown): string {
  const stripped = String(prompt || '')
    .replace(URL_IN_TEXT_RE, ' ')
    .replace(HASH_ROUTE_IN_TEXT_RE, ' ')
    .replace(PATH_ROUTE_IN_TEXT_RE, ' ')
    .trim();
  if (!stripped) return '';

  const bracketed = /[【「『“"']([^】」』”"'\s]{2,24})[】」』”"']/.exec(stripped);
  if (bracketed?.[1] && !GENERIC_KEYWORDS.has(bracketed[1].toLowerCase())) {
    return bracketed[1].trim();
  }

  const cleanedPrefix = stripped.replace(
    /^(?:本次迭代|本次|本期|仅|只|针对|请|帮我|帮忙)*(?:新增|新建|修改|优化|重构|测试|验证|回归|深挖)+\s*/,
    '',
  );

  const cjkModuleMatch = /([A-Za-z0-9_-]*[\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{1,18}?)(?:功能页面|功能模块|管理页面|列表页面|配置页面|详情页面|页面|模块|工作台)/.exec(
    cleanedPrefix,
  );
  if (cjkModuleMatch?.[1]) {
    const candidate = cjkModuleMatch[1]
      .replace(/^(?:新增|新建|修改|优化|重构|测试|验证|回归|深挖)+/, '')
      .trim();
    if (candidate.length >= 2 && !GENERIC_KEYWORDS.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  const engModuleMatch = /\b([A-Za-z][A-Za-z0-9_-]{2,24})\s+(?:page|module|feature|view|workspace|studio)\b/i.exec(
    cleanedPrefix,
  );
  if (engModuleMatch?.[1] && !GENERIC_KEYWORDS.has(engModuleMatch[1].toLowerCase())) {
    return engModuleMatch[1];
  }

  const tokens = extractDomainKeywords(cleanedPrefix);
  return tokens[0] || '';
}

function extractDomainKeywords(text: unknown): string[] {
  const clean = String(text || '')
    .replace(URL_IN_TEXT_RE, ' ')
    .replace(HASH_ROUTE_IN_TEXT_RE, ' ')
    .replace(PATH_ROUTE_IN_TEXT_RE, ' ');
  const results: string[] = [];
  const seen = new Set<string>();

  for (const match of clean.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,24}|[\u4e00-\u9fff]{2,16}[0-9]{0,6}/g)) {
    let token = match[0].trim();
    if (/[\u4e00-\u9fff]/.test(token)) {
      token = token
        .replace(/^(?:本次迭代|本次|本期|针对|新增|新建|修改|优化|重构|测试|验证|回归|深挖)+/, '')
        .replace(/(?:功能页面|功能模块|页面|模块|功能|测试|用例)(?:的.*)?$/, '');
      if (token.includes('的')) {
        const parts = token.split('的').filter(Boolean);
        token = parts[0] || '';
      }
    }
    const lower = token.toLowerCase();
    if (token.length < 2 || GENERIC_KEYWORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    results.push(token);
  }
  return results;
}

export function inferTargetScope(
  { prompt = '', targetUrl = '', coverageMode }: { prompt?: unknown; targetUrl?: unknown; coverageMode?: unknown } = {},
): TargetScope {
  const fromUrl = parseScopeUrl(targetUrl);
  const promptRoute = extractRouteFromPrompt(prompt);
  const targetRoute = (fromUrl.route && fromUrl.route !== '/')
    ? fromUrl.route
    : (promptRoute || fromUrl.route || '');

  const routeInfo = parseScopeUrl(targetRoute);
  const promptHint = extractModuleHintFromPrompt(prompt);
  const moduleHint = promptHint || routeInfo.featureSegment || '';
  const resolvedMode = coverageMode !== undefined && coverageMode !== null && String(coverageMode).trim() !== ''
    ? normalizeCoverageMode(coverageMode)
    : detectCoverageMode(String(prompt || ''));

  return {
    mode: resolvedMode === FULL_COVERAGE_SCOPE_MODE ? FULL_COVERAGE_SCOPE_MODE : SCOPE_MODE,
    target_route: targetRoute,
    module_hint: moduleHint,
    scope_fence_rule: resolveScopeFenceRule(resolvedMode),
  };
}

function hasEntityDrilldownParam(params: URLSearchParams): boolean {
  for (const [key, value] of params.entries()) {
    if (ENTITY_PARAM_KEY_RE.test(key) && String(value || '').trim()) {
      return true;
    }
  }
  return false;
}

function matchesStemWithDownstreamAction(entryFeature: string, candidateSegments: string[]): boolean {
  if (!entryFeature) return false;
  const featureLower = entryFeature.toLowerCase();
  const stem = singularize(featureLower);
  if (!stem || stem.length < 2) return false;

  let sawStem = false;
  let sawDownstream = false;

  for (const seg of candidateSegments) {
    const lower = seg.toLowerCase();
    if (lower === featureLower || lower === stem) {
      sawStem = true;
      continue;
    }
    if (isDownstreamActionToken(lower) || ENTITY_ID_SEGMENT_RE.test(seg)) {
      sawDownstream = true;
      continue;
    }
    for (const prefix of [featureLower, stem]) {
      if (lower.startsWith(`${prefix}-`) || lower.startsWith(`${prefix}_`)) {
        const rest = lower.slice(prefix.length + 1);
        if (isDownstreamActionToken(rest)) {
          sawStem = true;
          sawDownstream = true;
        }
      }
    }
  }

  return sawStem && sawDownstream;
}

function matchesEntityFeatureStem(entryFeature: string, candidateSegments: string[]): boolean {
  if (!entryFeature) return false;
  const featureLower = entryFeature.toLowerCase();
  const stem = singularize(featureLower);
  if (!stem || stem.length < 2) return false;
  return candidateSegments.some((seg) => {
    const lower = seg.toLowerCase();
    return lower === featureLower
      || lower === stem
      || lower.startsWith(`${featureLower}-`)
      || lower.startsWith(`${featureLower}_`)
      || lower.startsWith(`${stem}-`)
      || lower.startsWith(`${stem}_`);
  });
}

function sharesParentNamespace(entrySegments: string[], candSegments: string[]): boolean {
  if (entrySegments.length < 2 || candSegments.length < 2) return false;
  const entryParent = entrySegments.slice(0, -1).join('/').toLowerCase();
  const candPrefix = candSegments.slice(0, entrySegments.length - 1).join('/').toLowerCase();
  return Boolean(entryParent && entryParent === candPrefix);
}

export function isVerticalSubRoute(entryUrlOrRoute: unknown, candidateUrlOrRoute: unknown): boolean {
  const entry = parseScopeUrl(entryUrlOrRoute);
  const cand = parseScopeUrl(candidateUrlOrRoute);
  if (!entry.route || !cand.route) return false;
  if (entry.origin && cand.origin && entry.origin !== cand.origin) return false;
  if (entry.route === '/' || entry.route === '/index.html') {
    if (cand.route === '/' || cand.route === '/index.html') return true;
    return cand.segments.length > 0
      && cand.segments.every((seg) => isDownstreamActionToken(seg) || ENTITY_ID_SEGMENT_RE.test(seg));
  }

  // 1. Exact target route or direct nested sub-path under the target route (or its list-stripped base).
  if (cand.route === entry.route || cand.route.startsWith(`${entry.route}/`)) return true;
  if (entry.baseRoute && entry.baseRoute !== '/' && (
    cand.route === entry.baseRoute || cand.route.startsWith(`${entry.baseRoute}/`)
  )) {
    return true;
  }

  // 2. Entity-linked drill-down query parameters such as ?id=... or ?appId=...,
  //    gated on shared feature stem or parent namespace so unrelated modules do not leak in.
  if (hasEntityDrilldownParam(cand.params) && (
    matchesEntityFeatureStem(entry.featureSegment, cand.segments)
    || sharesParentNamespace(entry.segments, cand.segments)
  )) {
    return true;
  }

  // 3. Downstream vertical action routes sharing the feature stem or parent workspace namespace.
  if (matchesStemWithDownstreamAction(entry.featureSegment, cand.segments)) return true;

  if (sharesParentNamespace(entry.segments, cand.segments)) {
    const tail = cand.segments.slice(entry.segments.length - 1);
    if (tail.length > 0 && tail.every((seg) => isDownstreamActionToken(seg) || ENTITY_ID_SEGMENT_RE.test(seg))) {
      return true;
    }
  }

  if (cand.segments.length > 0 && cand.segments.every((seg) => isDownstreamActionToken(seg) || ENTITY_ID_SEGMENT_RE.test(seg))) {
    return true;
  }

  return false;
}

function extractCaseStartUrl(item: unknown): string {
  if (!item || typeof item !== 'object') return '';
  const rec = item as ScopedCaseLike;
  const auto = rec.extensions?.automation;
  if (typeof auto?.start_url === 'string' && auto.start_url.trim()) return auto.start_url.trim();
  if (typeof rec.start_url === 'string' && rec.start_url.trim()) return rec.start_url.trim();
  if (typeof auto?.request?.path === 'string' && auto.request.path.trim()) return auto.request.path.trim();
  return '';
}

function buildSearchTerms(scope: TargetScope, prompt: unknown): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const addTerm = (raw: unknown): void => {
    const val = String(raw || '').trim();
    const lower = val.toLowerCase();
    if (val.length < 2 || GENERIC_KEYWORDS.has(lower) || CONTAINER_SEGMENTS.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    terms.push(lower);
  };

  addTerm(scope.module_hint);
  const routeInfo = parseScopeUrl(scope.target_route);
  addTerm(routeInfo.featureSegment);
  const singular = singularize(routeInfo.featureSegment);
  if (singular.length >= 3) addTerm(singular);
  for (const kw of extractDomainKeywords(prompt)) {
    addTerm(kw);
  }
  return terms;
}

function matchesTermInText(term: string, textLower: string): boolean {
  if (!term || !textLower) return false;
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = /^[a-z0-9]/i.test(term) ? '(?:^|[^a-z0-9])' : '';
  const tail = /[a-z0-9]$/i.test(term) ? '(?:$|[^a-z0-9])' : '';
  if (lead || tail) {
    return new RegExp(`${lead}${escaped}${tail}`, 'i').test(textLower);
  }
  return textLower.includes(term);
}

export function selectScopedExistingCases<T = ScopedCaseLike>(
  allCases: T[] | null | undefined,
  { prompt = '', targetUrl = '', auth = {} }: { prompt?: unknown; targetUrl?: unknown; auth?: { ui_case?: unknown; api_case?: unknown } } = {},
): {
  login_cases: T[];
  matched_page_cases: T[];
  total_project_cases: number;
  omitted_unrelated_cases: number;
} {
  const pool = Array.isArray(allCases) ? allCases : [];
  const loginIdSet = new Set(
    [auth?.ui_case, auth?.api_case]
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );

  const loginCases: T[] = [];
  const remainingCases: T[] = [];
  for (const item of pool) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as ScopedCaseLike;
    if (loginIdSet.has(String(rec.id || '').trim())) {
      loginCases.push(item);
    } else {
      remainingCases.push(item);
    }
  }

  const scope = inferTargetScope({ prompt, targetUrl });
  const hasSpecificRoute = Boolean(scope.target_route && scope.target_route !== '/');
  const terms = buildSearchTerms(scope, prompt);

  if (!hasSpecificRoute && terms.length === 0) {
    return {
      login_cases: loginCases,
      matched_page_cases: [],
      total_project_cases: pool.length,
      omitted_unrelated_cases: Math.max(0, pool.length - loginCases.length),
    };
  }

  const hintLower = String(scope.module_hint || '').trim().toLowerCase();
  const matchedPageCases: T[] = [];

  for (const item of remainingCases) {
    const rec = item as ScopedCaseLike;
    const caseUrl = extractCaseStartUrl(item);
    const caseRoute = normalizeRoute(caseUrl);

    if (hasSpecificRoute && caseUrl) {
      if (caseRoute === scope.target_route || isVerticalSubRoute(scope.target_route, caseUrl)) {
        matchedPageCases.push(item);
        continue;
      }
      // If the case explicitly targets a different non-root page route, only match if its module explicitly matches module_hint.
      if (caseRoute && caseRoute !== '/') {
        const modLower = String(rec.module || '').trim().toLowerCase();
        if (hintLower && modLower && matchesTermInText(hintLower, modLower)) {
          matchedPageCases.push(item);
        }
        continue;
      }
    }

    const haystack = [
      rec.module || '',
      rec.title || '',
      ...(Array.isArray(rec.requirement_ids) ? rec.requirement_ids : []),
    ].join(' ').toLowerCase();

    if (terms.some((term) => matchesTermInText(term, haystack))) {
      matchedPageCases.push(item);
    }
  }

  return {
    login_cases: loginCases,
    matched_page_cases: matchedPageCases,
    total_project_cases: pool.length,
    omitted_unrelated_cases: Math.max(0, pool.length - loginCases.length - matchedPageCases.length),
  };
}
