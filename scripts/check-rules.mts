// Executable repository guardrails: turns AGENTS.md and release rules into automated checks.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findPackageJsonLockMismatches } from '../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { readJson } from './lib/fs-utils.mts';
import { syncGithubCi } from './sync-github-ci.mts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface PackageMeta {
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function runStepAsync(label: string, cmd: string, args: string[]): Promise<string> {
  return new Promise<string>((resolveDone, rejectDone) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (error: Error) => rejectDone(new Error(`${label} failed: ${error.message}`)));
    child.on('close', (code) => {
      if (label === 'lint:landmines' && process.env.LANDMINES_REPORT) {
        writeFileSync(process.env.LANDMINES_REPORT, Buffer.concat(out));
      }
      if (code !== 0) {
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        if (stdout) process.stdout.write(stdout);
        if (stderr) process.stderr.write(stderr);
        rejectDone(new Error(`${label} failed (exit ${code ?? 'signal'})`));
        return;
      }
      resolveDone(label);
    });
  });
}

function checkVersionParity(): string[] {
  const pkg = readJson<PackageMeta>(join(ROOT, 'package.json'));
  const lockPath = join(ROOT, 'pnpm-lock.yaml');
  const appSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/server/app.mts'), 'utf8');
  const fallback = /function readPackageVersion[\s\S]*?return '([^']+)';/.exec(appSrc)?.[1];
  const errors: string[] = [];
  if (!existsSync(lockPath)) {
    errors.push('Missing pnpm-lock.yaml');
  } else {
    const rawLock = readFileSync(lockPath, 'utf8');
    try {
      errors.push(...findPackageJsonLockMismatches(pkg, rawLock));
    } catch (error: unknown) {
      errors.push(`pnpm-lock.yaml validation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (fallback !== pkg.version) {
    errors.push(`server/app.mts fallback version (${fallback}) != package.json (${pkg.version})`);
  }
  return errors;
}

function checkDocLinks(): string[] {
  const errors: string[] = [];
  for (const doc of ['AGENTS.md', 'README.md']) {
    const content = readFileSync(join(ROOT, doc), 'utf8');
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
      const target = match[1] ?? '';
      if (!target || /^(?:https?:|mailto:|file:)/i.test(target)) continue;
      if (!existsSync(join(ROOT, target))) {
        errors.push(`${doc}: broken local link -> ${target}`);
      }
    }
  }
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  for (const required of ['skills/autoskill/references/commands.md', 'reports/交付验证报告.md']) {
    if (!readme.includes(`](${required})`)) {
      errors.push(`README.md: missing offline-bundle rewritten link (${required})`);
    }
  }
  return errors;
}

function checkAgentsCommands(): string[] {
  const pkg = readJson<PackageMeta>(join(ROOT, 'package.json'));
  const scripts = pkg.scripts || {};
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8');
  const errors: string[] = [];
  for (const match of agents.matchAll(/\b((?:p)?npm run) ([A-Za-z0-9:_-]+)/g)) {
    const cmdPrefix = match[1] ?? 'npm run';
    const scriptName = match[2] ?? '';
    if (scriptName && !Object.hasOwn(scripts, scriptName)) {
      errors.push(`AGENTS.md: unknown npm script "${cmdPrefix} ${scriptName}"`);
    }
  }
  for (const match of agents.matchAll(/(?:node|sh)\s+((?:scripts|tests|skills)\/[\w./-]+\.(?:mts|mjs|js|sh))/g)) {
    const target = match[1] ?? '';
    if (!target || target.includes('*')) continue;
    if (!existsSync(join(ROOT, target))) {
      errors.push(`AGENTS.md: documented command target missing -> ${target}`);
    }
  }
  return errors;
}

function checkGitRemote(): string[] {
  const errors: string[] = [];
  const branches = spawnSync('git', ['branch', '-r', '--format=%(refname)'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (branches.status === 0) {
    const extra = branches.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && s !== 'refs/remotes/origin/HEAD' && s !== 'refs/remotes/origin/main');
    if (extra.length > 0) {
      errors.push(`Remote must keep only origin/main; found extra branches: ${extra.join(', ')}`);
    }
  }
  return errors;
}

function buildCheckTasks(args: Set<string>): Promise<string>[] {
  const runTests = args.has('--full') || args.has('--fast') || args.has('--changed');
  const reviewArgs = runTests
    ? ['scripts/code-review.mts', 'check', '--skip-rule', 'state-delivery']
    : ['scripts/code-review.mts', 'check'];
  const auditArgs = runTests
    ? ['scripts/audit-skill-full.mts', '--skip-unit-suites']
    : ['scripts/audit-skill-full.mts'];
  const tasks: Promise<string>[] = [
    runStepAsync('lint:biome', process.execPath, ['.github/landmines/node_modules/@biomejs/biome/bin/biome', 'lint']),
    runStepAsync('verify:cli-matrix', process.execPath, ['scripts/verify-cli-matrix.mts']),
    runStepAsync('verify:node24', process.execPath, ['scripts/node24-smoke.mts']),
    ...(existsSync(join(ROOT, '.github/landmines/node_modules/oxlint/bin/oxlint'))
      ? [runStepAsync('lint:landmines', process.execPath, ['.github/landmines/node_modules/oxlint/bin/oxlint', ...(process.env.LANDMINES_REPORT ? ['--format', 'json'] : ['--quiet']), '.'])]
      : [Promise.reject(new Error('Missing .github/landmines/node_modules; run: pnpm --dir .github/landmines install --frozen-lockfile --ignore-scripts'))]),
    runStepAsync('audit-skill-full', process.execPath, auditArgs),
    runStepAsync('code-review', process.execPath, reviewArgs),
  ];
  if (runTests) {
    tasks.push(runStepAsync('tests', process.execPath, ['scripts/run-tests.mts']));
  }
  return tasks;
}

function checkedLabels(args: Set<string>): string[] {
  const list = ['version-parity', 'doc-links', 'agents-commands'];
  if (args.has('--git')) list.push('git-remote');
  if (!args.has('--meta-only')) list.push('verify:node24', 'verify:cli-matrix', 'lint:biome', 'lint:landmines', 'code-review', 'audit-skill-full');
  if (args.has('--full') || args.has('--fast') || args.has('--changed')) list.push('tests');
  return list;
}

async function main() {
  const t0 = performance.now();
  const args = new Set(process.argv.slice(2));
  if (!args.has('--no-sync-ci')) syncGithubCi(ROOT, { write: true });
  const errors = [
    ...checkVersionParity(),
    ...checkDocLinks(),
    ...checkAgentsCommands(),
    ...(args.has('--git') ? checkGitRemote() : []),
  ];
  if (errors.length > 0) {
    for (const err of errors) {
      process.stderr.write(`[fail] ${err}\n`);
    }
    process.exit(1);
  }
  if (!args.has('--meta-only')) {
    await Promise.all(buildCheckTasks(args));
  }
  const out = { ok: true, duration_ms: Math.round(performance.now() - t0), checked: checkedLabels(args) };
  process.stdout.write(JSON.stringify(out) + '\n');
}

await main();
