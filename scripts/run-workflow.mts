// CLI runner for scripted multi-phase Dynamic Workflows (built-in verify preset or custom .mjs workflow).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runWorkflow, type WorkflowContext } from '../skills/autoskill/app/autoskill/dynamic-workflow.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CHECK_VERDICT_SCHEMA = {
  type: 'object',
  required: ['step', 'ok', 'duration_ms'],
  properties: {
    step: { type: 'string' },
    ok: { type: 'boolean' },
    duration_ms: { type: 'integer', minimum: 0 },
    detail: { type: 'string' },
  },
  additionalProperties: false,
};

interface StepVerdict {
  step: string;
  ok: boolean;
  duration_ms: number;
  detail?: string;
}

function spawnStep(step: string, args: string[], signal?: AbortSignal): Promise<StepVerdict> {
  const t0 = performance.now();
  return new Promise<StepVerdict>((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const onAbort = (): void => {
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (error: Error) => {
      signal?.removeEventListener('abort', onAbort);
      rejectDone(error);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      const ms = Math.round(performance.now() - t0);
      if (code !== 0) {
        const msg = (Buffer.concat(err).toString('utf8') || Buffer.concat(out).toString('utf8')).trim().slice(-600);
        rejectDone(new Error(`${step} failed (exit ${code}): ${msg}`));
        return;
      }
      resolveDone({ step, ok: true, duration_ms: ms });
    });
  });
}

function discoverChangedFiles(): string[] {
  const res = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .flatMap((line) => line.slice(3).trim().split(' -> '))
    .map((item) => item.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
}

async function builtinVerifyWorkflow(ctx: WorkflowContext): Promise<{ changed_count: number; audits: number; tests: StepVerdict }> {
  await ctx.phase('Discover');
  const changed = discoverChangedFiles();
  ctx.log(`changed_files=${changed.length}`);

  await ctx.phase('Parallel Audit');
  const checks: Array<[string, string[]]> = [
    ['meta-rules', ['scripts/check-rules.mts', '--meta-only']],
    ['node24-smoke', ['scripts/node24-smoke.mts']],
    ['code-review', ['scripts/code-review.mts', 'check', '--skip-rule', 'state-delivery']],
    ['skill-audit', ['scripts/audit-skill-full.mts', '--skip-unit-suites']],
  ];
  const oxlintBin = join(ROOT, '.github/landmines/node_modules/oxlint/bin/oxlint');
  if (existsSync(oxlintBin)) checks.push(['oxlint', [oxlintBin, '--quiet', '.']]);

  const auditVerdicts = (await ctx.parallel(checks, ([label, cmdArgs], _idx, signal) =>
    ctx.agent(`Run ${label}`, CHECK_VERDICT_SCHEMA, {
      role: `Audit:${label}`,
      runner: () => spawnStep(label, cmdArgs, signal ?? undefined),
      signal,
    }),
  )) as StepVerdict[];
  for (const v of auditVerdicts) {
    ctx.log(`${v.step}:ok (${v.duration_ms}ms)`);
  }

  await ctx.phase('Verify Suites');
  const suiteVerdict = (await ctx.agent('Run LPT-sharded test suites', CHECK_VERDICT_SCHEMA, {
    role: 'Tests:fast-all',
    runner: ({ signal }) => spawnStep('test-suites', ['scripts/run-tests.mts', '--fast'], signal ?? undefined),
  })) as StepVerdict;
  ctx.log(`${suiteVerdict.step}:ok (${suiteVerdict.duration_ms}ms)`);
  return { changed_count: changed.length, audits: auditVerdicts.length, tests: suiteVerdict };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const full = argv.includes('--full') || argv.includes('--fast');
  const target = argv.find((a) => !a.startsWith('-')) || 'verify';
  let fn: (ctx: WorkflowContext) => Promise<unknown> = builtinVerifyWorkflow;
  let name = full ? 'verify:fast-all' : 'verify:fast';
  if (target !== 'verify') {
    const scriptPath = resolve(ROOT, target);
    if (!existsSync(scriptPath)) {
      process.stderr.write(JSON.stringify({ ok: false, error: `Workflow script not found: ${target}` }) + '\n');
      return 2;
    }
    const mod = (await import(pathToFileURL(scriptPath).href)) as {
      default?: (ctx: WorkflowContext) => Promise<unknown>;
      workflow?: (ctx: WorkflowContext) => Promise<unknown>;
    };
    const candidate = mod.default ?? mod.workflow;
    if (typeof candidate !== 'function') {
      process.stderr.write(
        JSON.stringify({ ok: false, error: `Workflow script must export default or workflow function: ${target}` }) + '\n',
      );
      return 2;
    }
    fn = candidate;
    name = target;
  }
  try {
    const report = await runWorkflow(name, fn, { workspaces: [ROOT], args: { full } });
    process.stdout.write(JSON.stringify(report) + '\n');
    return 0;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(JSON.stringify({ ok: false, error: msg }) + '\n');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
