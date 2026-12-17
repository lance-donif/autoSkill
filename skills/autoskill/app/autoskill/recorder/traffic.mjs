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

function splitUrlSafe(rawUrl) {
  try {
    return new URL(String(rawUrl || ''));
  } catch {
    return null;
  }
}

function knownTelemetry(parsed) {
  if (!parsed) return false;
  const path = parsed.pathname.replace(/\/+$/, '');
  if (['/cdn-cgi/rum', '/g/collect', '/j/collect', '/pagead/ping'].includes(path)) return true;
  const host = (parsed.hostname || '').toLowerCase();
  return path === '/collect' && /(?:^|\.)(?:analytics|telemetry)(?:\.|$)/.test(host);
}

export function headers(values) {
  if (values && typeof values === 'object' && !Array.isArray(values)) {
    const out = {};
    for (const [k, v] of Object.entries(values)) {
      out[String(k).toLowerCase()] = String(v);
    }
    return out;
  }
  const out = {};
  for (const item of values ?? []) {
    out[String(item.name ?? '').toLowerCase()] = String(item.value ?? '');
  }
  return out;
}

function isSourceMap(parsed, response) {
  if (!parsed?.pathname.toLowerCase().endsWith('.map')) return false;
  try {
    const value = JSON.parse(response?.content?.text ?? '');
    return Boolean(
      value
      && typeof value === 'object'
      && value.version === 3
      && Array.isArray(value.sources)
      && Object.hasOwn(value, 'mappings'),
    );
  } catch {
    return false;
  }
}

function entryUrl(entry) {
  return entry?.request?.url ?? entry?.url ?? '';
}

export function protocol(entry) {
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

function transportCategory(parsed, kind, method, sent) {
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

export function category(entry) {
  const request = entry.request ?? {};
  const response = entry.response ?? {};
  const parsed = splitUrlSafe(entryUrl(entry));
  const kind = String(entry._resourceType ?? entry.resource_type ?? '').toLowerCase();
  const method = String(request.method ?? entry.method ?? 'GET').toUpperCase();
  const sent = headers(request.headers ?? entry.request_headers);
  const received = headers(response.headers ?? entry.response_headers);
  const mime = String(response.content?.mimeType || entry.mime_type || received['content-type'] || '')
    .toLowerCase()
    .split(';', 1)[0]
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

export function selected(entries, baseUrl) {
  const kinds = entries.map((entry) => category(entry));
  const kept = new Set();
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

  const links = new Map();
  const addLink = (a, b) => {
    if (!links.has(a)) links.set(a, new Set());
    links.get(a).add(b);
  };

  const groups = new Map();
  const byUrl = new Map();
  entries.forEach((entry, index) => {
    const cdp = entry._cdp ?? {};
    if (cdp.request_id !== undefined && cdp.request_id !== null) {
      const k = `${cdp.session_id ?? ''}\0${cdp.request_id}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(index);
    }
    const u = entryUrl(entry);
    if (!byUrl.has(u)) byUrl.set(u, []);
    byUrl.get(u).push(index);
  });

  for (const group of groups.values()) {
    for (const i of group) {
      for (const j of group) addLink(i, j);
    }
  }

  entries.forEach((entry, index) => {
    const response = entry.response ?? {};
    const status = Number(response.status ?? entry.status ?? 0);
    if (status < 300 || status >= 400) return;
    const location = response.redirectURL || headers(response.headers ?? entry.response_headers).location;
    if (!location) return;
    let target;
    try {
      target = new URL(location, entryUrl(entry)).href;
    } catch {
      return;
    }
    const candidates = byUrl.get(target) ?? [];
    const following = candidates.find((candidate) => (
      candidate > index
      && (!entry.pageref || !entries[candidate].pageref || entry.pageref === entries[candidate].pageref)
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
    for (const related of links.get(current) ?? []) {
      if (!kept.has(related) && !dropKinds.has(kinds[related])) {
        kept.add(related);
        pending.push(related);
      }
    }
  }

  const excludedByReason = {};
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

export function filteredHar(value) {
  const result = value && typeof value === 'object' ? structuredClone(value) : {};
  if (!result.log) result.log = {};
  const log = result.log;
  const [kept, scope] = selected(log.entries ?? []);
  log.entries = kept;
  const previous = log._autoskill_capture_scope ?? {};
  log._autoskill_capture_scope = previous.policy === POLICY && !scope.excluded_entries ? previous : scope;
  Reflect.deleteProperty(log, 'pages');
  return result;
}

export function filteredCdp(value) {
  const result = value && typeof value === 'object' ? structuredClone(value) : {};
  const [kept, scope] = selected(result.entries ?? []);
  result.entries = kept;
  const previous = result.capture_scope ?? {};
  result.capture_scope = previous.policy === POLICY && !scope.excluded_entries ? previous : scope;
  return result;
}

export function eventKeys(entries) {
  const keys = new Set();
  const replies = new Set();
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

export function selectedEvent(message, keys, replies) {
  if (Object.hasOwn(message, 'id')) {
    return replies.has(message.id);
  }
  const params = message.params ?? {};
  return keys.has(`${message.sessionId ?? ''}\0${params.requestId}`);
}

export const filtered_har = filteredHar;
export const filtered_cdp = filteredCdp;
export const event_keys = eventKeys;
export const selected_event = selectedEvent;
