// Same-origin BFS/priority frontier queue with depth limits, page budgets, and dynamic-route caps.
import { extractRoutePatternInfo, isVerticalSubRoute } from '../page-scope.mts';

export type FrontierStrategy = 'bfs' | 'priority';
export type FrontierScopeMode = 'same_origin' | 'vertical';

export interface FrontierOptions {
  origin?: string;
  entryUrl?: string;
  maxDepth?: number;
  maxPages?: number;
  maxDynamicPerPattern?: number;
  strategy?: FrontierStrategy;
  scopeMode?: FrontierScopeMode;
  collapsePagination?: boolean;
}

export interface FrontierSkippedCounts {
  invalidUrl: number;
  external: number;
  outOfScope: number;
  depthLimit: number;
  duplicateUrl: number;
  duplicateFingerprint: number;
  dynamicCap: number;
  budgetExceeded: number;
}

export interface FrontierEntryInput {
  url?: unknown;
  depth?: number;
  priority?: number;
  parentUrl?: string;
  parentFingerprint?: unknown;
  trigger?: unknown;
  metadata?: Record<string, unknown>;
}

export interface FrontierEntry {
  seq: number;
  url: string;
  routePattern: string;
  isDynamic: boolean;
  depth: number;
  priority: number;
  parentUrl: string;
  parentFingerprint: string;
  trigger: unknown;
  metadata: Record<string, unknown>;
}

export interface EnqueueResult {
  accepted: boolean;
  reason?: string;
  routePattern?: string;
  entry?: FrontierEntry;
}

export interface MarkVisitedInput {
  url?: string;
  trigger?: unknown;
  parentFingerprint?: unknown;
  fingerprint?: unknown;
  routePattern?: string;
  isDynamic?: boolean;
}

export interface MarkVisitedResult {
  novel: boolean;
  duplicate: boolean;
  visitedCount: number;
  routePattern?: string;
}

export interface FrontierJSON {
  origin?: string;
  entryUrl?: string;
  maxDepth?: number;
  maxPages?: number;
  maxDynamicPerPattern?: number;
  strategy?: FrontierStrategy;
  scopeMode?: FrontierScopeMode;
  queue?: FrontierEntry[];
  visitedUrls?: string[];
  visitedFingerprints?: string[];
  patternCounts?: Record<string, number>;
  visitedCount?: number;
  seq?: number;
  skipped?: Partial<FrontierSkippedCounts>;
}

const PAGINATION_PARAM_RE = /^(?:page|pagenum|pageno|page_num|page_no|pageindex|page_index|current|currentpage|current_page|p|offset|cursor)$/i;

function canonicalizeUrl(rawUrl: unknown, baseOrigin = '', collapsePagination = false): string {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const parsed = baseOrigin ? new URL(text, baseOrigin) : new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : parsed.pathname;
    const hash = parsed.hash.startsWith('#/') ? parsed.hash : '';
    const rawParams = [...parsed.searchParams.entries()];
    const filtered = collapsePagination
      ? rawParams.filter(([key]) => !PAGINATION_PARAM_RE.test(key))
      : rawParams;
    const params = filtered.sort(([a], [b]) => a.localeCompare(b));
    const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
    return `${parsed.origin.toLowerCase()}${pathname}${query}${hash}`;
  } catch {
    return '';
  }
}

function normalizeTriggerKey(trigger: unknown): string {
  if (trigger === null || trigger === undefined) return '';
  if (typeof trigger === 'string') return trigger.trim();
  if (typeof trigger === 'object') {
    const rec = trigger as Record<string, unknown>;
    const raw = String(rec.selector ?? rec.label ?? rec.name ?? rec.id ?? rec.kind ?? '').trim();
    return raw;
  }
  return String(trigger).trim();
}

function frontierEntryKey(canonicalUrl: string, trigger: unknown = null, parentFingerprint: unknown = ''): string {
  const trig = normalizeTriggerKey(trigger);
  if (!trig) return canonicalUrl;
  const parentFp = String(parentFingerprint || '').trim();
  return parentFp ? `${canonicalUrl}@@${parentFp}@@${trig}` : `${canonicalUrl}@@${trig}`;
}

function compareEntries(left: FrontierEntry, right: FrontierEntry, strategy: FrontierStrategy): number {
  if (strategy === 'priority' && left.priority !== right.priority) {
    return right.priority - left.priority;
  }
  if (left.depth !== right.depth) return left.depth - right.depth;
  return left.seq - right.seq;
}

export class ExplorationFrontier {
  origin: string;
  entryUrl: string;
  maxDepth: number;
  maxPages: number;
  maxDynamicPerPattern: number;
  strategy: FrontierStrategy;
  scopeMode: FrontierScopeMode;
  collapsePagination: boolean;
  queue: FrontierEntry[];
  queuedUrls: Set<string>;
  visitedUrls: Set<string>;
  visitedFingerprints: Set<string>;
  patternCounts: Map<string, number>;
  visitedCount: number;
  seq: number;
  skipped: FrontierSkippedCounts;

  constructor(options: FrontierOptions = {}) {
    this.collapsePagination = Boolean(options.collapsePagination);
    this.origin = options.origin ? new URL(options.origin).origin.toLowerCase() : '';
    this.entryUrl = options.entryUrl ? canonicalizeUrl(options.entryUrl, this.origin, this.collapsePagination) : '';
    if (!this.origin && this.entryUrl) {
      this.origin = new URL(this.entryUrl).origin.toLowerCase();
    }
    this.maxDepth = options.maxDepth !== undefined && Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : 4;
    this.maxPages = options.maxPages !== undefined && Number.isInteger(options.maxPages) && options.maxPages > 0
      ? options.maxPages
      : 50;
    this.maxDynamicPerPattern = options.maxDynamicPerPattern !== undefined
      && Number.isInteger(options.maxDynamicPerPattern)
      && options.maxDynamicPerPattern > 0
      ? options.maxDynamicPerPattern
      : 3;
    this.strategy = options.strategy === 'bfs' ? 'bfs' : 'priority';
    this.scopeMode = options.scopeMode === 'vertical' ? 'vertical' : 'same_origin';

    this.queue = [];
    this.queuedUrls = new Set();
    this.visitedUrls = new Set();
    this.visitedFingerprints = new Set();
    this.patternCounts = new Map();
    this.visitedCount = 0;
    this.seq = 0;
    this.skipped = {
      invalidUrl: 0,
      external: 0,
      outOfScope: 0,
      depthLimit: 0,
      duplicateUrl: 0,
      duplicateFingerprint: 0,
      dynamicCap: 0,
      budgetExceeded: 0,
    };
  }

  enqueue(input: string | FrontierEntryInput | null | undefined): EnqueueResult {
    const raw: FrontierEntryInput = typeof input === 'string' ? { url: input } : (input || {});
    const url = canonicalizeUrl(raw.url, this.origin, this.collapsePagination);
    if (!url) {
      this.skipped.invalidUrl += 1;
      return { accepted: false, reason: 'invalid_url' };
    }

    const parsedOrigin = new URL(url).origin.toLowerCase();
    if (!this.origin) this.origin = parsedOrigin;
    if (parsedOrigin !== this.origin) {
      this.skipped.external += 1;
      return { accepted: false, reason: 'external_origin' };
    }

    if (this.scopeMode === 'vertical' && this.entryUrl && !isVerticalSubRoute(this.entryUrl, url)) {
      this.skipped.outOfScope += 1;
      return { accepted: false, reason: 'out_of_scope' };
    }

    const depth = raw.depth !== undefined && Number.isInteger(raw.depth) && raw.depth >= 0 ? raw.depth : 0;
    if (depth > this.maxDepth) {
      this.skipped.depthLimit += 1;
      return { accepted: false, reason: 'depth_limit' };
    }

    const parentFingerprint = String(raw.parentFingerprint || '').trim();
    const key = frontierEntryKey(url, raw.trigger, parentFingerprint);
    if (this.visitedUrls.has(key) || this.queuedUrls.has(key)) {
      this.skipped.duplicateUrl += 1;
      return { accepted: false, reason: 'duplicate_url' };
    }

    const routeInfo = extractRoutePatternInfo(url);
    const routePattern = routeInfo.pattern || '/';
    if (routeInfo.isDynamic && (this.patternCounts.get(routePattern) || 0) >= this.maxDynamicPerPattern) {
      this.skipped.dynamicCap += 1;
      return { accepted: false, reason: 'dynamic_route_cap', routePattern };
    }

    this.seq += 1;
    const entry: FrontierEntry = {
      seq: this.seq,
      url,
      routePattern,
      isDynamic: routeInfo.isDynamic,
      depth,
      priority: raw.priority !== undefined && Number.isFinite(raw.priority) ? raw.priority : 0,
      parentUrl: raw.parentUrl ? canonicalizeUrl(raw.parentUrl, this.origin, this.collapsePagination) : '',
      parentFingerprint,
      trigger: raw.trigger || null,
      metadata: raw.metadata || {},
    };

    this.queuedUrls.add(key);
    this.queue.push(entry);
    return { accepted: true, entry };
  }

  dequeue(): FrontierEntry | null {
    if (this.isBudgetExhausted()) {
      if (this.queue.length > 0) this.skipped.budgetExceeded += 1;
      return null;
    }

    while (this.queue.length > 0) {
      let bestIndex = 0;
      for (let i = 1; i < this.queue.length; i += 1) {
        const candidate = this.queue[i];
        const currentBest = this.queue[bestIndex];
        if (candidate && currentBest && compareEntries(candidate, currentBest, this.strategy) < 0) {
          bestIndex = i;
        }
      }
      const [entry] = this.queue.splice(bestIndex, 1);
      if (!entry) break;
      const key = frontierEntryKey(entry.url, entry.trigger, entry.parentFingerprint);
      this.queuedUrls.delete(key);

      if (this.visitedUrls.has(key)) {
        this.skipped.duplicateUrl += 1;
        continue;
      }
      if (entry.isDynamic && (this.patternCounts.get(entry.routePattern) || 0) >= this.maxDynamicPerPattern) {
        this.skipped.dynamicCap += 1;
        continue;
      }
      return entry;
    }

    return null;
  }

  markVisited({ url = '', trigger = null, parentFingerprint = '', fingerprint = '', routePattern = '', isDynamic }: MarkVisitedInput = {}): MarkVisitedResult {
    const normalizedUrl = url ? canonicalizeUrl(url, this.origin, this.collapsePagination) : '';
    if (normalizedUrl) {
      const key = frontierEntryKey(normalizedUrl, trigger, parentFingerprint);
      this.visitedUrls.add(key);
      this.queuedUrls.delete(key);
    }

    const fp = String(fingerprint || '').trim();
    if (fp && this.visitedFingerprints.has(fp)) {
      this.skipped.duplicateFingerprint += 1;
      return { novel: false, duplicate: true, visitedCount: this.visitedCount };
    }

    if (fp) this.visitedFingerprints.add(fp);
    this.visitedCount += 1;

    const info = normalizedUrl ? extractRoutePatternInfo(normalizedUrl) : { pattern: routePattern, isDynamic: Boolean(isDynamic) };
    const pattern = routePattern || info.pattern || '/';
    const dynamicFlag = typeof isDynamic === 'boolean' ? isDynamic : info.isDynamic;
    if (dynamicFlag && pattern) {
      this.patternCounts.set(pattern, (this.patternCounts.get(pattern) || 0) + 1);
    }

    return { novel: true, duplicate: false, visitedCount: this.visitedCount, routePattern: pattern };
  }

  hasVisitedUrl(url: unknown, trigger: unknown = null, parentFingerprint: unknown = ''): boolean {
    const normalized = canonicalizeUrl(url, this.origin, this.collapsePagination);
    if (!normalized) return false;
    return this.visitedUrls.has(frontierEntryKey(normalized, trigger, parentFingerprint));
  }

  isBudgetExhausted(): boolean {
    return this.visitedCount >= this.maxPages;
  }

  size(): number {
    return this.queue.length;
  }

  isEmpty(): boolean {
    return this.queue.length === 0;
  }

  getStats(): {
    origin: string;
    strategy: FrontierStrategy;
    scopeMode: FrontierScopeMode;
    queued: number;
    visitedCount: number;
    visitedUrls: number;
    visitedFingerprints: number;
    maxDepth: number;
    maxPages: number;
    maxDynamicPerPattern: number;
    patternCounts: Record<string, number>;
    skipped: FrontierSkippedCounts;
  } {
    return {
      origin: this.origin,
      strategy: this.strategy,
      scopeMode: this.scopeMode,
      queued: this.queue.length,
      visitedCount: this.visitedCount,
      visitedUrls: this.visitedUrls.size,
      visitedFingerprints: this.visitedFingerprints.size,
      maxDepth: this.maxDepth,
      maxPages: this.maxPages,
      maxDynamicPerPattern: this.maxDynamicPerPattern,
      patternCounts: Object.fromEntries(this.patternCounts.entries()),
      skipped: { ...this.skipped },
    };
  }

  toJSON(): Required<FrontierJSON> {
    return {
      origin: this.origin,
      entryUrl: this.entryUrl,
      maxDepth: this.maxDepth,
      maxPages: this.maxPages,
      maxDynamicPerPattern: this.maxDynamicPerPattern,
      strategy: this.strategy,
      scopeMode: this.scopeMode,
      queue: this.queue.map((entry) => ({ ...entry })),
      visitedUrls: [...this.visitedUrls],
      visitedFingerprints: [...this.visitedFingerprints],
      patternCounts: Object.fromEntries(this.patternCounts.entries()),
      visitedCount: this.visitedCount,
      seq: this.seq,
      skipped: { ...this.skipped },
    };
  }

}
