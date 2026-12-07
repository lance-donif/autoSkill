// CLI runner for scripted multi-phase Dynamic Workflows (built-in verify preset or custom .mjs workflow).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runWorkflow } from '../skills/autoskill/app/autoskill/dynamic-workflow.mjs';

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

function spawnStep(step, args, signal) {
  const t0 = performance.now();
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out = [];
    const err = [];
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (error) => {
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

function discoverChangedFiles() {
  const res = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) return [];
  return res.stdout
    .split(/\r?\n/)
    .flatMap((line) => line.slice(3).trim().split(' -> '))
    .map((item) => item.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
}

async function builtinVerifyWorkflow(ctx) {
  const full = Boolean(ctx.args.full);
  await ctx.phase('Discover');
  const changed = discoverChangedFiles();
  ctx.log(`changed_files=${changed.length}`);

  await ctx.phase('Parallel Audit');
  const checks = [
    ['meta-rules', ['scripts/check-rules.mjs', '--meta-only']],
    ['node24-smoke', ['scripts/node24-smoke.mjs']],
    ['code-review', ['scripts/code-review.mjs', 'check', '--skip-rule', 'state-delivery']],
    ['skill-audit', ['scripts/audit-skill-full.mjs', '--skip-unit-suites']],
  ];
  const oxlintBin = join(ROOT, '.github/landmines/node_modules/oxlint/bin/oxlint');
  if (existsSync(oxlintBin)) checks.push(['oxlint', [oxlintBin, '--quiet', '.']]);

  const auditVerdicts = await ctx.parallel(checks, ([label, cmdArgs], _idx, signal) =>
    ctx.agent(`Run ${label}`, CHECK_VERDICT_SCHEMA, {
      role: `Audit:${label}`,
      runner: () => spawnStep(label, cmdArgs, signal),
      signal,
    }),
  );
  for (const v of auditVerdicts) ctx.log(`${v.step}:ok (${v.duration_ms}ms)`);

  await ctx.phase('Verify Suites');
  const testFlags = full ? ['--fast'] : ['--fast', '--changed'];
  const suiteVerdict = await ctx.agent('Run LPT-sharded test suites', CHECK_VERDICT_SCHEMA, {
    role: full ? 'Tests:fast-all' : 'Tests:changed',
    runner: ({ signal }) => spawnStep('test-suites', ['scripts/run-tests.mjs', ...testFlags], signal),
  });
  ctx.log(`${suiteVerdict.step}:ok (${suiteVerdict.duration_ms}ms)`);
  return { changed_count: changed.length, audits: auditVerdicts.length, tests: suiteVerdict };
}

export async function main(argv = process.argv.slice(2)) {
  const full = argv.includes('--full') || argv.includes('--fast');
  const target = argv.find((a) => !a.startsWith('-')) || 'verify';
  let fn = builtinVerifyWorkflow;
  let name = full ? 'verify:fast-all' : 'verify:changed';
  if (target !== 'verify') {
    const scriptPath = resolve(ROOT, target);
    if (!existsSync(scriptPath)) {
      process.stderr.write(JSON.stringify({ ok: false, error: `Workflow script not found: ${target}` }) + '\n');
      return 2;
    }
    const mod = await import(pathToFileURL(scriptPath).href);
    fn = mod.default || mod.workflow;
    name = target;
  }
  try {
    const report = await runWorkflow(name, fn, { workspaces: [ROOT], args: { full } });
    process.stdout.write(JSON.stringify(report) + '\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({ ok: false, error: error?.message || String(error) }) + '\n');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(await main());
}
