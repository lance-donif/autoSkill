import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { chromium, type APIRequestContext, type BrowserContext, type Page } from 'playwright';

import {
  DEFAULT_VIEWPORT,
  loadProjectConfig,
  resolveBrowserSettings,
  resolveIgnoreHttpsErrors,
  type EnvConfig,
  type ProjectConfig,
} from './config.js';
import { StateStore, type CaseResultInput } from './db.js';
import { lintCaseSource } from './guardrails.js';
import { exportSpecsToExcel } from './spec.js';

export class RunContext {
  public readonly api: APIRequestContext;
  public readonly rand: string;

  constructor(
    public readonly project: ProjectConfig,
    public readonly env: EnvConfig,
    public readonly browserContext: BrowserContext,
    public readonly page: Page,
    private readonly shared: Map<string, unknown>,
  ) {
    this.api = browserContext.request;
    this.rand = crypto.randomBytes(4).toString('hex');
  }

  uiUrl(subpath = ''): string {
    if (/^https?:\/\//.test(subpath)) return subpath;
    return subpath ? `${this.env.uiBaseUrl}/${subpath.replace(/^\/+/, '')}` : this.env.uiBaseUrl;
  }

  apiUrl(subpath = ''): string {
    if (/^https?:\/\//.test(subpath)) return subpath;
    return subpath ? `${this.env.apiBaseUrl}/${subpath.replace(/^\/+/, '')}` : this.env.apiBaseUrl;
  }

  var(key: string, fallback?: unknown): unknown {
    return key in this.env.vars ? this.env.vars[key] : fallback;
  }

  secret(key: string): string {
    if (!(key in this.project.secrets)) {
      throw new Error(`Missing secret '${key}' in .env.local or AUTOSKILL_SECRET_${key}`);
    }
    return this.project.secrets[key];
  }

  share(key: string, value: unknown): void {
    this.shared.set(key, value);
  }

  get<T = unknown>(key: string): T {
    if (!this.shared.has(key)) throw new Error(`Missing shared variable '${key}'`);
    return this.shared.get(key) as T;
  }
}

export async function explorePage(projectDir: string, targetUrl = '', envName?: string) {
  const root = path.resolve(projectDir);
  const cfg = loadProjectConfig(root);
  const env = cfg.environments[envName || cfg.defaultEnv];
  const bset = resolveBrowserSettings(root, { headed: false });
  const url = targetUrl
    ? (/^https?:\/\//.test(targetUrl) ? targetUrl : `${env.uiBaseUrl}/${targetUrl.replace(/^\/+/, '')}`)
    : env.uiBaseUrl;

  const browser = await chromium.launch({
    headless: true,
    ...(bset.executablePath ? { executablePath: bset.executablePath } : {}),
    args: ['--no-sandbox', `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`],
  });
  const apiCalls: Array<{ method: string; url: string; status: number }> = [];
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: resolveIgnoreHttpsErrors(env, url),
      viewport: { ...DEFAULT_VIEWPORT },
    });
    const page = await context.newPage();
    page.on('response', (resp) => {
      if (resp.request().resourceType() === 'xhr' || resp.request().resourceType() === 'fetch') {
        apiCalls.push({ method: resp.request().method(), url: resp.url(), status: resp.status() });
      }
    });
    await page.goto(url, { timeout: env.timeoutMs, waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(800);
    const title = await page.title();
    const controls = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a,button,input,select,textarea,[role="button"]'))
        .slice(0, 80)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            id: el.id || '',
            name: el.getAttribute('name') || '',
            text: ((el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute('placeholder') || '').trim().slice(0, 60),
            href: el.getAttribute('href') || '',
            visible: r.width > 0 && r.height > 0,
          };
        }),
    );
    return { url: page.url(), title, viewport: '1920x1080', controlsCount: controls.length, controls, apiCalls: apiCalls.slice(0, 40) };
  } finally {
    await browser.close();
  }
}

export async function runVerify(
  projectDir: string,
  opts: { envName?: string; scope?: 'all' | 'draft' | 'verified'; promote?: boolean; headed?: boolean } = {},
) {
  const root = path.resolve(projectDir);
  const cfg = loadProjectConfig(root);
  const env = cfg.environments[opts.envName || cfg.defaultEnv];
  const bset = resolveBrowserSettings(root, { headed: opts.headed });
  const scope = opts.scope || 'all';
  const promote = opts.promote ?? true;

  const dirs: string[] = [];
  if (scope === 'all' || scope === 'verified') dirs.push(path.join(root, 'cases', 'verified'));
  if (scope === 'all' || scope === 'draft') dirs.push(path.join(root, 'cases', 'draft'));
  const files = dirs.flatMap((d) =>
    fs.existsSync(d) ? fs.readdirSync(d).filter((f) => /\.(m?js)$/.test(f)).sort().map((f) => path.join(d, f)) : [],
  );

  const runId = `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const evDir = path.join(root, '.autoskill', 'evidence', runId);
  fs.mkdirSync(evDir, { recursive: true });

  const results: CaseResultInput[] = [];
  const shared = new Map<string, unknown>();

  const browser = await chromium.launch({
    headless: !bset.headed,
    ...(bset.executablePath ? { executablePath: bset.executablePath } : {}),
    args: ['--no-sandbox', `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`],
  });

  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: resolveIgnoreHttpsErrors(env),
      viewport: { ...DEFAULT_VIEWPORT },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(env.timeoutMs);

    for (const file of files) {
      const isDraft = path.basename(path.dirname(file)) === 'draft';
      const lintErrors = lintCaseSource(fs.readFileSync(file, 'utf8'), path.basename(file));
      if (lintErrors.length) {
        results.push({
          caseId: path.basename(file, path.extname(file)),
          title: path.basename(file),
          module: 'Lint',
          priority: 'P1',
          status: 'blocked',
          durationMs: 0,
          message: lintErrors.join('; '),
        });
        continue;
      }

      const mod = await import(`${pathToFileURL(file).href}?v=${Date.now()}`);
      const meta = mod.meta || {};
      const testFns = Object.entries(mod).filter(([k, v]) => k.startsWith('test_') && typeof v === 'function') as Array<[string, (ctx: RunContext) => Promise<void>]>;
      let filePassed = true;

      for (const [fnName, fn] of testFns) {
        const caseId = String(meta.id || fnName.replace(/^test_/, '').toUpperCase());
        const ctx = new RunContext(cfg, env, context, page, shared);
        const c0 = performance.now();
        let status: CaseResultInput['status'] = 'pass';
        let message = 'OK';
        let evidencePath = '';
        try {
          await fn(ctx);
        } catch (err: any) {
          status = 'fail';
          filePassed = false;
          message = err?.message || String(err);
          const shot = path.join(evDir, `${caseId}.png`);
          try {
            await page.screenshot({ path: shot });
            evidencePath = shot;
          } catch {
            // ignore screenshot error
          }
        }
        results.push({
          caseId,
          title: String(meta.title || fnName),
          module: String(meta.module || 'General'),
          priority: String(meta.priority || 'P1'),
          expected: String(meta.expected || ''),
          status,
          durationMs: Math.round(performance.now() - c0),
          message,
          evidencePath,
        });
      }

      if (promote && isDraft && filePassed && testFns.length > 0) {
        const dest = path.join(root, 'cases', 'verified', path.basename(file));
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(file, dest);
      }
    }
  } finally {
    await browser.close();
  }

  const durationMs = Math.round(performance.now() - t0);
  const finishedAt = new Date().toISOString();
  const store = new StateStore(path.join(root, '.autoskill', 'state.db'));
  store.recordRun({ runId, projectId: cfg.project, envName: env.name, startedAt, finishedAt, durationMs, results });
  store.close();

  const statusMap = Object.fromEntries(results.map((r) => [r.caseId, { status: r.status, message: r.message }]));
  const excelPath = await exportSpecsToExcel(root, cfg.project, statusMap);

  const pass = results.filter((r) => r.status === 'pass').length;
  const fail = results.filter((r) => r.status === 'fail').length;
  const blocked = results.filter((r) => r.status === 'blocked').length;
  return { ok: fail === 0 && blocked === 0, runId, project: cfg.project, env: env.name, viewport: '1920x1080', durationMs, total: results.length, pass, fail, blocked, excelPath, results };
}
