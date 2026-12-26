// Auto-discovering API performance & payload size audit.
// Discovers GET /api/* routes from DashboardApp.routes and UI api(...) calls automatically.
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir } from './lib/fs-utils.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = join(ROOT, 'skills', 'autoskill', 'app');

const SKIP_PATH_RE = /(?:^\/api\/(?:events|state-revision|diagnostics|failure-context)|\/(?:download|error-pack|export|report|script|raw)$|\/files\/|\{file_|\{name\}|\{kind\}|\{diagnostic_id\}|\{batch_id\}|\{request_id\}|\{attempt_id\}|\{execution_attempt_id\})/;

const DEFAULT_COLD_MS = 1000;
const DEFAULT_WARM_MS = 100;
const DEFAULT_MAX_BYTES = 128 * 1024;
const HEAVY_MATRIX_BYTES = 1024 * 1024;

import type { Server } from 'node:http';

interface SeedContext {
  projectId?: string;
  caseId?: string | null;
  runId?: string | null;
  folderId?: string | null;
  taskId?: string | null;
  candidateId?: string | null;
  accountId?: string | null;
  platformId?: string | null;
  environmentId?: string | null;
  reportId?: string | null;
}

function walkJs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function discoverUiQueries(): Map<string, string> {
  const uiJsDir = join(APP_DIR, 'ui', 'js');
  const queries = new Map<string, string>();
  for (const file of walkJs(uiJsDir)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bapi\(\s*[`'"]([^`'"]+)[`'"]/g)) {
      const raw = match[1];
      if (!raw) continue;
      const qIdx = raw.indexOf('?');
      if (qIdx === -1) continue;
      const base = raw.slice(0, qIdx).replace(/\$\{[^}]+\}/g, '*');
      const query = raw.slice(qIdx).replace(/\$\{[^}]+\}/g, '');
      if (base.startsWith('/') && query.length > 1 && !queries.has(base)) {
        queries.set(`/api${base}`, query);
      }
    }
  }
  return queries;
}

function checkUiSummaryOnlyGuard(): string[] {
  const errors: string[] = [];
  for (const rel of ['pages/dashboard.js', 'pages/cases.js', 'pages/runs.js']) {
    const text = readFileSync(join(APP_DIR, 'ui', 'js', rel), 'utf8');
    for (const match of text.matchAll(/coverage\/matrix([^\s`'")}]*)/g)) {
      const tail = match[1] ?? '';
      if (!tail.includes('summary_only=1')) {
        errors.push(`ui/js/${rel}: calls coverage/matrix${tail} without summary_only=1`);
      }
    }
  }
  return errors;
}

function resolveTemplate(path: string, ctx: SeedContext, uiQueries: Map<string, string>): string | null {
  let resolved = path;
  const replacements: Record<string, string | null | undefined> = {
    '{project_id}': ctx.projectId,
    '{case_id}': ctx.caseId,
    '{run_id}': ctx.runId,
    '{candidate_id}': ctx.candidateId,
    '{folder_id}': ctx.folderId,
    '{task_id}': ctx.taskId,
    '{account_id}': ctx.accountId,
    '{platform_id}': ctx.platformId,
    '{environment_id}': ctx.environmentId,
    '{report_id}': ctx.reportId,
  };
  for (const [token, value] of Object.entries(replacements)) {
    if (resolved.includes(token)) {
      if (!value) return null;
      resolved = resolved.replaceAll(token, encodeURIComponent(value));
    }
  }
  if (/\{[^}]+\}/.test(resolved)) return null;
  const patternKey = path.replace(/\{[^}]+\}/g, '*');
  const query = uiQueries.get(path) || uiQueries.get(patternKey) || '';
  return `${resolved}${query}`;
}

interface ProjectSummary {
  id: string;
  cases?: { total?: number };
}

interface DemoModuleLike {
  install: () => Promise<unknown>;
}

interface ProjectsModuleLike {
  listProjects: () => ProjectSummary[];
  cases: (projectId: string, opts: { activeOnly: boolean }) => Array<{ id?: string }>;
}

async function seedIfEmpty(base: string, demoMod: DemoModuleLike, projectsMod: ProjectsModuleLike): Promise<SeedContext> {
  const existing = projectsMod.listProjects();
  if (!existing.length) {
    await demoMod.install();
  }
  const list = projectsMod.listProjects();
  const project = list.find((p) => (p.cases?.total ?? 0) > 0) || list[0];
  if (!project) return {};
  const projectId = project.id;
  const cases = projectsMod.cases(projectId, { activeOnly: false });
  const caseId = cases[0]?.id || null;
  const runsRes = (await (await fetch(`${base}/api/runs?limit=1`)).json()) as { items?: Array<{ id?: string }> };
  const runId = runsRes.items?.[0]?.id || null;
  const foldersRes = (await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/folders`)).json()) as { folders?: Array<{ id?: string }> };
  const folderId = foldersRes.folders?.[0]?.id || null;
  const tasksRes = (await (await fetch(`${base}/api/tasks`)).json()) as { items?: Array<{ id?: string }> };
  const taskId = tasksRes.items?.[0]?.id || null;
  return { projectId, caseId, runId, folderId, taskId };
}

function budgetFor(routePath: string, targetUrl: string): { coldMs: number; warmMs: number; maxBytes: number } {
  const isHeavyMatrix = (routePath.endsWith('/coverage/matrix') && !targetUrl.includes('summary_only=1'))
    || routePath.endsWith('/coverage/gaps')
    || routePath.endsWith('/inventory');
  return {
    coldMs: DEFAULT_COLD_MS,
    warmMs: DEFAULT_WARM_MS,
    maxBytes: isHeavyMatrix ? HEAVY_MATRIX_BYTES : DEFAULT_MAX_BYTES,
  };
}

async function hit(base: string, path: string): Promise<{ status: number; ms: number; bytes: number }> {
  const started = performance.now();
  const res = await fetch(`${base}${path}`);
  const body = await res.text();
  return { status: res.status, ms: Math.round(performance.now() - started), bytes: Buffer.byteLength(body, 'utf8') };
}

async function main(): Promise<void> {
  const liveMode = process.argv.includes('--live');
  const runAudit = async (): Promise<void> => {
    let srv: Server | undefined;
    let teardown: (() => Promise<void>) | undefined;
    try {
      const appMod = await import('../skills/autoskill/app/autoskill/server/app.mts');
      const demoMod = (await import('../skills/autoskill/app/autoskill/demo.mts')) as unknown as DemoModuleLike;
      const projectsMod = (await import('../skills/autoskill/app/autoskill/projects.mts')) as unknown as ProjectsModuleLike;

      const app = appMod.createApp(0, { startWorker: false });
      const lifespan = app.lifespan as (instance?: unknown) => Promise<() => Promise<void>>;
      teardown = await lifespan(app);
      srv = createServer((req, res) => { void app.handle(req, res); });
      await new Promise<void>((r) => { srv?.listen(0, '127.0.0.1', r); });
      const addr = srv.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind server port');
      const base = `http://127.0.0.1:${addr.port}`;

      const ctx = await seedIfEmpty(base, demoMod, projectsMod);
      const uiQueries = discoverUiQueries();
      const discovered = (app.routes as Array<{ methods?: Set<string>; path: string; query?: Record<string, { default?: unknown } | undefined> }>)
        .filter((r) => {
          if (!r.methods?.has('GET') || !r.path.startsWith('/api/') || SKIP_PATH_RE.test(r.path)) return false;
          const schema = r.query || {};
          return !Object.values(schema).some((spec) => spec && spec.default === undefined && !uiQueries.has(r.path));
        })
        .map((r) => r.path);

      const targets: Array<{ routePath: string; url: string }> = [];
      for (const routePath of discovered) {
        const url = resolveTemplate(routePath, ctx, uiQueries);
        if (!url) continue;
        targets.push({ routePath, url });
        if (routePath.endsWith('/coverage/matrix') && !url.includes('summary_only=1')) {
          targets.push({ routePath, url: `${url}${url.includes('?') ? '&' : '?'}summary_only=1` });
        }
      }

      const failures = [...checkUiSummaryOnlyGuard()];
      for (const { routePath, url } of targets) {
        const cold = await hit(base, url);
        const warm1 = await hit(base, url);
        const warm2 = await hit(base, url);
        const warmMs = Math.min(warm1.ms, warm2.ms);
        const warmBytes = warm2.bytes;
        const budget = budgetFor(routePath, url);
        const okStatus = (cold.status >= 200 && cold.status < 400) || cold.status === 422;
        const okCold = cold.ms <= budget.coldMs;
        const okWarm = warmMs <= budget.warmMs;
        const okBytes = warmBytes <= budget.maxBytes;
        const tag = okStatus && okCold && okWarm && okBytes ? 'PASS' : 'FAIL';
        const kb = (warmBytes / 1024).toFixed(1);
        process.stdout.write(`[${tag}] ${url.padEnd(62)} cold=${String(cold.ms).padStart(4)}ms warm=${String(warmMs).padStart(3)}ms size=${kb.padStart(6)}KB status=${cold.status}\n`);
        if (tag === 'FAIL') {
          failures.push(`${url}: status=${cold.status} cold=${cold.ms}ms(limit ${budget.coldMs}) warm=${warmMs}ms(limit ${budget.warmMs}) bytes=${warmBytes}(limit ${budget.maxBytes})`);
        }
      }

      if (failures.length) {
        process.stderr.write(`\nAPI perf/size audit failed (${failures.length}):\n- ${failures.join('\n- ')}\n`);
        process.exitCode = 1;
      } else {
        process.stdout.write(`\nAPI Perf Audit: ${targets.length}/${targets.length} endpoints passed.\n`);
      }
    } finally {
      if (srv?.listening) {
        srv.closeIdleConnections?.();
        await new Promise<void>((resolveClose) => {
          srv!.close(() => resolveClose());
        });
      }
      if (teardown) await teardown();
    }
  };
  if (liveMode) {
    await runAudit();
  } else {
    await withTempDir('autoskill-api-perf-', async (tempRoot: string) => {
      const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
      process.env.AUTOSKILL_WORKSPACE = tempRoot;
      try {
        await runAudit();
      } finally {
        if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
        else process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
      }
    });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack || err.message) : String(err)}\n`);
  process.exitCode = 1;
});
