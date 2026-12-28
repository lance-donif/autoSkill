// Thin pure-JavaScript DeepSeek Harness (DSH 0.2–0.4) plugin host adapter for autoSkill Blood.
// Blood (autoskill-blood) remains the single business backend; zero TypeScript is required.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(PLUGIN_DIR, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export const name = 'dsh-plugin-autoskill';

function validateConfig(input) {
  const raw = {};
  for (const key of ['host', 'port', 'workspace', 'autoStart']) {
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

function probeServer(cfg, timeoutMs = 5000) {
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
              && typeof data.root === 'string' && data.root && data.data_id
              && (!cfg.workspace || resolve(data.root) === cfg.workspace);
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

  const trackEffect = (fn, label) => ctx.effect(fn, label);
  const status = async () => {
    // A manually started service or a slow first compilation can become ready later.
    if (!disposed && serverState !== 'starting') serverState = await probeServer(cfg, 1000);
    return { dashboard_origin: dashboardOrigin, status: serverState };
  };
  const registerHostRoute = (host) => {
    if (disposed || routeRegistered) return;
    const connection = host.connection?.fetch;
    const registrar = connection ? null : (host.server?.get ? host.server : host.web);
    if (!connection?.register && !registrar?.get) return;
    const cleanup = connection?.register
      ? connection.register({
          path: '/api/autoskill.host', methods: ['GET'], requestBody: 'buffered',
          fetch: async () => Response.json(await status(), { headers: NO_STORE_HEADERS }),
        })
      : registrar.get('/api/autoskill.host', async (_req, res) => sendJson(res, 200, await status()));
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
      for (let i = 0; active && !disposed && managedChild === child; i += 1) {
        const result = await probeServer(cfg, 300);
        if (!active || disposed || managedChild !== child) return;
        if (result === 'ready') {
          serverState = 'ready';
          ctx?.logger?.info?.(`dsh-plugin-autoskill: Blood dashboard ready at ${dashboardOrigin}`);
          return;
        }
        await new Promise((r) => setTimeout(r, i < 40 ? 250 : 1000));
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
