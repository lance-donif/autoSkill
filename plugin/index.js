// Thin pure-JavaScript DeepSeek Harness (DSH 0.2/0.3) plugin host adapter for autoSkill Blood.
// Blood (autoskill-blood) remains the single business backend; zero TypeScript is required.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(PLUGIN_DIR, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

export const name = 'dsh-plugin-autoskill';

function validateConfig(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : DEFAULT_HOST;
  const rawPort = raw.port === undefined || raw.port === null ? DEFAULT_PORT : Number(raw.port);
  if (!Number.isInteger(rawPort) || rawPort < 1024 || rawPort > 65535) {
    throw new Error(`autoSkill 配置无效：port 须为 1024–65535 的整数（收到 ${String(raw.port)}）`);
  }
  const out = { host, port: rawPort };
  if (typeof raw.workspace === 'string' && raw.workspace.trim()) out.workspace = raw.workspace.trim();
  if (raw.autoStart === false) out.autoStart = false;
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
    if (existsSync(cand)) return cand;
  }
  return null;
}

function buildRuntimeEnv(workspace) {
  const env = { ...process.env };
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

function probeServer(host, port, timeoutMs = 600) {
  return new Promise((done) => {
    const req = httpRequest(
      { host, port, path: '/api/status', method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        done(Boolean(res.statusCode && res.statusCode < 500));
      },
    );
    req.on('error', () => done(false));
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.end();
  });
}

function sendJson(res, statusCode, payload) {
  if (typeof res?.json === 'function') {
    res.status?.(statusCode);
    res.json(payload);
    return;
  }
  if (res) res.statusCode = statusCode;
  res?.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res?.end?.(JSON.stringify(payload));
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  }, 2000);
  timer.unref?.();
}

export function apply(ctx, rawConfig) {
  const cfg = validateConfig(rawConfig);
  const dashboardOrigin = `http://${cfg.host}:${cfg.port}`;
  let disposed = false;
  let routeRegistered = false;
  let managedChild = null;
  let serverState = 'starting';

  const registerHostRoute = (hostCtx) => {
    if (disposed || routeRegistered) return undefined;
    const registrar = hostCtx?.server?.get ? hostCtx.server : hostCtx?.web?.get ? hostCtx.web : null;
    if (!registrar?.get) return undefined;
    routeRegistered = true;
    const handler = (_req, res) => {
      sendJson(res, 200, { dashboard_origin: dashboardOrigin, status: serverState });
    };
    const cleanup = registrar.get('/api/autoskill.host', handler);
    return () => {
      routeRegistered = false;
      if (typeof cleanup === 'function') cleanup();
    };
  };

  const trackEffect = (fn, label) => {
    if (typeof ctx?.effect === 'function') return ctx.effect(fn, label);
    return fn();
  };

  const immediateCleanup = registerHostRoute(ctx);
  if (immediateCleanup) {
    trackEffect(() => immediateCleanup, 'autoskill: host origin route');
  } else if (typeof ctx?.inject === 'function') {
    for (const dep of ['server', 'web']) {
      try {
        ctx.inject([dep], (injected) => {
          const cleanup = registerHostRoute(injected);
          if (cleanup) trackEffect(() => cleanup, `autoskill: host origin route (${dep})`);
        });
      } catch {
        // optional host registrar absent on this DSH version
      }
    }
  } else {
    ctx?.logger?.warn?.(`dsh-plugin-autoskill: no HTTP route registrar available; defaulting UI to ${dashboardOrigin}`);
  }

  trackEffect(() => {
    let active = true;
    (async () => {
      if (cfg.autoStart === false) {
        serverState = 'external';
        return;
      }
      if (await probeServer(cfg.host, cfg.port)) {
        if (active && !disposed) serverState = 'ready';
        return;
      }
      const bin = resolveBloodBinary();
      if (!bin) {
        if (active && !disposed) serverState = 'stopped';
        ctx?.logger?.warn?.(`dsh-plugin-autoskill: autoskill-blood binary not found; expecting external service at ${dashboardOrigin}`);
        return;
      }
      if (!active || disposed) return;
      const args = ['ui', String(cfg.port)];
      if (cfg.workspace) {
        args.push('0', cfg.workspace);
      }
      const child = spawn(bin, args, {
        cwd: PACKAGE_ROOT,
        env: buildRuntimeEnv(cfg.workspace),
        stdio: 'ignore',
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
      for (let i = 0; i < 20 && active && !disposed && managedChild === child; i += 1) {
        if (await probeServer(cfg.host, cfg.port, 300)) {
          serverState = 'ready';
          ctx?.logger?.info?.(`dsh-plugin-autoskill: Blood dashboard ready at ${dashboardOrigin}`);
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    })();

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
