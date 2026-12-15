// High-fidelity Cordis host simulator and local HTTP Mock Jev service for DSH tool testing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { lstat, open, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { contextBudget } from '../../../plugin/context-budget.mjs';
import { COMPACTION_ROW } from '../../../plugin/host-compaction.mjs';
import { attachContext } from '../../../plugin/host-context.mjs';
import { HostService } from '../../../plugin/host-service.mjs';
import { toolDefinitions } from '../../../plugin/host-tools.mjs';
import { killProcessTree, runtimeContext, runtimeSpec } from '../../../plugin/index.mjs';

export const TRAILER_SPLIT_RE =
  /\n(?=\[(?:最小合法示例|交付|回放|未入库告警|进度|步骤状态|未完成门禁|阻塞放行)\])/;

const EXACT_PROB_DENOM = 1_048_576; // 2^20: guarantees exact IEEE-754 binary64 addition to 1.0
const NAV_VERB_PREFIX_RE = /^(?:请|先|去|进入|打开|点击|前往|切换到|跳转到)+/u;

function freePort() {
  return new Promise((done, fail) => {
    const probe = createNetServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => done(port));
    });
  });
}

function isInsideRoot(rootDir, targetPath) {
  const base = resolve(rootDir);
  const full = resolve(targetPath);
  return full === base || full.startsWith(`${base}/`) || full.startsWith(`${base}\\`);
}

function statShape(st) {
  const type = st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other';
  return {
    type,
    size: st.size,
    version: `${st.ino}:${Math.trunc(st.mtimeMs)}:${st.size}`,
  };
}

/** Local directory-mapped Cordis ctx.fs implementation supporting real SHA-256 host_files verification. */
export function createLocalHostFs(workspaceRoot, extraRoots = []) {
  const allowedRoots = [resolve(workspaceRoot), ...extraRoots.map((r) => resolve(r))];
  const isAllowed = (candidate) => allowedRoots.some((root) => isInsideRoot(root, candidate));
  const toPath = (target, cwd) => {
    if (target && typeof target === 'object' && typeof target.resolvedPath === 'string') {
      return target.resolvedPath;
    }
    return resolve(cwd || allowedRoots[0], String(target));
  };

  return {
    processPathFromHostPath(hostPath) {
      if (typeof hostPath !== 'string' || !hostPath.trim()) return null;
      const full = resolve(hostPath);
      return isAllowed(full) ? full : null;
    },
    processPath(target) {
      return toPath(target, allowedRoots[0]);
    },
    async lstat(path, options = {}, signal = undefined) {
      signal?.throwIfAborted();
      const full = toPath(path, options?.cwd);
      if (!isAllowed(full)) return null;
      try {
        return statShape(await lstat(full));
      } catch {
        return null;
      }
    },
    resolve(path, options = {}) {
      options?.signal?.throwIfAborted();
      const full = toPath(path, options?.cwd);
      return Promise.resolve({ resolvedPath: full });
    },
    async stat(target, signal = undefined) {
      signal?.throwIfAborted();
      const full = toPath(target, allowedRoots[0]);
      if (!isAllowed(full)) return null;
      try {
        return statShape(await stat(full));
      } catch {
        return null;
      }
    },
    async readBytes(target, signal = undefined) {
      signal?.throwIfAborted();
      const full = toPath(target, allowedRoots[0]);
      return new Uint8Array(await readFile(full));
    },
    async readByteRange(target, { offset = 0, length = 65_536 } = {}, signal = undefined) {
      signal?.throwIfAborted();
      const full = toPath(target, allowedRoots[0]);
      const safeLen = Math.max(0, Math.trunc(length));
      if (safeLen === 0) return new Uint8Array(0);
      const handle = await open(full, 'r');
      try {
        const buffer = Buffer.allocUnsafe(safeLen);
        const { bytesRead } = await handle.read(buffer, 0, safeLen, Math.max(0, Math.trunc(offset)));
        return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
      } finally {
        await handle.close();
      }
    },
  };
}

function assertPlainEnumerableObject(value, path, seen) {
  const proto = Object.getPrototypeOf(value);
  assert.ok(
    proto === Object.prototype || proto === null,
    `${path} must be a plain object for DSH snapshotJsonValue`,
  );
  for (const key of Reflect.ownKeys(value)) {
    assert.equal(typeof key, 'string', `${path} must not contain Symbol properties`);
    const desc = Object.getOwnPropertyDescriptor(value, key);
    assert.equal(desc?.enumerable, true, `${path}.${key} must be enumerable`);
    assert.equal(desc?.get, undefined, `${path}.${key} must not use getter accessors`);
    assert.equal(desc?.set, undefined, `${path}.${key} must not use setter accessors`);
    walkSnapshotJsonNode(desc.value, `${path}.${key}`, seen);
  }
}

function assertPlainJsonArray(value, path, seen) {
  assert.equal(Object.getPrototypeOf(value), Array.prototype, `${path} must be a standard Array`);
  for (const key of Reflect.ownKeys(value)) {
    assert.equal(typeof key, 'string', `${path} array must not contain Symbol properties`);
    if (key === 'length') continue;
    const index = Number(key);
    assert.ok(
      Number.isInteger(index) && index >= 0 && index < value.length && String(index) === key,
      `${path} array must not carry extra property "${key}"`,
    );
    const desc = Object.getOwnPropertyDescriptor(value, key);
    assert.equal(desc?.enumerable, true, `${path}[${key}] must be enumerable`);
    assert.equal(desc?.get, undefined, `${path}[${key}] must be a data property`);
  }
  for (let i = 0; i < value.length; i += 1) {
    assert.equal(Object.hasOwn(value, String(i)), true, `${path}[${i}] must not be a sparse hole`);
    walkSnapshotJsonNode(value[i], `${path}[${i}]`, seen);
  }
}

function walkSnapshotJsonNode(value, path, seen) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `${path} must be a finite number`);
    return;
  }
  assert.equal(typeof value, 'object', `${path} has unsupported non-JSON type ${typeof value}`);
  assert.equal(seen.has(value), false, `${path} must not contain circular references`);
  seen.add(value);
  try {
    if (Array.isArray(value)) assertPlainJsonArray(value, path, seen);
    else assertPlainEnumerableObject(value, path, seen);
  } finally {
    seen.delete(value);
  }
}

/** Validate DSH snapshotJsonValue contract: enumerable-only plain data, structuredClone & JSON lossless. */
export function assertSnapshotJsonValue(value) {
  walkSnapshotJsonNode(value, '$', new WeakSet());
  const cloned = structuredClone(value);
  assert.equal(isDeepStrictEqual(cloned, value), true, 'structuredClone(value) must be lossless');
  const serialized = JSON.stringify(value);
  assert.equal(typeof serialized, 'string', 'JSON.stringify(value) must return a string');
  const reparsed = JSON.parse(serialized);
  assert.equal(isDeepStrictEqual(reparsed, value), true, 'JSON round-trip must be lossless');
  return cloned;
}

function contentToText(parts) {
  if (Array.isArray(parts)) return parts.map((item) => item?.text ?? '').join('\n');
  return String(parts ?? '');
}

function splitRenderedOutput(renderedText) {
  const idx = renderedText.search(TRAILER_SPLIT_RE);
  if (idx === -1) return { jsonBody: renderedText, trailer: '' };
  return { jsonBody: renderedText.slice(0, idx), trailer: renderedText.slice(idx) };
}

function explicitGateExpectation(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [
    value,
    value.step_status,
    value.data,
    value.data?.step_status,
    value.data?.summary,
  ];
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    if (item.can_stop !== undefined || item.gate !== undefined) return item;
  }
  return null;
}

function verifyRenderedToolOutput(definition, args, value, clonedValue) {
  const content = definition.output.render(args, value);
  const detachedArgs = args && typeof args === 'object' ? structuredClone(args) : args;
  const fallbackContent = definition.output.render(detachedArgs, clonedValue);
  const directText = contentToText(content);
  const clonedText = contentToText(fallbackContent);

  assert.equal(
    clonedText,
    directText,
    `Fingerprint fallback render mismatch for ${definition.name}`,
  );
  const { jsonBody, trailer } = splitRenderedOutput(directText);
  const parsed = JSON.parse(jsonBody);

  const gateObj = explicitGateExpectation(value);
  const isBriefProgress = trailer.startsWith('\n[进度]');
  if (gateObj?.can_stop === false && !isBriefProgress) {
    assert.ok(
      trailer.includes('[未完成门禁]'),
      `${definition.name} lost [未完成门禁] trailer when can_stop === false`,
    );
  }
  if (gateObj?.gate === 'BLOCKED') {
    assert.ok(
      trailer.includes('[阻塞放行]'),
      `${definition.name} lost [阻塞放行] trailer when gate === BLOCKED`,
    );
  }
  return { content, directText, clonedText, jsonBody, trailer, parsed };
}

function extractGoalTokens(goalText) {
  const raw = String(goalText || '').trim();
  if (!raw) return [];
  const stripped = raw.replace(NAV_VERB_PREFIX_RE, '').trim() || raw;
  const tokens = new Set();
  for (const part of stripped.match(/[A-Za-z0-9_-]{2,}|[\u4e00-\u9fff]{2,}/g) ?? []) {
    tokens.add(part.toLowerCase());
    if (/^[\u4e00-\u9fff]{3,}$/.test(part)) {
      const chars = [...part];
      for (let i = 0; i + 1 < chars.length; i += 1) {
        tokens.add(chars[i] + chars[i + 1]);
      }
    }
  }
  return [...tokens];
}

function scoreCandidateText(desc, tokens, recentSet) {
  const lower = String(desc || '').toLowerCase();
  const cleanLabel = String(desc || '').replace(/^点击\s*/, '').trim();
  if (recentSet.has(`点击${cleanLabel}`) || recentSet.has(cleanLabel)) return -1;
  let score = 0;
  for (const tok of tokens) {
    if (lower.includes(tok)) score += tok.length >= 3 ? 4 : 2;
  }
  return score;
}

function defaultJevDecide(payload, criteria, keys) {
  const goal = String(payload?.state?.goal ?? '');
  const browser = payload?.state?.browser ?? {};
  const recent = Array.isArray(browser.recent_actions) ? browser.recent_actions : [];
  const recentSet = new Set(recent.map((item) => String(item)));
  const tokens = extractGoalTokens(goal);
  const actionKeys = keys.filter((key) => /^a\d+$/.test(key));

  if (tokens.length > 0 && actionKeys.length > 0) {
    let bestKey = null;
    let bestScore = 0;
    for (const key of actionKeys) {
      const score = scoreCandidateText(criteria[key], tokens, recentSet);
      if (score > bestScore) {
        bestScore = score;
        bestKey = key;
      }
    }
    if (bestKey) return bestKey;
    if (Object.hasOwn(criteria, 'MORE_CANDIDATES')) return 'MORE_CANDIDATES';
  }

  if (tokens.length > 0 && recent.length > 0 && Object.hasOwn(criteria, 'DONE')) {
    const pageLower = String(browser.page_text ?? '').toLowerCase();
    if (tokens.some((tok) => pageLower.includes(tok))) return 'DONE';
  }
  if (actionKeys.length > 0) {
    const unvisited = actionKeys.find((k) => scoreCandidateText(criteria[k], [], recentSet) >= 0);
    return unvisited ?? actionKeys[0];
  }
  if (Object.hasOwn(criteria, 'DONE')) return 'DONE';
  return keys[0] ?? 'DONE';
}

/** Construct exact binary64 probabilities summing to 1.0 with choice strictly peaking >= 0.85. */
export function buildJevProbabilities(keys, choice, requestedPeak = 0.92) {
  assert.ok(Array.isArray(keys) && keys.length > 0, 'criteria must have at least one key');
  assert.ok(keys.includes(choice), `selected choice "${choice}" must exist in criteria`);
  if (keys.length === 1) {
    return { probabilities: { [choice]: 1.0 }, confidence: 1.0 };
  }
  const clampedPeak = Math.min(0.98, Math.max(0.85, Number(requestedPeak) || 0.92));
  const othersCount = keys.length - 1;
  const maxOtherBudgetUnits = Math.floor(EXACT_PROB_DENOM * (1 - clampedPeak));
  const perOtherUnits = Math.max(1, Math.floor(maxOtherBudgetUnits / othersCount));
  const totalOtherUnits = perOtherUnits * othersCount;
  const choiceUnits = EXACT_PROB_DENOM - totalOtherUnits;

  const choiceProb = choiceUnits / EXACT_PROB_DENOM;
  const otherProb = perOtherUnits / EXACT_PROB_DENOM;
  assert.ok(choiceProb >= 0.85 && choiceProb > otherProb, 'choice peak must be >= 0.85');

  const probabilities = {};
  for (const key of keys) {
    probabilities[key] = key === choice ? choiceProb : otherProb;
  }
  return { probabilities, confidence: choiceProb };
}

function normalizeFaultConfig(mode) {
  if (!mode || mode === 'none') return null;
  if (typeof mode === 'number') return { status: mode, remaining: Infinity };
  if (typeof mode === 'string') {
    if (mode === '503' || mode === 'http_503') return { status: 503, remaining: Infinity };
    if (mode === '429' || mode === 'http_429') return { status: 429, remaining: Infinity };
    if (mode === '401' || mode === 'auth') return { status: 401, remaining: Infinity };
    if (mode === 'schema') return { kind: 'schema', remaining: Infinity };
    return { status: 503, remaining: Infinity };
  }
  if (typeof mode === 'object') {
    return {
      status: Number(mode.status) || 503,
      kind: mode.kind ?? null,
      remaining: Number.isInteger(mode.times) && mode.times > 0 ? mode.times : Infinity,
    };
  }
  return null;
}

function applyActiveFault(faultState, res, model) {
  if (!faultState.current || faultState.current.remaining <= 0) return false;
  if (Number.isFinite(faultState.current.remaining)) {
    faultState.current.remaining -= 1;
  }
  if (faultState.current.kind === 'schema') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ model, answers: { next: { type: 'invalid' } } }));
    return true;
  }
  const status = faultState.current.status || 503;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: `mock_jev_fault_${status}` }));
  return true;
}

async function readJsonRequest(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function handleMockJevPost(req, res, state) {
  const auth = req.headers.authorization;
  if (auth && auth !== `Bearer ${state.key}`) {
    sendJson(res, 401, { error: 'mock_jev_unauthorized' });
    return;
  }
  let payload;
  try {
    payload = await readJsonRequest(req);
  } catch {
    sendJson(res, 400, { error: 'invalid_json' });
    return;
  }
  const criteria = payload?.questions?.next?.criteria;
  if (!criteria || typeof criteria !== 'object' || Array.isArray(criteria)) {
    sendJson(res, 400, { error: 'missing_criteria' });
    return;
  }
  const keys = Object.keys(criteria);
  state.requests.push({
    index: state.requests.length,
    at: new Date().toISOString(),
    url: req.url,
    auth: Boolean(auth),
    payload,
    keys,
  });
  if (applyActiveFault(state.faultState, res, state.model)) return;

  const custom = state.decide ? await state.decide(payload, criteria, keys) : null;
  if (custom && typeof custom === 'object' && custom.status && custom.status !== 200) {
    sendJson(res, Number(custom.status), custom.body ?? { error: `mock_http_${custom.status}` });
    return;
  }
  const rawChoice = typeof custom === 'string' ? custom : custom?.choice;
  const choice = rawChoice && Object.hasOwn(criteria, rawChoice)
    ? rawChoice
    : defaultJevDecide(payload, criteria, keys);
  const peak = typeof custom === 'object' && custom?.peak ? custom.peak : 0.92;
  const { probabilities, confidence } = buildJevProbabilities(keys, choice, peak);
  const finalConfidence =
    typeof custom === 'object' && Number.isFinite(custom?.confidence)
      ? custom.confidence
      : confidence;

  sendJson(res, 200, {
    model: state.model,
    answers: {
      next: {
        type: 'choice',
        choice,
        confidence: finalConfidence,
        probabilities,
      },
    },
  });
}

/** Start a local 127.0.0.1 HTTP Mock Jev server satisfying jev.mjs probability invariants. */
export async function startMockJevServer({
  decide = null,
  model = 'jev-mock-v1',
  key = 'mock-jev-token-local',
} = {}) {
  const requests = [];
  const faultState = { current: null };
  const serverState = { decide, model, key, requests, faultState };

  const server = createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (req.method !== 'POST' || (pathname !== '/jev' && pathname !== '/')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    await handleMockJevPost(req, res, serverState);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}/jev`;

  return {
    url,
    port,
    key,
    model,
    auto: true,
    requests,
    setFault(mode) {
      faultState.current = normalizeFaultConfig(mode);
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

async function bootManagedDashboard({ root, port, headed, idleTtlMs, env }) {
  const spec = runtimeSpec({ port: port ?? (await freePort()), workspace: root });
  if (!spec.node) throw new Error('找不到可用的 Node 运行时以启动受管 Dashboard 子进程');
  const instance = randomUUID();
  const child = spawn(spec.node, spec.args, {
    cwd: spec.cwd,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'inherit'],
    env: {
      ...process.env,
      ...spec.env,
      ...env,
      AUTOSKILL_WORKSPACE: root,
      AUTOSKILL_INSTANCE_ID: instance,
      AUTOSKILL_HOST_PIPE: '1',
      AUTOSKILL_HEADED: headed ? '1' : '0',
      ...(idleTtlMs ? { AUTOSKILL_BROWSER_IDLE_TTL_MS: String(idleTtlMs) } : {}),
    },
  });
  let exited = false;
  const closed = new Promise((done) => {
    child.once('exit', () => {
      exited = true;
      done();
    });
    child.once('error', () => {
      exited = true;
      done();
    });
  });
  child.stdin.on('error', () => undefined);

  let connected = null;
  for (let i = 0; i < 120 && !exited; i += 1) {
    try {
      const res = await fetch(`${spec.origin}/api/status`, { signal: AbortSignal.timeout(600) });
      const body = res.ok ? await res.json() : null;
      if (body?.name === 'autoSkill' && body.instance === instance) {
        connected = { ...spec, workspace: body.workspace };
        break;
      }
    } catch {
      /* waiting for startup handshake */
    }
    await delay(200);
  }
  if (!connected) {
    killProcessTree(child);
    throw new Error(`受管 Dashboard 子进程未能在端口 ${spec.port} 完成启动握手`);
  }
  return {
    spec: connected,
    child,
    isExited: () => exited,
    closed,
  };
}

async function terminateManagedChild(proc, forceKill = false) {
  if (!proc || proc.isExited()) return;
  if (forceKill) {
    killProcessTree(proc.child);
    await proc.closed;
    return;
  }
  try {
    proc.child.stdin.end();
  } catch {
    /* ignore */
  }
  const timer = setTimeout(() => killProcessTree(proc.child), 4000);
  timer.unref();
  await proc.closed;
  clearTimeout(timer);
}

function buildAgentHandle(hostSessionId, agentId, budgetState) {
  const surface = { nodes: [] };
  const session = {
    id: hostSessionId,
    agentId,
    ...(agentId !== 'main' ? { subagentId: agentId } : {}),
    requestContext: () => ({ contextWindow: budgetState.contextWindow }),
    surface,
    eventAt: (node) => node,
    snapshotEvents: () => [...surface.nodes],
  };
  return {
    id: agentId,
    agentId,
    ...(agentId !== 'main' ? { subagentId: agentId } : {}),
    inbox: { nextTurn: [], nextStep: [] },
    session,
  };
}

function buildCordisContext({ root, budgetState, logs }) {
  const listeners = new Map();
  const disposers = [];
  const compactionEntry = { options: { id: COMPACTION_ROW, config: {} } };
  const tokenMeter = {
    measure: () => ({ totalTokens: budgetState.usedTokens }),
  };
  const configEditor = {
    entries: () => [compactionEntry],
    async edit(entry, updater) {
      await Promise.resolve();
      entry.options.config = updater(entry.options.config ?? {});
      return entry.options.config;
    },
  };
  const fs = createLocalHostFs(root);
  const workingDirectory = {
    async ensure() {
      await Promise.resolve();
      return root;
    },
  };
  const services = new Map([
    ['tokenMeter', tokenMeter],
    ['configEditor', configEditor],
    ['fs', fs],
    ['workingDirectory', workingDirectory],
  ]);

  const ctx = {
    fs,
    workingDirectory,
    tokenMeter,
    configEditor,
    logger: {
      info: (msg) => logs.push({ level: 'info', message: String(msg) }),
      warn: (msg) => logs.push({ level: 'warn', message: String(msg) }),
      error: (msg) => logs.push({ level: 'error', message: String(msg) }),
    },
    get: (serviceName) => services.get(serviceName),
    on(eventName, handler) {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
      return () => {
        const idx = list.indexOf(handler);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return cleanup;
    },
    inject(_deps, callback) {
      return callback(ctx);
    },
  };

  return { ctx, listeners, disposers };
}

async function runMiddlewareChain(handlers, payload, terminal) {
  let index = -1;
  const dispatch = async (pos) => {
    if (pos <= index) throw new Error('pre-step next() called multiple times');
    index = pos;
    if (pos >= handlers.length) return await terminal();
    return await handlers[pos](payload, () => dispatch(pos + 1));
  };
  return await dispatch(0);
}

function parsePortFromOrigin(originUrl) {
  try {
    const parsed = new URL(originUrl);
    return Number(parsed.port) || 8787;
  } catch {
    return 8787;
  }
}

/** Create a high-fidelity Cordis host simulator wrapping HostService, attachContext, and toolDefinitions. */
export async function createCordisSimulator({
  workspace,
  origin = null,
  port = null,
  headed = false,
  idleTtlMs = null,
  contextWindow = 128_000,
  initialUsedTokens = 0,
  sessionId = null,
  agentId = 'main',
  env = {},
} = {}) {
  if (!workspace) throw new Error('createCordisSimulator 需要提供 workspace 目录');
  const root = resolve(workspace);
  mkdirSync(root, { recursive: true });

  let managed = null;
  let respawnCount = 0;
  if (!origin) {
    managed = await bootManagedDashboard({ root, port, headed, idleTtlMs, env });
  }
  const spec = origin
    ? { origin: origin.replace(/\/+$/, ''), port: parsePortFromOrigin(origin), workspace: root }
    : managed.spec;

  const logs = [];
  const budgetState = {
    contextWindow: Math.max(1000, Number(contextWindow) || 128_000),
    usedTokens: Math.max(0, Number(initialUsedTokens) || 0),
  };
  const resolvedSessionId = sessionId ?? `session-cordis-${randomUUID()}`;
  const { ctx, listeners, disposers } = buildCordisContext({ root, budgetState, logs });
  const service = new HostService(spec, {
    workspace: root,
    fs: ctx.fs,
    workingDirectory: ctx.workingDirectory,
    runtimeContext: runtimeContext(spec),
  });
  attachContext(ctx, service);
  const tools = Object.fromEntries(
    toolDefinitions(service, ctx).map((definition) => [definition.name, definition]),
  );

  const agents = new Map();
  const turns = new Map();
  const getOrCreateAgent = (targetId = agentId) => {
    const cleanId = String(targetId || agentId || 'main').trim() || 'main';
    if (!agents.has(cleanId)) {
      agents.set(cleanId, buildAgentHandle(resolvedSessionId, cleanId, budgetState));
      turns.set(cleanId, 0);
    }
    return agents.get(cleanId);
  };
  const mainAgent = getOrCreateAgent(agentId);
  const transcript = join(root, 'cordis-simulator-transcript.jsonl');
  let sequence = 0;

  function setUsedTokens(tokens) {
    budgetState.usedTokens = Math.max(0, Math.trunc(Number(tokens) || 0));
    return contextBudget(mainAgent, ctx);
  }

  async function callTool(
    name,
    args = {},
    { agentId: subId = null, subagentId = null, signal = null, throwOnError = false } = {},
  ) {
    const resolvedAgentId = subId ?? subagentId ?? agentId;
    const definition = tools[name];
    if (!definition) {
      const missingErr = Object.assign(new Error(`未知宿主工具：${name}`), { code: 'unknown_tool' });
      if (throwOnError) throw missingErr;
      return {
        ok: false,
        isError: true,
        tool: name,
        agentId: resolvedAgentId,
        code: 'unknown_tool',
        error: missingErr,
        value: null,
        parsed: null,
        jsonBody: null,
        trailer: '',
        text: `Error: ${missingErr.message}`,
      };
    }

    const activeAgent = getOrCreateAgent(resolvedAgentId);
    const exec = {
      agent: activeAgent,
      signal: signal ?? new AbortController().signal,
      arguments: args,
    };
    const started = Date.now();
    let value;
    try {
      value = await definition.execute(args, exec);
    } catch (error) {
      if (throwOnError) throw error;
      const errText = `Error: ${error?.message ?? String(error)}`;
      let finalized = null;
      if (typeof definition.finalizeContent === 'function') {
        finalized = definition.finalizeContent(exec, {
          isError: true,
          error: { info: { code: error?.code } },
          content: [{ type: 'text', text: errText }],
        });
      }
      sequence += 1;
      appendFileSync(
        transcript,
        `${JSON.stringify({ seq: sequence, ts: new Date(started).toISOString(), agent_id: activeAgent.agentId, tool: name, is_error: true, code: error?.code ?? null })}\n`,
        'utf8',
      );
      return {
        ok: false,
        isError: true,
        tool: name,
        agentId: activeAgent.agentId,
        code: error?.code ?? null,
        error,
        value: null,
        parsed: null,
        jsonBody: null,
        trailer: '',
        text: finalized ? contentToText(finalized) : errText,
      };
    }

    // Strict 2-stage DSH host fidelity verification: fails loud if host contract is broken.
    const clonedValue = assertSnapshotJsonValue(value);
    const rendered = verifyRenderedToolOutput(definition, args, value, clonedValue);
    sequence += 1;
    appendFileSync(
      transcript,
      `${JSON.stringify({ seq: sequence, ts: new Date(started).toISOString(), agent_id: activeAgent.agentId, tool: name, is_error: false })}\n`,
      'utf8',
    );
    return {
      ok: value?.request_state !== 'failed' && value?.ok !== false,
      isError: false,
      tool: name,
      agentId: activeAgent.agentId,
      value,
      parsed: rendered.parsed,
      jsonBody: rendered.jsonBody,
      trailer: rendered.trailer,
      text: rendered.directText,
      clonedText: rendered.clonedText,
      content: rendered.content,
      budget: contextBudget(activeAgent, ctx),
      fidelity: {
        snapshotJsonValid: true,
        structuredCloneLossless: true,
        renderJsonParsable: true,
        fingerprintFallbackIdentical: rendered.directText === rendered.clonedText,
      },
    };
  }

  async function runPreStep({
    turn = null,
    agentId: subId = null,
    subagentId = null,
    messages = [],
    commitToSurface = true,
    signal = null,
  } = {}) {
    const activeAgent = getOrCreateAgent(subId ?? subagentId ?? agentId);
    const nextTurn = turn ?? (turns.get(activeAgent.agentId) ?? 0) + 1;
    turns.set(activeAgent.agentId, nextTurn);
    const handlers = listeners.get('agent/pre-step') ?? [];
    const decision = await runMiddlewareChain(
      handlers,
      {
        agent: activeAgent,
        turn: nextTurn,
        signal: signal ?? new AbortController().signal,
      },
      async () => {
        await Promise.resolve();
        return { kind: 'accept', messages: [...messages] };
      },
    );
    const injected =
      decision.messages.findLast((entry) => entry?.source?.kind === 'autoskill-context') ?? null;
    if (commitToSurface && injected) {
      const nodes = activeAgent.session.surface.nodes;
      const tailKey = nodes.at(-1)?.data?.source?.context_key;
      if (tailKey !== injected.source?.context_key) {
        nodes.push({ type: 'user/message', data: injected });
      }
    }
    const text = injected?.content?.[0]?.text ?? '';
    return {
      turn: nextTurn,
      agentId: activeAgent.agentId,
      decision,
      messages: decision.messages,
      injected,
      text,
      hasCompactionRecovery: text.includes('[压缩恢复状态]'),
      budget: contextBudget(activeAgent, ctx),
    };
  }

  function triggerHostCompaction({
    keepRecentNodes = 0,
    newUsedTokens = 12_000,
    agentId: subId = null,
    subagentId = null,
  } = {}) {
    const activeAgent = getOrCreateAgent(subId ?? subagentId ?? agentId);
    const nodes = activeAgent.session.surface.nodes;
    const keep = Math.max(0, Math.trunc(keepRecentNodes));
    const retained =
      keep > 0
        ? nodes
            .filter((node) => node?.data?.source?.kind !== 'autoskill-context')
            .slice(-keep)
        : [];
    nodes.length = 0;
    nodes.push(...retained);
    budgetState.usedTokens = Math.max(0, Math.trunc(newUsedTokens));
    return {
      agentId: activeAgent.agentId,
      retainedNodes: nodes.length,
      usedTokens: budgetState.usedTokens,
      budget: contextBudget(activeAgent, ctx),
    };
  }

  function spawnSubagent(subagentId) {
    const cleanId = String(subagentId || '').trim();
    if (!cleanId || cleanId === 'main') {
      throw new Error('spawnSubagent 需要非空的独立 subagentId（不能为 main）');
    }
    const subAgent = getOrCreateAgent(cleanId);
    return {
      agentId: cleanId,
      hostSessionId: resolvedSessionId,
      agent: subAgent,
      get contextWindow() {
        return budgetState.contextWindow;
      },
      callTool: (toolName, toolArgs = {}, opts = {}) =>
        callTool(toolName, toolArgs, { ...opts, agentId: cleanId }),
      runPreStep: (opts = {}) => runPreStep({ ...opts, agentId: cleanId }),
      triggerHostCompaction: (opts = {}) => triggerHostCompaction({ ...opts, agentId: cleanId }),
      setUsedTokens,
      getSurfaceNodes: () => [...subAgent.session.surface.nodes],
    };
  }

  async function killAndRespawnDashboard() {
    if (!managed) {
      throw new Error('外部传入的 origin 未由模拟器托管子进程，不支持 killAndRespawnDashboard');
    }
    const previousPort = managed.spec.port;
    await terminateManagedChild(managed, true);
    managed = await bootManagedDashboard({
      root,
      port: previousPort,
      headed,
      idleTtlMs,
      env,
    });
    respawnCount += 1;
    return {
      origin: managed.spec.origin,
      pid: managed.child.pid,
      respawnCount,
    };
  }

  async function close() {
    while (disposers.length > 0) {
      const dispose = disposers.pop();
      try {
        dispose();
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (managed) {
      await terminateManagedChild(managed, false);
    }
  }

  return {
    ctx,
    service,
    tools,
    agent: mainAgent,
    hostSessionId: resolvedSessionId,
    workspace: root,
    get contextWindow() {
      return budgetState.contextWindow;
    },
    get origin() {
      return managed ? managed.spec.origin : spec.origin;
    },
    get pid() {
      return managed?.child?.pid ?? null;
    },
    get respawnCount() {
      return respawnCount;
    },
    managedProcess: Boolean(managed),
    logs,
    transcript,
    callTool,
    runPreStep,
    triggerHostCompaction,
    spawnSubagent,
    setUsedTokens,
    getUsedTokens: () => budgetState.usedTokens,
    setContextWindow(win) {
      budgetState.contextWindow = Math.max(1000, Math.trunc(Number(win) || 128_000));
      return contextBudget(mainAgent, ctx);
    },
    getBudget: (subId = null) => contextBudget(getOrCreateAgent(subId ?? agentId), ctx),
    killAndRespawnDashboard,
    close,
  };
}
