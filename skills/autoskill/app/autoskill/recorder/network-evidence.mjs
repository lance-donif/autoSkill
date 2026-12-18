// Keep the HAR and CDP sources used to compile recorded cases.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { now } from '../database.mjs';
import * as domain from '../domain.mjs';
import { withProjectLock } from '../locking.mjs';
import * as traffic from './traffic.mjs';

export const CAPTURE_ID = /^capture-[a-f0-9]{32}$/;
const MAX_DUPLICATE_BODY_BYTES = 16 * 1024;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalRequest(entry, number) {
  const request = structuredClone(entry.request);
  const response = structuredClone(entry.response ?? {});
  const post = request.postData ?? {};
  const content = response.content ?? {};
  const mime = (content.mimeType ?? '').toLowerCase();
  const proto = traffic.protocol(entry);
  const isWs = proto === 'websocket';
  const body = parseJson(post.text ?? '');
  const responseJson = mime.includes('json') && !content.encoding ? parseJson(content.text ?? '') : null;
  if (body !== null && typeof post.text === 'string') {
    const postSize = Buffer.byteLength(post.text, 'utf-8');
    if (postSize > MAX_DUPLICATE_BODY_BYTES) {
      delete post.text;
      post.omitted_duplicate = true;
      post.original_size = postSize;
    }
  }
  if (responseJson !== null && typeof content.text === 'string') {
    const contentSize = Buffer.byteLength(content.text, 'utf-8');
    if (contentSize > MAX_DUPLICATE_BODY_BYTES) {
      delete content.text;
      content.omitted_duplicate = true;
      content.original_size = contentSize;
    }
  }

  const result = {
    number,
    request,
    response,
    body_json: body,
    response_json: responseJson,
    resource_type: entry._resourceType ?? '',
    started_at: entry.startedDateTime ?? null,
    protocol: proto,
    transport_status: response.status ?? null,
    capture_source: entry._capture_source ?? 'har',
    request_headers_source: entry._request_headers_source ?? entry._capture_source ?? 'har',
    response_body_source: entry._body_source ?? entry._capture_source ?? 'har',
    body_complete: entry._body_complete ?? null,
    request_body_complete: entry._request_body_complete ?? null,
    request_body_note: entry._request_body_note ?? '',
    capture_errors: structuredClone(entry._capture_errors ?? []),
    cdp: entry._cdp === undefined ? null : structuredClone(entry._cdp),
    source_links: structuredClone(entry._source_links ?? []),
    business_status: 'Unverified',
  };
  if (isWs) {
    result.websocket = structuredClone(entry._websocket ?? { frames: entry._webSocketMessages ?? [] });
  }
  return result;
}

function saveCapture(projectId, requests, sourceBytes, sourceName, details, {
  attachments = null,
  primary = null,
  captureScope = null,
} = {}) {
  const captureId = `capture-${randomUUID().replaceAll('-', '')}`;
  const prefix = `recordings/${captureId}`;
  const blobs = { [sourceName]: sourceBytes, ...(attachments ?? {}) };
  const sources = Object.entries(blobs).map(([name, data]) => ({
    path: `${prefix}/${name}`,
    sha256: domain.contentHash(data),
    size: data.length,
  }));
  const primaryName = primary || sourceName;
  const primarySource = sources.find((ref) => ref.path === `${prefix}/${primaryName}`);
  const value = {
    schema: 1,
    id: captureId,
    project_id: projectId,
    created_at: now(),
    requests,
    source: primarySource,
    sources,
    origin: details,
    business_status: 'Unverified',
    ...(captureScope ? { capture_scope: captureScope } : {}),
  };
  const committed = withProjectLock(projectId, () => {
    const current = domain.manifest(projectId);
    const expected = current.head;
    const changes = {};
    for (const [name, data] of Object.entries(blobs)) {
      changes[`${prefix}/${name}`] = data;
    }
    changes[`${prefix}/capture.json`] = value;
    return domain.commit(projectId, changes, expected, '保存业务通信请求与响应来源证据');
  });
  return {
    id: captureId,
    head: committed.head,
    path: `${prefix}/capture.json`,
    requests: requests.length,
    source_sha256: value.source.sha256,
    ...(captureScope ? { capture_scope: captureScope } : {}),
  };
}

function requestKey(entry) {
  const request = entry.request ?? {};
  const body = request.postData?.text ?? '';
  let normalized;
  try {
    normalized = domain.canonicalBytes(JSON.parse(body));
  } catch {
    normalized = Buffer.from(String(body), 'utf-8');
  }
  let url = request.url ?? '';
  const hashIdx = url.indexOf('#');
  if (hashIdx !== -1) url = url.slice(0, hashIdx);
  const method = String(request.method ?? '').toUpperCase();
  return [method, url, domain.contentHash(normalized)];
}

function bodyKnown(entry) {
  const post = entry.request?.postData ?? {};
  if (!Object.hasOwn(post, 'text')) return false;
  return !String(post.mimeType ?? '').toLowerCase().includes('multipart/form-data');
}

function orderedEntries(entriesList) {
  const stamps = [];
  for (const entry of entriesList) {
    if (!entry.startedDateTime || !/(Z|[+-]\d{2}:\d{2})$/i.test(entry.startedDateTime)) {
      return entriesList;
    }
    const ms = Date.parse(entry.startedDateTime);
    if (Number.isNaN(ms)) return entriesList;
    stamps.push({ ms, entry });
  }
  stamps.sort((a, b) => a.ms - b.ms);
  return stamps.map((s) => s.entry);
}

function combinedEntries(har, evidence) {
  const cdp = [];
  const byKey = new Map();
  const byAddress = new Map();
  (evidence.entries ?? []).forEach((raw, index) => {
    const entry = structuredClone(raw);
    entry._source_links = [{ source: 'source.cdp.json', entry: index }];
    cdp.push(entry);
    const [m, u, h] = requestKey(entry);
    const fullKey = `${m}\0${u}\0${h}`;
    const addrKey = `${m}\0${u}`;
    if (!byKey.has(fullKey)) byKey.set(fullKey, []);
    byKey.get(fullKey).push(entry);
    if (!byAddress.has(addrKey)) byAddress.set(addrKey, []);
    byAddress.get(addrKey).push(entry);
  });

  const result = [];
  const used = new Set();
  (har?.log?.entries ?? []).forEach((entry, index) => {
    const [m, u, h] = requestKey(entry);
    const fullKey = `${m}\0${u}\0${h}`;
    const addrKey = `${m}\0${u}`;
    const candidates = byKey.get(fullKey) ?? [];
    while (candidates.length && used.has(candidates[0])) candidates.shift();
    let selectedEntry = candidates.shift() ?? null;
    if (!selectedEntry) {
      selectedEntry = (byAddress.get(addrKey) ?? []).find(
        (candidate) => !used.has(candidate) && (!bodyKnown(entry) || !bodyKnown(candidate)),
      ) ?? null;
    }
    if (selectedEntry) {
      used.add(selectedEntry);
      selectedEntry._source_links.push({ source: 'source.har', entry: index });
      if (!Object.hasOwn(selectedEntry.request, 'postData') && Object.hasOwn(entry.request, 'postData')) {
        selectedEntry.request.postData = structuredClone(entry.request.postData);
        selectedEntry._request_body_source = 'har';
      }
      const content = selectedEntry.response?.content ?? {};
      const original = entry.response?.content ?? {};
      if (!content.text && !content.omitted_binary && !content.sha256 && original.text) {
        if (!selectedEntry.response) selectedEntry.response = {};
        selectedEntry.response.content = structuredClone(original);
        selectedEntry._body_source = 'har';
        selectedEntry._body_complete = null;
      }
    } else {
      selectedEntry = structuredClone(entry);
      selectedEntry._source_links = [{ source: 'source.har', entry: index }];
    }
    result.push(selectedEntry);
  });

  for (const entry of cdp) {
    if (!used.has(entry)) result.push(entry);
  }
  return orderedEntries(result);
}

export function compilerSource(har, evidence = null) {
  const log = structuredClone(har?.log ?? {});
  log.entries = combinedEntries(har, evidence ?? {});
  return { log };
}

function networkSources(evidence) {
  if (!evidence.source && !(evidence.entries?.length) && !evidence.events_path) return {};
  const sources = { 'source.cdp.json': domain.canonicalBytes(evidence) };
  if (evidence.events_path && existsSync(evidence.events_path)) {
    const [keys, replies] = traffic.eventKeys(evidence.entries ?? []);
    const lines = readFileSync(evidence.events_path, 'utf-8').split('\n').filter(Boolean);
    const filteredLines = [];
    for (const line of lines) {
      if (traffic.selectedEvent(JSON.parse(line), keys, replies)) {
        filteredLines.push(`${line}\n`);
      }
    }
    sources['source.cdp.jsonl'] = Buffer.from(filteredLines.join(''), 'utf-8');
  }
  return sources;
}

export function capture(projectId, rec, har, { sourceHar = null } = {}) {
  const originalHar = sourceHar ?? domain.canonicalBytes(har ?? {});
  const observed = rec.network_evidence ?? {};
  const originalEntries = observed.original_entries ?? observed.entries ?? [];
  const filteredHarObj = traffic.filteredHar(har);
  const evidenceInput = {};
  for (const [k, v] of Object.entries(observed)) {
    if (k !== 'original_entries' && k !== 'original_events_path') evidenceInput[k] = v;
  }
  const evidence = traffic.filteredCdp(evidenceInput);
  const scope = {
    policy: traffic.POLICY,
    complete_network_log: false,
    sources: {
      har: filteredHarObj.log._autoskill_capture_scope,
      cdp: evidence.capture_scope,
    },
    original_sources_preserved: true,
    original_sources_scope: '录制器实际提供的 HAR/CDP，不承诺覆盖浏览器全部网络',
  };
  const entriesList = combinedEntries(filteredHarObj, evidence);
  if (!entriesList.length
    && !originalEntries.length
    && !filteredHarObj.log._autoskill_capture_scope.observed_entries
    && !observed.original_events_path) {
    return { requests: 0, capture_scope: scope };
  }
  const requests = entriesList.map((entry, idx) => normalRequest(entry, idx + 1));
  const details = {
    kind: 'recording',
    session_id: rec.session_id ?? null,
    started_at: rec.started_at ?? null,
    start_url: rec.start_url ?? null,
    steps: structuredClone(rec.steps ?? []),
    network_capture: {
      source: evidence.source ?? null,
      available: evidence.available ?? null,
      error: evidence.error ?? null,
    },
  };
  const attachments = networkSources(evidence);
  attachments['source.original.har'] = originalHar;
  if (observed.source || originalEntries.length) {
    const originalCdp = {};
    for (const [k, v] of Object.entries(observed)) {
      if (!['entries', 'events_path', 'original_entries', 'original_events_path'].includes(k) && v !== undefined) {
        originalCdp[k] = v;
      }
    }
    originalCdp.entries = originalEntries;
    attachments['source.original.cdp.json'] = domain.canonicalBytes(originalCdp);
  }
  const originalEvents = observed.original_events_path || observed.events_path;
  if (originalEvents && existsSync(originalEvents)) {
    attachments['source.original.cdp.jsonl'] = readFileSync(originalEvents);
  }
  const primary = entriesList.some((entry) => entry._capture_source === 'cdp_network') ? 'source.cdp.json' : null;
  return saveCapture(
    projectId,
    requests,
    domain.canonicalBytes(filteredHarObj),
    'source.har',
    details,
    { attachments, primary, captureScope: scope },
  );
}

export function get(projectId, captureId, head = null) {
  if (!CAPTURE_ID.test(captureId || '')) {
    throw new Error('网络证据标识无效');
  }
  return domain.readDocument(projectId, `recordings/${captureId}/capture.json`, head);
}

