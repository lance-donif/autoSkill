// Select observed business exchanges without changing their payloads or sending requests.
export const POLICY = 'business-traffic-v2';
export const BUSINESS_TYPES = new Set(['xhr', 'fetch', 'eventsource', 'websocket']);
export const RESOURCE_TYPES = new Set([
  'script', 'stylesheet', 'image', 'font', 'media', 'manifest', 'texttrack', 'prefetch', 'signedexchange',
]);
export const RESOURCE_DESTINATIONS = new Set([
  'script', 'style', 'image', 'font', 'audio', 'video', 'track', 'manifest', 'audioworklet', 'paintworklet', 'xslt',
]);
export const AUTH_PATH = /(?:^|\/)(?:login|signin|sign-in|auth|oauth2?|sso|session|token)(?:\/|[._-]|$)/i;

export interface HeaderItem {
  name?: string;
  value?: string;
}

export interface TrafficScope {
  policy: string;
  complete_network_log: boolean;
  observed_entries: number;
  retained_entries: number;
  excluded_entries: number;
  excluded_by_reason: Record<string, number>;
}

export interface TrafficEntry {
  url?: string;
  method?: string;
  status?: number;
  resource_type?: string;
  mime_type?: string;
  response_size?: number;
  pageref?: string;
  request_headers?: HeaderItem[] | Record<string, string>;
  response_headers?: HeaderItem[] | Record<string, string>;
  _resourceType?: string;
  _webSocketMessages?: unknown[];
  _cdp?: { request_id?: string | number | null; session_id?: string | null; [key: string]: unknown };
  _capture_reply_ids?: Array<string | number>;
  request?: {
    url?: string;
    method?: string;
    headers?: HeaderItem[] | Record<string, string>;
    [key: string]: unknown;
  };
  response?: {
    status?: number;
    bodySize?: number;
    redirectURL?: string;
    cookies?: unknown[];
    headers?: HeaderItem[] | Record<string, string>;
    content?: { mimeType?: string; text?: string; size?: number; [key: string]: unknown };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function splitUrlSafe(rawUrl: unknown): URL | null {
  try {
    return new URL(String(rawUrl || ''));
  } catch {
    return null;
  }
}

function knownTelemetry(parsed: URL | null): boolean {
  if (!parsed) return false;
  const path = parsed.pathname.replace(/\/+$/, '');
  if (['/cdn-cgi/rum', '/g/collect', '/j/collect', '/pagead/ping'].includes(path)) return true;
  const host = (parsed.hostname || '').toLowerCase();
  return path === '/collect' && /(?:^|\.)(?:analytics|telemetry)(?:\.|$)/.test(host);
}

export function headers(values: HeaderItem[] | Record<string, unknown> | null | undefined): Record<string, string> {
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) {
      out[String(k).toLowerCase()] = String(v);
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const item of values ?? []) {
    out[String(item.name ?? '').toLowerCase()] = String(item.value ?? '');
  }
  return out;
}

function isSourceMap(parsed: URL | null, response: TrafficEntry['response']): boolean {
  if (!parsed?.pathname.toLowerCase().endsWith('.map')) return false;
  try {
    const value: unknown = JSON.parse(response?.content?.text ?? '');
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return obj.version === 3 && Array.isArray(obj.sources) && Object.hasOwn(obj, 'mappings');
  } catch {
    return false;
  }
}

function entryUrl(entry: TrafficEntry | null | undefined): string {
  return entry?.request?.url ?? entry?.url ?? '';
}

export function protocol(entry: TrafficEntry): 'websocket' | 'sse' | 'http' {
  const response = entry.response ?? {};
  const received = headers(response.headers ?? entry.response_headers);
  const parsed = splitUrlSafe(entryUrl(entry));
  if (
    parsed?.protocol === 'ws:'
    || parsed?.protocol === 'wss:'
    || String(entry._resourceType ?? entry.resource_type ?? '').toLowerCase() === 'websocket'
    || (received.upgrade ?? '').toLowerCase() === 'websocket'
    || Object.hasOwn(entry, '_webSocketMessages')
  ) {
    return 'websocket';
  }
  const mime = response.content?.mimeType ?? received['content-type'] ?? '';
  return String(mime).toLowerCase().includes('text/event-stream') ? 'sse' : 'http';
}

function transportCategory(parsed: URL | null, kind: string, method: string, sent: Record<string, string>): string | null {
  const scheme = parsed ? parsed.protocol.replace(':', '').toLowerCase() : '';
  if (scheme === 'ws' || scheme === 'wss' || kind === 'websocket') return 'business';
  if (scheme !== 'http' && scheme !== 'https') return 'non_http';
  if (kind === 'preflight' || (method === 'OPTIONS' && Object.hasOwn(sent, 'access-control-request-method'))) {
    return 'cors_preflight';
  }
  if (knownTelemetry(parsed)) return 'telemetry';
  if (kind === 'ping' || kind === 'beacon') return 'unclassified_beacon';
  return null;
}

export function category(entry: TrafficEntry): string {
  const request = entry.request ?? {};
  const response = entry.response ?? {};
  const parsed = splitUrlSafe(entryUrl(entry));
  const kind = String(entry._resourceType ?? entry.resource_type ?? '').toLowerCase();
  const method = String(request.method ?? entry.method ?? 'GET').toUpperCase();
  const sent = headers(request.headers ?? entry.request_headers);
  const received = headers(response.headers ?? entry.response_headers);
  const mime = (String(response.content?.mimeType || entry.mime_type || received['content-type'] || '')
    .toLowerCase()
    .split(';', 1)[0] ?? '')
    .trim();

  const transport = transportCategory(parsed, kind, method, sent);
  if (transport) return transport;
  if (BUSINESS_TYPES.has(kind) || (sent['x-requested-with'] ?? '').toLowerCase() === 'xmlhttprequest') {
    return 'business';
  }
  if ((received.upgrade ?? '').toLowerCase() === 'websocket') return 'business';
  const destination = (sent['sec-fetch-dest'] ?? '').toLowerCase();
  if (RESOURCE_TYPES.has(kind) || RESOURCE_DESTINATIONS.has(destination)) return 'page_resource';
  if (mime === 'text/event-stream' || (received['content-disposition'] ?? '').toLowerCase().includes('attachment')) {
    return 'business';
  }
  const pathname = parsed?.pathname ?? '';
  if (kind === 'document' || kind === 'iframe' || ['document', 'iframe', 'frame'].includes(destination)) {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      return AUTH_PATH.test(pathname) ? 'authentication' : 'business';
    }
    const status = Number(response.status ?? entry.status ?? 0);
    if (status === 401 || status === 407
      || (AUTH_PATH.test(pathname) && (Object.hasOwn(received, 'set-cookie') || (response.cookies?.length ?? 0) > 0))) {
      return 'authentication';
    }
    if (method === 'HEAD' || method === 'OPTIONS' || status === 204 || (status >= 300 && status < 400)) {
      return 'page_navigation';
    }
    if (['image/svg+xml', 'application/pdf', 'application/xml', 'text/xml'].includes(mime)) {
      return 'page_resource';
    }
    const contentLenHeader = received['content-length'];
    const declaredZero = contentLenHeader !== undefined && String(contentLenHeader).trim() === '0';
    const bodySize = response.content?.size ?? response.bodySize ?? entry.response_size;
    const isZeroBytes = status >= 200 && (declaredZero || (typeof bodySize === 'number' && bodySize === 0 && !response.content?.text));
    const isNonHtmlMime = Boolean(
      mime
      && mime !== 'text/html'
      && mime !== 'application/xhtml+xml'
      && mime !== 'text/plain',
    );
    if (status >= 400 || isZeroBytes || isNonHtmlMime) {
      return 'navigation_anomaly';
    }
    return 'page_navigation';
  }
  const rawStatus = Number(response.status ?? entry.status ?? 0);
  if (method === 'GET' && (rawStatus === 204 || (rawStatus >= 300 && rawStatus < 400)) && !mime) {
    return 'page_navigation';
  }
  if (method !== 'GET') return 'business';
  if (pathname === '/favicon.ico') return 'page_resource';
  if (
    mime.startsWith('image/')
    || mime.startsWith('font/')
    || mime.startsWith('audio/')
    || mime.startsWith('video/')
    || [
      'text/css', 'text/javascript', 'application/javascript', 'application/x-javascript',
      'application/wasm', 'application/font-woff', 'application/vnd.ms-fontobject', 'application/manifest+json',
    ].includes(mime)
  ) {
    return 'page_resource';
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'page_navigation';
  if (isSourceMap(parsed, response)) return 'page_resource';
  return 'business';
}

export function selected(entries: readonly TrafficEntry[], baseUrl: string): TrafficEntry[];
export function selected(entries: readonly TrafficEntry[], baseUrl?: undefined): [TrafficEntry[], TrafficScope];
export function selected(entries: readonly TrafficEntry[], baseUrl?: string): TrafficEntry[] | [TrafficEntry[], TrafficScope] {
  const kinds = entries.map((entry) => category(entry));
  const kept = new Set<number>();
  const baseOrigin = typeof baseUrl === 'string' && baseUrl ? (splitUrlSafe(baseUrl)?.origin ?? '') : '';
  kinds.forEach((kind, index) => {
    if (kind === 'business' || kind === 'authentication' || kind === 'navigation_anomaly') {
      if (baseOrigin) {
        const u = splitUrlSafe(entryUrl(entries[index]));
        if (u && u.origin !== baseOrigin) return;
      }
      kept.add(index);
    }
  });

  const links = new Map<number, Set<number>>();
  const addLink = (a: number, b: number): void => {
    let set = links.get(a);
    if (!set) {
      set = new Set();
      links.set(a, set);
    }
    set.add(b);
  };

  const groups = new Map<string, number[]>();
  const byUrl = new Map<string, number[]>();
  entries.forEach((entry, index) => {
    const cdp = entry._cdp ?? {};
    if (cdp.request_id !== undefined && cdp.request_id !== null) {
      const k = `${cdp.session_id ?? ''}\0${cdp.request_id}`;
      let list = groups.get(k);
      if (!list) {
        list = [];
        groups.set(k, list);
      }
      list.push(index);
    }
    const u = entryUrl(entry);
    let urlList = byUrl.get(u);
    if (!urlList) {
      urlList = [];
      byUrl.set(u, urlList);
    }
    urlList.push(index);
  });

  for (const group of groups.values()) {
    for (const i of group) {
      for (const j of group) {
        addLink(i, j);
      }
    }
  }

  entries.forEach((entry, index) => {
    const response = entry.response ?? {};
    const status = Number(response.status ?? entry.status ?? 0);
    if (status < 300 || status >= 400) return;
    const location = response.redirectURL || headers(response.headers ?? entry.response_headers).location;
    if (!location) return;
    let target: string;
    try {
      target = new URL(location, entryUrl(entry)).href;
    } catch {
      return;
    }
    const candidates = byUrl.get(target) ?? [];
    const following = candidates.find((candidate) => (
      candidate > index
      && (!entry.pageref || !entries[candidate]?.pageref || entry.pageref === entries[candidate]?.pageref)
    ));
    if (following !== undefined) {
      addLink(index, following);
      addLink(following, index);
    }
  });

  const pending = [...kept];
  const dropKinds = new Set(['cors_preflight', 'non_http', 'telemetry', 'unclassified_beacon']);
  while (pending.length) {
    const current = pending.pop();
    if (current === undefined) continue;
    for (const related of links.get(current) ?? []) {
      const relatedKind = kinds[related];
      if (!kept.has(related) && relatedKind !== undefined && !dropKinds.has(relatedKind)) {
        kept.add(related);
        pending.push(related);
      }
    }
  }

  const excludedByReason: Record<string, number> = {};
  kinds.forEach((kind) => {
    // placeholder replaced below
    void kind;
  });
  kinds.forEach((kind, index) => {
    if (!kept.has(index)) {
      excludedByReason[kind] = (excludedByReason[kind] ?? 0) + 1;
    }
  });

  const keptEntries = entries.filter((_, index) => kept.has(index));
  if (baseUrl !== undefined) return keptEntries;
  return [
    keptEntries,
    {
      policy: POLICY,
      complete_network_log: false,
      observed_entries: entries.length,
      retained_entries: kept.size,
      excluded_entries: entries.length - kept.size,
      excluded_by_reason: excludedByReason,
    },
  ];
}

export function filteredHar(value: unknown): Record<string, unknown> {
  const result = (value && typeof value === 'object' ? structuredClone(value) : {}) as Record<string, unknown>;
  if (!result.log || typeof result.log !== 'object') result.log = {};
  const log = result.log as Record<string, unknown>;
  const [kept, scope] = selected((Array.isArray(log.entries) ? log.entries : []) as TrafficEntry[]);
  log.entries = kept;
  const previous = (log._autoskill_capture_scope ?? {}) as Partial<TrafficScope>;
  log._autoskill_capture_scope = previous.policy === POLICY && !scope.excluded_entries ? previous : scope;
  Reflect.deleteProperty(log, 'pages');
  return result;
}

export function filteredCdp(value: unknown): Record<string, unknown> {
  const result = (value && typeof value === 'object' ? structuredClone(value) : {}) as Record<string, unknown>;
  const [kept, scope] = selected((Array.isArray(result.entries) ? result.entries : []) as TrafficEntry[]);
  result.entries = kept;
  const previous = (result.capture_scope ?? {}) as Partial<TrafficScope>;
  result.capture_scope = previous.policy === POLICY && !scope.excluded_entries ? previous : scope;
  return result;
}

export function eventKeys(entries: readonly TrafficEntry[]): [Set<string>, Set<string | number>] {
  const keys = new Set<string>();
  const replies = new Set<string | number>();
  for (const entry of entries) {
    const cdp = entry._cdp ?? {};
    if (cdp.request_id !== undefined && cdp.request_id !== null) {
      keys.add(`${cdp.session_id ?? ''}\0${cdp.request_id}`);
    }
    for (const rid of entry._capture_reply_ids ?? []) {
      replies.add(rid);
    }
  }
  return [keys, replies];
}

export function selectedEvent(
  message: { id?: string | number; sessionId?: string; params?: { requestId?: string | number } },
  keys: ReadonlySet<string>,
  replies: ReadonlySet<string | number>,
): boolean {
  if (Object.hasOwn(message, 'id')) {
    return message.id !== undefined && replies.has(message.id);
  }
  const params = message.params ?? {};
  return keys.has(`${message.sessionId ?? ''}\0${params.requestId}`);
}

