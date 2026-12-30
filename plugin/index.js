// Thin pure-JavaScript DeepSeek Harness (DSH 0.2–0.4) plugin host adapter for autoSkill Blood.
// Blood (autoskill-blood) remains the single business backend; zero TypeScript is required.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(PLUGIN_DIR, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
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
  const exe = process.platform === 'win32' ? 'autoskill-blood.exe' : 'autoskill-blood';
  const candidates = [
    process.env.AUTOSKILL_BLOOD_BIN,
    join(PACKAGE_ROOT, exe),
    join(PACKAGE_ROOT, 'skills', 'autoskill', exe),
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
  const configuredToken =
    typeof hostToken === 'string' && hostToken.trim()
      ? hostToken.trim()
      : typeof env.AUTOSKILL_HOST_TOKEN === 'string' && env.AUTOSKILL_HOST_TOKEN.trim()
        ? env.AUTOSKILL_HOST_TOKEN.trim()
        : '';
  env.AUTOSKILL_HOST_TOKEN = configuredToken || randomBytes(32).toString('hex');
  env.AUTOSKILL_ROOT = env.AUTOSKILL_ROOT || PACKAGE_ROOT;
  const uiDir = join(PACKAGE_ROOT, 'frontend');
  if (!env.AUTOSKILL_UI_DIR && existsSync(uiDir)) env.AUTOSKILL_UI_DIR = uiDir;
  if (workspace) env.AUTOSKILL_DATA_DIR = workspace;

  const target =
    process.platform === 'win32'
      ? 'win-x64'
      : process.arch === 'arm64'
        ? 'linux-arm64'
        : 'linux-x64';
  const vendorDir = join(PACKAGE_ROOT, 'vendor', target);
  if (existsSync(vendorDir)) {
    const nodeBin =
      process.platform === 'win32'
        ? join(vendorDir, 'node', 'node.exe')
        : join(vendorDir, 'node', 'bin', 'node');
    if (existsSync(nodeBin)) env.AUTOSKILL_NODE_BIN = env.AUTOSKILL_NODE_BIN || nodeBin;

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
  const marrowPath = join(PACKAGE_ROOT, marrowExe);
  if (!env.AUTOSKILL_MARROW_BIN && existsSync(marrowPath)) env.AUTOSKILL_MARROW_BIN = marrowPath;
  return env;
}

export function probeServer(cfg, timeoutMs = 5000) {
  const hasWorkspace = typeof cfg.workspace === 'string' && cfg.workspace.trim().length > 0;
  const expectedRoot = hasWorkspace ? resolve(cfg.workspace) : null;
  return new Promise((done) => {
    const req = httpRequest(
      { host: cfg.host, port: cfg.port, path: '/api/data/status', method: 'GET', agent: false },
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
  const directory = join(PACKAGE_ROOT, 'skills', 'autoskill');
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
  const entry = join(directory, process.platform === 'win32' ? 'autoskill.cmd' : 'autoskill');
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

export function apply(ctx, rawConfig) {
  const cfg = validateConfig(rawConfig);
  const dashboardOrigin = `http://${cfg.host}:${cfg.port}`;
  const hostToken =
    typeof process.env.AUTOSKILL_HOST_TOKEN === 'string' && process.env.AUTOSKILL_HOST_TOKEN.trim()
      ? process.env.AUTOSKILL_HOST_TOKEN.trim()
      : randomBytes(32).toString('hex');
  const childProbeCfg = cfg.workspace
    ? cfg
    : { ...cfg, workspace: process.env.AUTOSKILL_DATA_DIR ? resolve(process.env.AUTOSKILL_DATA_DIR) : PACKAGE_ROOT };
  const startupTimeoutMs = cfg.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  let disposed = false;
  let routeRegistered = false;
  let managedChild = null;
  let serverState = 'starting';

  const trackEffect = (fn, label) => ctx.effect(fn, label);
  const status = async () => {
    // A manually started service or a slow first compilation can become ready later.
    if (!disposed && serverState !== 'starting') {
      serverState = await probeServer(managedChild ? childProbeCfg : cfg, 1000);
    }
    return { dashboard_origin: dashboardOrigin, status: serverState };
  };
  const checkHostBoundary = (req) => {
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
    if (hostToken) {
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
      status: redactSensitiveText(payload.status),
    };
  };
  const registerHostRoute = (host) => {
    if (disposed || routeRegistered) return;
    const connection = host.connection?.fetch;
    const registrar = connection ? null : (host.server?.get ? host.server : host.web);
    if (!connection?.register && !registrar?.get) return;
    const cleanup = connection?.register
      ? connection.register({
          path: '/api/autoskill.host', methods: ['GET'], requestBody: 'buffered',
          fetch: async (req) => {
            const check = checkHostBoundary(req);
            if (!check.ok) return Response.json({ error: check.reason }, { status: check.status ?? 403, headers: NO_STORE_HEADERS });
            return Response.json(await safeStatus(), { headers: NO_STORE_HEADERS });
          },
        })
      : registrar.get('/api/autoskill.host', async (req, res) => {
          const check = checkHostBoundary(req);
          if (!check.ok) return sendJson(res, check.status ?? 403, { error: check.reason });
          return sendJson(res, 200, await safeStatus());
        });
    routeRegistered = true;
    return () => {
      routeRegistered = false;
      if (typeof cleanup === 'function') cleanup();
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
      ctx.inject(['skills'], (scope) => scope.effect(() => registerSkill(scope, cfg), 'autoskill: CLI skill'));
    } catch {
      // optional skills service absent on older DSH versions
    }
  } else {
    trackEffect(() => registerHostRoute(ctx), 'autoskill: host route');
    if (ctx.skills) trackEffect(() => registerSkill(ctx, cfg), 'autoskill: CLI skill');
  }

  trackEffect(() => {
    let active = true;
    (async () => {
      const existing = await probeServer(cfg);
      if (!active || disposed) return;
      if (existing !== 'offline' || cfg.autoStart === false) {
        serverState = existing;
        if (existing === 'occupied') ctx.logger?.warn?.('autoSkill 端口已被其他服务或数据目录占用');
        return;
      }
      const launcher = resolveBloodBinary();
      if (!launcher) {
        if (active && !disposed) serverState = 'stopped';
        ctx?.logger?.warn?.(`dsh-plugin-autoskill: autoskill-blood binary not found; expecting external service at ${dashboardOrigin}`);
        return;
      }
      if (!active || disposed) return;
      const args = [...launcher.prefix, 'ui', String(cfg.port)];
      if (cfg.workspace) {
        args.push('0', cfg.workspace);
      }
      const child = spawn(launcher.command, args, {
        cwd: PACKAGE_ROOT,
        env: buildRuntimeEnv(cfg.workspace, hostToken),
        stdio: 'ignore',
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      managedChild = child;
      child.on('exit', () => {
        if (managedChild === child) {
          managedChild = null;
          if (!disposed) serverState = 'stopped';
        }
      });
      child.on('error', (err) => {
        if (managedChild === child) {
          managedChild = null;
          serverState = 'failed';
        }
        ctx?.logger?.warn?.(`dsh-plugin-autoskill: failed to start autoskill-blood: ${err.message}`);
      });
      const deadline = Date.now() + startupTimeoutMs;
      for (let i = 0; active && !disposed && managedChild === child; i += 1) {
        const result = await probeServer(childProbeCfg, 300);
        if (!active || disposed || managedChild !== child) return;
        if (result === 'ready') {
          serverState = 'ready';
          ctx?.logger?.info?.(`dsh-plugin-autoskill: Blood dashboard ready at ${dashboardOrigin}`);
          return;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          serverState = 'failed';
          ctx?.logger?.warn?.(`dsh-plugin-autoskill: startup probe timed out after ${startupTimeoutMs}ms at ${dashboardOrigin}`);
          const staleChild = managedChild;
          managedChild = null;
          stopChild(staleChild);
          return;
        }
        await new Promise((r) => setTimeout(r, Math.min(i < 40 ? 250 : 1000, remainingMs)));
      }
    })().catch(err => {
      if (!disposed) serverState = 'failed';
      ctx.logger?.warn?.(err.message);
    });

    return () => {
      active = false;
      disposed = true;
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

