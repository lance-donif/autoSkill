// Thin pure-JavaScript DeepSeek Harness (DSH 0.2–0.4) plugin host adapter for autoSkill Blood.
// Blood (autoskill-blood) remains the single business backend; zero TypeScript is required.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(PLUGIN_DIR, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
const UI_PROXY_PREFIX = '/autoskill-ui';
const UI_EMBED_PATH = `${UI_PROXY_PREFIX}/?embed=1#/dashboard`;
const UI_PROXY_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MAX_PROXY_BODY_BYTES = 16 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };
const ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT',
  'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'HOMEPATH', 'HOMEDRIVE',
  'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR',
  'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'ComSpec',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SHELL',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'NO_PROXY', 'no_proxy',
  'BLOOD_HOME',
  'AUTOSKILL_ROOT', 'AUTOSKILL_UI_DIR', 'AUTOSKILL_DATA_DIR',
  'AUTOSKILL_NODE_BIN', 'AUTOSKILL_BROWSER_PATH', 'AUTOSKILL_MARROW_BIN',
  'AUTOSKILL_BLOOD_BIN', 'AUTOSKILL_HOST_TOKEN',
  'AUTOSKILL_BROWSER_CLI_BIN', 'AUTOSKILL_PW_SESSION', 'AUTOSKILL_ALLOW_PROXY',
  'AUTOSKILL_BROWSER_HEADLESS', 'AUTOSKILL_LOG_LEVEL',
  'AUTOSKILL_RG_BIN',
  'AUTOSKILL_AI_MODE', 'AUTOSKILL_AI_BASE_URL', 'AUTOSKILL_AI_MODEL',
  'AUTOSKILL_AI_TIMEOUT_MS', 'AUTOSKILL_AI_ALLOWED_HOSTS',
  'AUTOSKILL_STORE_MODE', 'AUTOSKILL_VERSION_READ_MODE',
  'AUTOSKILL_EVIDENCE_VIEW_MODE', 'AUTOSKILL_TASK_WORKER_MODE',
];

export const name = 'dsh-plugin-autoskill';

function validateConfig(input) {
  const raw = {};
  for (const key of ['host', 'port', 'workspace', 'autoStart', 'startupTimeoutMs']) {
    const value = input?.[key];
    raw[key] = typeof value?.get === 'function' ? value.get() : value;
  }
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : DEFAULT_HOST;
  const rawPort = raw.port === undefined || raw.port === null ? DEFAULT_PORT : Number(raw.port);
  if (!Number.isInteger(rawPort) || rawPort < 1024 || rawPort > 65535) {
    throw new Error(`autoSkill 配置无效：port 须为 1024–65535 的整数（收到 ${String(raw.port)}）`);
  }
  if (![DEFAULT_HOST, 'localhost'].includes(host)) throw new Error('autoSkill 仅支持本机回环地址');
  const out = { host: DEFAULT_HOST, port: rawPort };
  if (typeof raw.workspace === 'string' && raw.workspace.trim()) out.workspace = resolve(raw.workspace.trim());
  if (raw.autoStart === false) out.autoStart = false;
  if (raw.startupTimeoutMs !== undefined && raw.startupTimeoutMs !== null) {
    const timeoutMs = Number(raw.startupTimeoutMs);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error(`autoSkill 配置无效：startupTimeoutMs 须为正整数（收到 ${String(raw.startupTimeoutMs)}）`);
    }
    out.startupTimeoutMs = timeoutMs;
  }
  return out;
}

export const Config = Object.assign(validateConfig, {
  '~standard': {
    version: 1,
    vendor: 'dsh-plugin-autoskill',
    validate(value) {
      try {
        return { value: validateConfig(value) };
      } catch (err) {
        return { issues: [{ message: err instanceof Error ? err.message : String(err) }] };
      }
    },
  },
});

function resolveBloodBinary() {
  const exe = process.platform === 'win32' ? 'autoskill.exe' : 'autoskill';
  const legacyExe = process.platform === 'win32' ? 'autoskill-blood.exe' : 'autoskill-blood';
  const skillDir = join(PACKAGE_ROOT, 'autoSkill');
  const candidates = [
    process.env.AUTOSKILL_BLOOD_BIN,
    process.env.AUTOSKILL_BIN,
    join(skillDir, exe),
    join(skillDir, legacyExe),
    join(PACKAGE_ROOT, exe),
    join(PACKAGE_ROOT, legacyExe),
  ].filter(Boolean);
  for (const cand of candidates) {
    if (existsSync(cand)) return { command: cand, prefix: [] };
  }
  // Source checkout without a native build: fall back to the Blood toolchain.
  const bloodName = process.platform === 'win32' ? 'blood.exe' : 'blood';
  const pathDirs = (process.env.PATH || process.env.Path || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter(Boolean);
  const searchDirs = [
    ...pathDirs,
    process.env.BLOOD_HOME ? join(process.env.BLOOD_HOME, 'bin') : null,
    process.env.BLOOD_HOME,
  ].filter(Boolean);
  for (const dir of searchDirs) {
    const found = join(dir, bloodName);
    if (existsSync(found)) {
      if (existsSync(join(PACKAGE_ROOT, 'workspace.blood'))) {
        return { command: found, prefix: ['run', 'autoskill_bin.main', '--'] };
      }
      break;
    }
  }
  return null;
}

export function buildRuntimeEnv(workspace, hostToken) {
  const env = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const allowProxy = process.env.AUTOSKILL_ALLOW_PROXY === '1';
  if (allowProxy) {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  const mergeNoProxy = (raw) => {
    const parts = String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
    for (const lb of ['127.0.0.1', 'localhost', '::1']) {
      if (!parts.some(p => p.toLowerCase() === lb)) parts.push(lb);
    }
    return parts.join(',');
  };
  env.NO_PROXY = mergeNoProxy(process.env.NO_PROXY ?? process.env.no_proxy);
  env.no_proxy = mergeNoProxy(process.env.no_proxy ?? process.env.NO_PROXY);
  if (hostToken === '') {
    delete env.AUTOSKILL_HOST_TOKEN;
  } else {
    const configuredToken =
      typeof hostToken === 'string' && hostToken.trim()
        ? hostToken.trim()
        : typeof env.AUTOSKILL_HOST_TOKEN === 'string' && env.AUTOSKILL_HOST_TOKEN.trim()
          ? env.AUTOSKILL_HOST_TOKEN.trim()
          : '';
    env.AUTOSKILL_HOST_TOKEN = configuredToken || randomBytes(32).toString('hex');
  }
  const skillDir = join(PACKAGE_ROOT, 'autoSkill');
  env.AUTOSKILL_ROOT = env.AUTOSKILL_ROOT || (existsSync(skillDir) ? skillDir : PACKAGE_ROOT);
  const skillUiDir = join(skillDir, 'frontend');
  const repoUiDir = join(PACKAGE_ROOT, 'frontend');
  if (!env.AUTOSKILL_UI_DIR) {
    if (existsSync(skillUiDir)) env.AUTOSKILL_UI_DIR = skillUiDir;
    else if (existsSync(repoUiDir)) env.AUTOSKILL_UI_DIR = repoUiDir;
  }
  if (workspace) env.AUTOSKILL_DATA_DIR = workspace;

  const target =
    process.platform === 'win32'
      ? 'win-x64'
      : process.arch === 'arm64'
        ? 'linux-arm64'
        : 'linux-x64';
  const skillVendorDir = join(skillDir, 'vendor', target);
  const repoVendorDir = join(PACKAGE_ROOT, 'vendor', target);
  const vendorDir = existsSync(skillVendorDir) ? skillVendorDir : repoVendorDir;
  if (existsSync(vendorDir)) {
    const nodeDir = process.platform === 'win32' ? join(vendorDir, 'node') : join(vendorDir, 'node', 'bin');
    const nodeBin = join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
    if (existsSync(nodeBin)) env.AUTOSKILL_NODE_BIN = env.AUTOSKILL_NODE_BIN || nodeBin;

    const vendorBinDir = join(vendorDir, 'bin');
    const pathSep = process.platform === 'win32' ? ';' : ':';
    const extraPath = [existsSync(vendorBinDir) ? vendorBinDir : '', existsSync(nodeDir) ? nodeDir : ''].filter(Boolean);
    if (extraPath.length > 0) {
      env.PATH = `${extraPath.join(pathSep)}${env.PATH ? pathSep + env.PATH : ''}`;
    }
    const abName = process.platform === 'win32' ? 'agent-browser.exe' : 'agent-browser';
    const abBin = join(vendorBinDir, abName);
    if (!env.AUTOSKILL_BROWSER_CLI_BIN && existsSync(abBin)) env.AUTOSKILL_BROWSER_CLI_BIN = abBin;

    const chromeRoot = join(vendorDir, 'chrome');
    if (!env.AUTOSKILL_BROWSER_PATH && existsSync(chromeRoot)) {
      const chromeExeName = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
      for (const entry of readdirSync(chromeRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('chrome-')) continue;
        const cand = join(chromeRoot, entry.name, chromeExeName);
        if (existsSync(cand)) {
          env.AUTOSKILL_BROWSER_PATH = cand;
          break;
        }
      }
    }
  }
  const marrowExe = process.platform === 'win32' ? 'marrow_run.exe' : 'marrow_run';
  for (const marrowPath of [join(skillDir, marrowExe), join(PACKAGE_ROOT, marrowExe)]) {
    if (!env.AUTOSKILL_MARROW_BIN && existsSync(marrowPath)) {
      env.AUTOSKILL_MARROW_BIN = marrowPath;
      break;
    }
  }
  if (process.platform === 'win32' && !env.AUTOSKILL_BROWSER_CLI_BIN && process.env.APPDATA) {
    const npmAb = join(process.env.APPDATA, 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe');
    if (existsSync(npmAb)) env.AUTOSKILL_BROWSER_CLI_BIN = npmAb;
  }
  return env;
}

export function probeServer(cfg, timeoutMs = 5000, hostToken = '') {
  const hasWorkspace = typeof cfg.workspace === 'string' && cfg.workspace.trim().length > 0;
  const expectedRoot = hasWorkspace ? resolve(cfg.workspace) : null;
  const reqOptions = { host: cfg.host, port: cfg.port, path: '/api/data/status', method: 'GET', agent: false };
  if (hostToken) reqOptions.headers = { Authorization: `Bearer ${hostToken}` };
  return new Promise((done) => {
    const req = httpRequest(
      reqOptions,
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {
          body += chunk;
          if (body.length > 32768) req.destroy(new Error('response too large'));
        });
        res.on('error', () => done('occupied'));
        res.on('end', () => {
          try {
            const data = JSON.parse(body);
            const valid = res.statusCode === 200 && data.ok === true && data.store === 'bsqlite'
              && typeof data.root === 'string' && data.root.trim().length > 0 && Boolean(data.data_id)
              && expectedRoot !== null && resolve(data.root) === expectedRoot;
            done(valid ? 'ready' : 'occupied');
          } catch { done('occupied'); }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('status timeout')));
    req.on('error', e => done(e.code === 'ECONNREFUSED' ? 'offline' : 'occupied'));
    req.end();
  });
}

function registerSkill(ctx, cfg) {
  const directory = join(PACKAGE_ROOT, 'autoSkill');
  const path = join(directory, 'SKILL.md');
  const text = readFileSync(path, 'utf8');
  const parts = text.split(/^---\r?$/m);
  const description = parts[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (!description || !parts[2]) throw new Error('Invalid autoSkill metadata');
  let parsedDescription;
  try {
    parsedDescription = JSON.parse(description);
  } catch (err) {
    throw new Error(
      `Invalid autoSkill metadata: ${path} frontmatter "description" must be a single-line JSON double-quoted string (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const entry = join(directory, process.platform === 'win32' ? 'autoskill.exe' : 'autoskill');
  const workspace = cfg.workspace || process.env.AUTOSKILL_DATA_DIR;
  const binding = workspace ? '调用前将 AUTOSKILL_DATA_DIR 设置为 ' + JSON.stringify(workspace) + '。' : '';
  return ctx.skills.register({
    name: 'autoskill', path, source: 'bundled', description: parsedDescription,
    content: '本机 CLI 入口为 ' + JSON.stringify(entry) + '。' + binding + '\n' + parts.slice(2).join('---'),
    resourceBase: { kind: 'directory', path: directory },
  });
}

function sendJson(res, statusCode, payload) {
  res?.setHeader?.('Cache-Control', 'no-store');
  if (typeof res?.json === 'function') {
    res.status?.(statusCode);
    res.json(payload);
    return;
  }
  if (res) res.statusCode = statusCode;
  res?.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res?.end?.(JSON.stringify(payload));
}

export function stopChild(child, timeoutMs = 2000) {
  if (!child || child.exitCode !== null || child.killed) return;
  const hasPid = Number.isInteger(child.pid) && child.pid > 0;
  const isPosix = process.platform !== 'win32';
  const sendSignal = (signal) => {
    if (isPosix && hasPid) {
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        // Fall through to direct child.kill if group signal fails.
      }
    }
    try {
      child.kill(signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!sendSignal('SIGTERM')) return;
  const timer = setTimeout(() => {
    if (child.exitCode !== null) return;
    if (!isPosix && hasPid) {
      try {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        });
        return;
      } catch {
        // Fall through to direct SIGKILL.
      }
    }
    sendSignal('SIGKILL');
  }, timeoutMs);
  timer.unref?.();
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_RECENT_LOGS = 40;

function createServerLogSink(workspace, logger, onListening) {
  const logsDir = join(workspace, 'logs');
  const logPath = join(logsDir, 'autoskill-server.jsonl');
  const recent = [];
  let dirReady = false;
  let listeningFired = false;

  const maybeNotifyListening = (line) => {
    if (listeningFired || typeof onListening !== 'function') return;
    let matched = /"event"\s*:\s*"listening"/.test(line);
    if (!matched && line.trimStart().startsWith('{')) {
      try {
        matched = JSON.parse(line)?.event === 'listening';
      } catch {
        // ignore non-JSON stdout line
      }
    }
    if (matched) {
      listeningFired = true;
      try { onListening(); } catch { /* ignore listener error */ }
    }
  };

  const ensureDir = () => {
    if (dirReady) return true;
    try {
      mkdirSync(logsDir, { recursive: true });
      dirReady = true;
      return true;
    } catch {
      return false;
    }
  };

  const rotateIfNeeded = () => {
    try {
      if (existsSync(logPath) && statSync(logPath).size >= MAX_LOG_BYTES) {
        renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      // best-effort log rotation
    }
  };

  const record = (stream, level, rawText) => {
    const clean = redactSensitiveText(String(rawText ?? '')).trim();
    if (!clean) return;
    const entry = { ts: new Date().toISOString(), stream, level, msg: clean };
    const line = `[${entry.ts.slice(11, 19)}] [${level.toUpperCase()}] [${stream}] ${clean}`;
    recent.push(line);
    if (recent.length > MAX_RECENT_LOGS) recent.shift();
    if (ensureDir()) {
      try {
        rotateIfNeeded();
        appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // never crash host plugin on log write error
      }
    }
    if (level === 'error' || level === 'warn') {
      logger?.warn?.(`dsh-plugin-autoskill: ${clean}`);
    } else if (stream === 'plugin') {
      logger?.info?.(`dsh-plugin-autoskill: ${clean}`);
    }
  };

  const attachStream = (readable, streamName, defaultLevel) => {
    if (!readable || typeof readable.on !== 'function') return;
    let buf = '';
    readable.setEncoding?.('utf8');
    readable.on('data', (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line.trim()) {
          const lvl = streamName === 'stderr' || /"error"\s*:|error|panic|failed/i.test(line) ? 'warn' : defaultLevel;
          record(streamName, lvl, line);
          if (streamName === 'stdout') maybeNotifyListening(line);
        }
        nl = buf.indexOf('\n');
      }
      if (buf.length > 16384) {
        record(streamName, defaultLevel, buf);
        buf = '';
      }
    });
    readable.on('end', () => {
      if (buf.trim()) {
        record(streamName, defaultLevel, buf);
        if (streamName === 'stdout') maybeNotifyListening(buf);
        buf = '';
      }
    });
  };

  return {
    logPath,
    record,
    getRecent: (limit = 20) => recent.slice(-limit),
    attachChild: (child) => {
      attachStream(child?.stdout, 'stdout', 'info');
      attachStream(child?.stderr, 'stderr', 'warn');
    },
  };
}

function extractRawTarget(rawUrl) {
  const str = String(rawUrl || '');
  return str.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
}

function hasUnsafeProxyPath(pathPart) {
  if (!pathPart || pathPart.includes('\0') || pathPart.includes('\\') || pathPart.includes('..') || pathPart.includes('//')) {
    return true;
  }
  if (/%2e|%2f|%5c|%00/i.test(pathPart)) return true;
  try {
    const decoded = decodeURIComponent(pathPart);
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..') || decoded.includes('//')) {
      return true;
    }
    if (/%2e|%2f|%5c|%00/i.test(decoded)) return true;
  } catch {
    return true;
  }
  return false;
}

function isAllowedUiProxyPath(upstreamPath) {
  return (
    upstreamPath === '/' ||
    upstreamPath === '/index.html' ||
    upstreamPath.startsWith('/css/') ||
    upstreamPath.startsWith('/js/') ||
    upstreamPath.startsWith('/vendor/') ||
    upstreamPath.startsWith('/api/')
  );
}

function resolveUiProxyTarget(rawUrl) {
  const rawTarget = extractRawTarget(rawUrl);
  const hashIdx = rawTarget.indexOf('#');
  const noHash = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
  const qIdx = noHash.indexOf('?');
  const rawPath = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  const rawQuery = qIdx >= 0 ? noHash.slice(qIdx) : '';
  if (rawQuery.includes('\0') || /[\r\n]/.test(rawQuery)) {
    return { ok: false, status: 403, reason: 'invalid_ui_proxy_query' };
  }
  if (hasUnsafeProxyPath(rawPath)) {
    return { ok: false, status: 403, reason: 'invalid_ui_proxy_path' };
  }
  let upstreamPath;
  if (rawPath === UI_PROXY_PREFIX) {
    return { ok: true, redirect: `${UI_PROXY_PREFIX}/${rawQuery}` };
  }
  if (rawPath === `${UI_PROXY_PREFIX}/`) {
    upstreamPath = '/';
  } else if (rawPath.startsWith(`${UI_PROXY_PREFIX}/`)) {
    upstreamPath = rawPath.slice(UI_PROXY_PREFIX.length);
  } else {
    return { ok: false, status: 403, reason: 'ui_proxy_path_forbidden' };
  }
  if (hasUnsafeProxyPath(upstreamPath) || !isAllowedUiProxyPath(upstreamPath)) {
    return { ok: false, status: 403, reason: 'ui_proxy_path_forbidden' };
  }
  return { ok: true, upstreamPath: upstreamPath + rawQuery };
}

function rewriteProxiedCsp(value) {
  if (typeof value !== 'string' || !value) return value;
  return value.replace(/frame-ancestors\s+'none'/gi, "frame-ancestors 'self'");
}

function collectHopByHopNames(headersObj) {
  const blocked = new Set(HOP_BY_HOP_HEADERS);
  const connVal = typeof headersObj?.get === 'function'
    ? headersObj.get('connection')
    : headersObj?.connection;
  if (typeof connVal === 'string') {
    for (const part of connVal.split(',')) {
      const name = part.trim().toLowerCase();
      if (name) blocked.add(name);
    }
  }
  return blocked;
}

function forwardUiProxyRequest({ cfg, method, upstreamPath, reqHeaders, reqBody, hostToken }) {
  const blockedReq = collectHopByHopNames(reqHeaders);
  const readHeader = (k) => (typeof reqHeaders?.get === 'function'
    ? reqHeaders.get(k)
    : reqHeaders?.[k] ?? reqHeaders?.[k.toLowerCase()]);
  const outHeaders = { host: `${cfg.host}:${cfg.port}` };
  for (const key of ['accept', 'accept-language', 'content-type', 'cache-control', 'if-none-match', 'if-modified-since', 'idempotency-key', 'x-autoskill-token', 'authorization']) {
    if (blockedReq.has(key)) continue;
    const val = readHeader(key);
    if (val !== undefined && val !== null && val !== '') outHeaders[key] = String(val);
  }
  if (hostToken && !outHeaders.authorization) {
    outHeaders.authorization = `Bearer ${hostToken}`;
  }
  const hasBody = reqBody && reqBody.length > 0 && method !== 'GET' && method !== 'HEAD';
  if (hasBody) outHeaders['content-length'] = String(reqBody.length);

  return new Promise((done, reject) => {
    const req = httpRequest(
      { host: cfg.host, port: cfg.port, path: upstreamPath, method, headers: outHeaders, agent: false },
      (upstreamRes) => {
        const chunks = [];
        let total = 0;
        upstreamRes.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_PROXY_BODY_BYTES) {
            req.destroy(new Error('upstream response too large'));
            return;
          }
          chunks.push(chunk);
        });
        upstreamRes.on('error', reject);
        upstreamRes.on('end', () => {
          const blockedRes = collectHopByHopNames(upstreamRes.headers);
          const headers = {};
          for (const [k, v] of Object.entries(upstreamRes.headers || {})) {
            const lower = k.toLowerCase();
            if (blockedRes.has(lower) || lower === 'content-length' || v === undefined) continue;
            if (lower === 'content-security-policy') {
              headers['Content-Security-Policy'] = Array.isArray(v)
                ? v.map(rewriteProxiedCsp).join(', ')
                : rewriteProxiedCsp(String(v));
            } else {
              headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
            }
          }
          done({
            status: upstreamRes.statusCode || 502,
            statusText: upstreamRes.statusMessage || '',
            headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.setTimeout(15_000, () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    if (hasBody) req.write(reqBody);
    req.end();
  });
}

function readNodeRequestBody(req, method) {
  if (method === 'GET' || method === 'HEAD' || !req) return Promise.resolve(null);
  if (typeof req.on !== 'function' || req.readableEnded) {
    if (req.body === undefined || req.body === null) return Promise.resolve(null);
    if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
    if (typeof req.body === 'string') return Promise.resolve(Buffer.from(req.body, 'utf8'));
    return Promise.resolve(Buffer.from(JSON.stringify(req.body), 'utf8'));
  }
  return new Promise((done, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_PROXY_BODY_BYTES) {
        reject(new Error('request_body_too_large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('error', reject);
    req.on('end', () => done(total > 0 ? Buffer.concat(chunks) : null));
  });
}

export function apply(ctx, rawConfig) {
  const cfg = validateConfig(rawConfig);
  const dashboardOrigin = `http://${cfg.host}:${cfg.port}`;
  const hostToken =
    typeof process.env.AUTOSKILL_HOST_TOKEN === 'string' && process.env.AUTOSKILL_HOST_TOKEN.trim()
      ? process.env.AUTOSKILL_HOST_TOKEN.trim()
      : '';
  const effectiveWorkspace = cfg.workspace
    ? cfg.workspace
    : process.env.AUTOSKILL_DATA_DIR
      ? resolve(process.env.AUTOSKILL_DATA_DIR)
      : join(tmpdir(), 'autoskill-blood-data');
  const childProbeCfg = { ...cfg, workspace: effectiveWorkspace };
  let listeningWoken = false;
  let wakeWaiter = null;
  const notifyWake = () => {
    if (wakeWaiter) {
      const fn = wakeWaiter;
      wakeWaiter = null;
      fn();
    }
  };
  const logSink = createServerLogSink(effectiveWorkspace, ctx?.logger, () => {
    listeningWoken = true;
    notifyWake();
  });
  const startupTimeoutMs = cfg.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  let disposed = false;
  let routeRegistered = false;
  let webServerRouteRegistered = false;
  let managedChild = null;
  let serverState = 'starting';

  const trackEffect = (fn, label) => ctx.effect(fn, label);
  const status = async () => {
    // A manually started service or a slow first compilation can become ready later.
    if (!disposed && serverState !== 'starting') {
      serverState = await probeServer(managedChild ? childProbeCfg : cfg, 1000, hostToken);
    }
    return { dashboard_origin: dashboardOrigin, status: serverState };
  };
  const checkHostBoundary = (req, { skipBearer = false } = {}) => {
    if (!req) return { ok: false, status: 401, reason: 'invalid_host_token' };
    const headers = req.headers;
    const readHeader = (k) => (typeof headers?.get === 'function' ? headers.get(k) : headers?.[k] ?? headers?.[k.toLowerCase()]);
    const hostHdr = readHeader('host');
    const originHdr = readHeader('origin');
    const secFetchSite = readHeader('sec-fetch-site');
    const remote = req.socket?.remoteAddress || req.ip;
    const hostName = typeof hostHdr === 'string' ? hostHdr.replace(/:\d+$/, '') : undefined;
    if (hostName && !isLoopbackAddress(hostName)) return { ok: false, status: 403, reason: 'non_loopback_host' };
    if (originHdr && !isLoopbackAddress(originHdr)) return { ok: false, status: 403, reason: 'non_loopback_origin' };
    if (typeof secFetchSite === 'string' && secFetchSite.trim() && !['same-origin', 'none'].includes(secFetchSite.trim().toLowerCase())) {
      return { ok: false, status: 403, reason: 'cross_site_request' };
    }
    if (remote && !isLoopbackAddress(remote)) return { ok: false, status: 403, reason: 'non_loopback_remote' };
    if (hostToken && !skipBearer) {
      const auth = readHeader('authorization');
      const tokenHdr = readHeader('x-autoskill-token') || (typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined);
      if (!verifyHostToken(tokenHdr, hostToken)) {
        return { ok: false, status: 401, reason: 'invalid_host_token' };
      }
    }
    return { ok: true };
  };
  const safeStatus = async () => {
    const payload = await status();
    return {
      dashboard_origin: redactSensitiveText(payload.dashboard_origin),
      embed_path: UI_EMBED_PATH,
      status: redactSensitiveText(payload.status),
      log_path: redactSensitiveText(logSink.logPath),
      recent_logs: logSink.getRecent(20),
    };
  };
  const uiProxyNodeHandler = async (req, res, boundaryOpts) => {
    const check = checkHostBoundary(req, boundaryOpts);
    if (!check.ok) return sendJson(res, check.status ?? 403, { error: check.reason });
    const method = String(req.method || 'GET').toUpperCase();
    if (!UI_PROXY_METHODS.includes(method)) {
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }
    const rawUrl = req.originalUrl || (typeof req.url === 'string' ? req.url : '');
    const resolved = resolveUiProxyTarget(rawUrl);
    if (!resolved.ok) return sendJson(res, resolved.status, { error: resolved.reason });
    if (resolved.redirect) {
      if (res) res.statusCode = 302;
      res?.setHeader?.('Cache-Control', 'no-store');
      res?.setHeader?.('Location', resolved.redirect);
      res?.end?.();
      return;
    }
    let reqBody;
    try {
      reqBody = await readNodeRequestBody(req, method);
    } catch {
      return sendJson(res, 413, { error: 'request_body_too_large' });
    }
    try {
      const upstream = await forwardUiProxyRequest({
        cfg,
        method,
        upstreamPath: resolved.upstreamPath,
        reqHeaders: req.headers,
        reqBody,
        hostToken,
      });
      const isNullBody = method === 'HEAD' || [101, 204, 205, 304].includes(upstream.status);
      if (res) res.statusCode = upstream.status;
      for (const [k, v] of Object.entries(upstream.headers)) {
        res?.setHeader?.(k, v);
      }
      if (!isNullBody) res?.setHeader?.('Content-Length', String(upstream.body.length));
      res?.end?.(isNullBody ? undefined : upstream.body);
    } catch {
      sendJson(res, 502, { error: 'ui_upstream_unavailable' });
    }
  };
  const registerWebServerProxy = (host) => {
    if (disposed || webServerRouteRegistered) return;
    const webServer = host?.webServer;
    if (typeof webServer?.register !== 'function') return;
    const cleanup = webServer.register({
      kind: 'prefix',
      path: UI_PROXY_PREFIX,
      auth: 'required',
      handler: (req, res, peer) => {
        if (peer?.principal?.kind !== 'owner') {
          res?.writeHead?.(403, { 'Cache-Control': 'no-store' });
          res?.end?.('forbidden');
          return;
        }
        return uiProxyNodeHandler(req, res, { skipBearer: true });
      },
    });
    webServerRouteRegistered = true;
    logSink.record('plugin', 'info', `webServer prefix ${UI_PROXY_PREFIX} registered`);
    return () => {
      webServerRouteRegistered = false;
      if (typeof cleanup === 'function') cleanup();
    };
  };
  const registerHostRoute = (host) => {
    if (disposed || routeRegistered) return;
    const connection = host.connection?.fetch;
    const registrar = connection ? null : (host.server?.get ? host.server : host.web);
    if (!connection?.register && !registrar?.get) return;
    const cleanups = [];
    if (connection?.register) {
      cleanups.push(connection.register({
        path: '/api/autoskill.host', methods: ['GET'], requestBody: 'buffered',
        fetch: async (req) => {
          const check = checkHostBoundary(req);
          if (!check.ok) return Response.json({ error: check.reason }, { status: check.status ?? 403, headers: NO_STORE_HEADERS });
          return Response.json(await safeStatus(), { headers: NO_STORE_HEADERS });
        },
      }));
    } else {
      cleanups.push(registrar.get('/api/autoskill.host', async (req, res) => {
        const check = checkHostBoundary(req);
        if (!check.ok) return sendJson(res, check.status ?? 403, { error: check.reason });
        return sendJson(res, 200, await safeStatus());
      }));
      if (typeof registrar.use === 'function') {
        try {
          cleanups.push(registrar.use(UI_PROXY_PREFIX, (req, res) => {
            if (!req.originalUrl && typeof req.url === 'string' && !req.url.startsWith(UI_PROXY_PREFIX)) {
              req.originalUrl = `${UI_PROXY_PREFIX}${req.url.startsWith('/') ? '' : '/'}${req.url}`;
            }
            return uiProxyNodeHandler(req, res);
          }));
        } catch {
          // fall through if mount syntax unsupported
        }
      } else {
        for (const proxyPath of [UI_PROXY_PREFIX, `${UI_PROXY_PREFIX}/*`]) {
          for (const methodName of ['get', 'head', 'post', 'put', 'patch', 'delete']) {
            if (typeof registrar[methodName] !== 'function') continue;
            try {
              cleanups.push(registrar[methodName](proxyPath, uiProxyNodeHandler));
            } catch {
              // wildcard syntax unsupported on this DSH version
            }
          }
        }
      }
    }
    routeRegistered = true;
    return () => {
      routeRegistered = false;
      for (const cleanup of cleanups.reverse()) {
        if (typeof cleanup === 'function') cleanup();
      }
    };
  };
  if (typeof ctx.inject === 'function') {
    for (const dep of ['connection', 'server', 'web']) {
      try {
        ctx.inject([dep], (scope) => {
          const cleanup = registerHostRoute(scope);
          if (cleanup) scope.effect(() => cleanup, `autoskill: host route (${dep})`);
        });
      } catch {
        // optional host registrar absent on this DSH version
      }
    }
    try {
      ctx.inject(['webServer'], (scope) => {
        const cleanup = registerWebServerProxy(scope);
        if (cleanup) scope.effect(() => cleanup, 'autoskill: webServer UI proxy');
      });
    } catch {
      // optional webServer service absent on older DSH versions
    }
    try {
      ctx.inject(['skills'], (scope) => scope.effect(() => registerSkill(scope, cfg), 'autoskill: CLI skill'));
    } catch {
      // optional skills service absent on older DSH versions
    }
  } else {
    trackEffect(() => registerHostRoute(ctx), 'autoskill: host route');
    if (ctx.webServer) trackEffect(() => registerWebServerProxy(ctx), 'autoskill: webServer UI proxy');
    if (ctx.skills) trackEffect(() => registerSkill(ctx, cfg), 'autoskill: CLI skill');
  }

  trackEffect(() => {
    let active = true;
    const sleepInterruptible = (ms, child) => {
      if (ms <= 0 || !active || disposed || managedChild !== child) return Promise.resolve();
      if (listeningWoken) {
        listeningWoken = false;
        return Promise.resolve();
      }
      return new Promise((r) => {
        const done = () => {
          clearTimeout(timer);
          listeningWoken = false;
          r();
        };
        const timer = setTimeout(() => {
          if (wakeWaiter === done) wakeWaiter = null;
          r();
        }, ms);
        wakeWaiter = done;
      });
    };
    (async () => {
      const existing = await probeServer(childProbeCfg, 1500, hostToken);
      if (!active || disposed) return;
      if (existing !== 'offline' || cfg.autoStart === false) {
        serverState = existing;
        if (existing === 'occupied') {
          logSink.record('plugin', 'warn', `端口 ${cfg.port} 已被其他服务或不同数据目录占用`);
        } else if (existing === 'ready') {
          logSink.record('plugin', 'info', `复用已运行服务 ${dashboardOrigin}`);
        }
        return;
      }
      const launcher = resolveBloodBinary();
      if (!launcher) {
        if (active && !disposed) serverState = 'stopped';
        logSink.record('plugin', 'warn', `autoskill-blood binary not found; expecting external service at ${dashboardOrigin}`);
        return;
      }
      if (!active || disposed) return;
      const args = [...launcher.prefix, 'ui', String(cfg.port), '0', effectiveWorkspace];
      const spawnEnv = buildRuntimeEnv(effectiveWorkspace, hostToken);
      if (launcher.prefix.length === 0) {
        spawnEnv.AUTOSKILL_BLOOD_BIN = launcher.command;
      }
      listeningWoken = false;
      logSink.record('plugin', 'info', `spawning ${launcher.command} ${args.join(' ')}`);
      const child = spawn(launcher.command, args, {
        cwd: PACKAGE_ROOT,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      managedChild = child;
      logSink.attachChild(child);
      child.on('exit', (code, signal) => {
        logSink.record('plugin', code === 0 ? 'info' : 'warn', `autoskill-blood exited (code=${String(code)}, signal=${String(signal)})`);
        if (managedChild === child) {
          managedChild = null;
          if (!disposed) serverState = 'stopped';
          notifyWake();
        }
      });
      child.on('error', (err) => {
        if (managedChild === child) {
          managedChild = null;
          serverState = 'failed';
          notifyWake();
        }
        logSink.record('plugin', 'error', `failed to start autoskill-blood: ${err.message}`);
      });
      const deadline = Date.now() + startupTimeoutMs;
      for (let i = 0; active && !disposed && managedChild === child; i += 1) {
        const probeTimeoutMs = Math.max(1, Math.min(2000, deadline - Date.now()));
        const result = await probeServer(childProbeCfg, probeTimeoutMs, hostToken);
        if (!active || disposed || managedChild !== child) return;
        if (result === 'ready') {
          serverState = 'ready';
          logSink.record('plugin', 'info', `Blood dashboard ready at ${dashboardOrigin}`);
          return;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          serverState = 'failed';
          logSink.record('plugin', 'warn', `startup probe timed out after ${startupTimeoutMs}ms at ${dashboardOrigin}`);
          const staleChild = managedChild;
          managedChild = null;
          stopChild(staleChild);
          return;
        }
        await sleepInterruptible(Math.min(i < 20 ? 100 : 500, remainingMs), child);
      }
    })().catch(err => {
      if (!disposed) serverState = 'failed';
      logSink.record('plugin', 'error', err.message);
    });

    return () => {
      active = false;
      disposed = true;
      notifyWake();
      const child = managedChild;
      managedChild = null;
      stopChild(child);
      serverState = 'stopped';
    };
  }, 'autoskill: blood dashboard lifecycle');
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1', '[::1]']);

export function isLoopbackAddress(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  if (LOOPBACK_HOSTS.has(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function verifyHostToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function resolveScopedPath(baseDir, candidate) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    throw new Error('autoSkill 路径边界无效：缺少 baseDir');
  }
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) {
    throw new Error('autoSkill 路径无效：已拒绝访问');
  }
  const base = resolve(baseDir);
  const target = resolve(base, candidate);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error('autoSkill 路径越界：已拒绝访问');
  }
  return target;
}

export function redactSensitiveText(input) {
  if (typeof input !== 'string' || !input) return '';
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/((?:AUTOSKILL_HOST_TOKEN|x-autoskill-token|authorization)\s*[:=]\s*['"]?)[^\s'",;&]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|access_token|api_key|apikey|password|secret)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
}

export function buildArtifactRetentionPolicy(projectId, workspace, retentionDays = 14) {
  const safeProjectId = String(projectId ?? '').trim().replace(/[^A-Za-z0-9_-]+/g, '_');
  if (!safeProjectId || safeProjectId === '.' || safeProjectId === '..') {
    throw new Error('autoSkill 项目 ID 无效');
  }
  const days = Number.isInteger(retentionDays) ? Math.min(Math.max(retentionDays, 1), 365) : 14;
  const artifactsDir = resolveScopedPath(workspace, join('artifacts', safeProjectId));
  return {
    project_id: safeProjectId,
    artifacts_dir: artifactsDir,
    screenshots_dir: resolveScopedPath(artifactsDir, 'screenshots'),
    logs_dir: resolveScopedPath(artifactsDir, 'logs'),
    traces_dir: resolveScopedPath(artifactsDir, 'traces'),
    retention_days: days,
    redact: true,
  };
}

export function validateHostRequest({
  host,
  origin,
  token,
  expectedToken,
  targetPath,
  workspace,
  allowExternal = false,
} = {}) {
  if (allowExternal) return { ok: false, reason: 'external_operation_denied' };
  if (host !== undefined && !isLoopbackAddress(host)) return { ok: false, reason: 'non_loopback_host' };
  if (origin !== undefined && !isLoopbackAddress(origin)) return { ok: false, reason: 'non_loopback_origin' };
  if (!verifyHostToken(token, expectedToken)) return { ok: false, reason: 'invalid_host_token' };
  if (targetPath !== undefined) {
    try {
      const resolvedPath = resolveScopedPath(workspace, targetPath);
      return { ok: true, resolvedPath };
    } catch {
      return { ok: false, reason: 'path_out_of_scope' };
    }
  }
  return { ok: true };
}

