// Standalone runtime/package verification and diagnostics extracted from cli.mts to break SCC #2.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import * as browserConfig from './browser-config.mts';
import { isDirectory, isFile, isInside, readJsonStrict, sha256File } from './files.mts';
import * as paths from './paths.mts';
import * as platforms from './platforms-core.mts';
import * as runner from './runner.mts';
import * as runtimeLog from './runtime-log.mts';

type Rec = Record<string, unknown>;

const STATIC_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'Error');
}

export function verify(): Rec & { ok: boolean } {
  const manifestFile = join(paths.VENDOR, 'runtime-manifest.json');
  if (!isFile(manifestFile)) throw new Error('没有找到随包运行时清单；verify 只适用于完整离线包');
  const manifestObj = readJsonStrict(manifestFile) as Rec;
  const manifest = (manifestObj.files && typeof manifestObj.files === 'object' ? manifestObj.files : {}) as Rec;
  const missing: string[] = [];
  const changed: string[] = [];
  const vendorRoot = resolve(paths.VENDOR);
  for (const [name, expected] of Object.entries(manifest)) {
    const file = resolve(vendorRoot, name);
    if (!isInside(vendorRoot, file) || !isFile(file)) {
      missing.push(name);
    } else if (sha256File(file) !== expected) {
      changed.push(name);
    }
  }
  return { ok: !missing.length && !changed.length, files: Object.keys(manifest).length, missing: missing.slice(0, 20), changed: changed.slice(0, 20) };
}

async function launchCheck(): Promise<Record<string, string>> {
  const site = join(paths.SKILL, 'examples', 'ticket-desk', 'web');
  const server = createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0] ?? '/';
    const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const file = resolve(site, rel);
    if (!isInside(resolve(site), file) || !isFile(file)) {
      res.writeHead(404).end();
      return;
    }
    const body = readFileSync(file);
    res.writeHead(200, { 'Content-Type': STATIC_MIME[extname(file)] || 'application/octet-stream', 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;
  const config = { base_url: base, allowed_origins: [base], timeout_seconds: 20 };
  const report: Record<string, string> = {};
  try {
    for (const engine of runner.ENGINES) {
      let driver: { reset: () => Promise<unknown>; goto: (u: string) => Promise<unknown>; title: () => Promise<string>; close: () => Promise<unknown> } | null = null;
      try {
        driver = (await runner.makeDriver(engine, config)) as unknown as { reset: () => Promise<unknown>; goto: (u: string) => Promise<unknown>; title: () => Promise<string>; close: () => Promise<unknown> } | null;
        if (!driver) continue;
        await driver.reset();
        await driver.goto(base + '/');
        const title = await driver.title();
        report[engine] = title.includes('工单') ? 'ok' : `页面标题不符：${title}`;
      } catch (error) {
        report[engine] = `启动失败：${errMsg(error).slice(0, 1800)}`;
      } finally {
        if (driver) {
          try { await driver.close(); } catch { /* ignore driver close failure */ }
        }
      }
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  return report;
}

export async function doctor(launch = false): Promise<Rec & { ok: boolean }> {
  const platformInfo = platforms.systemInfo();
  const modules = platforms.checkPackages();
  const chrome = browserConfig.chrome();
  const report: Rec & { ok: boolean } = {
    ok: false,
    platform: platformInfo,
    bundled_runtime: isDirectory(paths.VENDOR),
    chrome,
    recorder: 'playwright',
    node: process.versions.node,
    modules,
    workspace: String(paths.workspace()),
    log_file: String(runtimeLog.logPath()),
    network: '不联网、不下载、不检查更新',
  };
  if (process.env.AUTOSKILL_BRIDGE === 'off') {
    report.executed_by = 'autoSkill 后台服务（发起命令的进程在受限沙箱里，已自动转交）';
  }
  const problems = platforms.runtimeProblems(platformInfo as unknown as Parameters<typeof platforms.runtimeProblems>[0]);
  for (const [name, ok] of Object.entries(modules)) {
    if (!ok) problems.push(name);
  }
  if (!chrome) {
    problems.push('chrome');
    report.browser_error = browserConfig.missingChromeMessage();
  }
  if (launch && !problems.length && chrome) {
    const versions = platforms.binaryStatus(chrome) as Rec & { ok?: boolean };
    report.browser_versions = versions;
    if (!versions.ok) problems.push('请查看 browser_versions');
  }
  if (launch && !problems.length) {
    const browserLaunch = await launchCheck();
    report.browser_launch = browserLaunch;
    for (const [engine, result] of Object.entries(browserLaunch)) {
      if (result !== 'ok') problems.push(`${engine} 浏览器`);
    }
  }
  report.ok = problems.length === 0;
  if (problems.length) {
    report.missing = problems;
    report.hint = '请使用匹配系统和 CPU 的完整包；Linux / UOS 先运行 sh setup-linux.sh；缺失的部分不会联网下载';
  }
  return report;
}
