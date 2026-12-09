// Executable repository guardrails: turns AGENTS.md rules into automated checks.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runStepAsync(label, cmd, args) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (error) => rejectDone(new Error(`${label} failed: ${error.message}`)));
    child.on('close', (code) => {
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

function checkVersionParity() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const appSrc = readFileSync(join(ROOT, 'skills/autoskill/app/autoskill/server/app.mjs'), 'utf8');
  const fallback = /function readPackageVersion[\s\S]*?return '([^']+)';/.exec(appSrc)?.[1];
  const errors = [];
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    errors.push(`package-lock.json version (${lock.version}) != package.json (${pkg.version})`);
  }
  if (fallback !== pkg.version) {
    errors.push(`server/app.mjs fallback version (${fallback}) != package.json (${pkg.version})`);
  }
  return errors;
}

function checkDocLinks() {
  const errors = [];
  for (const doc of ['AGENTS.md', 'README.md']) {
    const content = readFileSync(join(ROOT, doc), 'utf8');
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
      const target = match[1];
      if (/^(?:https?:|mailto:|file:)/i.test(target)) continue;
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

function checkAgentsCommands() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8');
  const errors = [];
  for (const match of agents.matchAll(/\bnpm run ([A-Za-z0-9:_-]+)/g)) {
    if (!Object.hasOwn(scripts, match[1])) {
      errors.push(`AGENTS.md: unknown npm script "npm run ${match[1]}"`);
    }
  }
  for (const match of agents.matchAll(/(?:node|sh)\s+((?:scripts|tests|skills)\/[\w./-]+\.(?:mjs|js|sh))/g)) {
    if (match[1].includes('*')) continue;
    if (!existsSync(join(ROOT, match[1]))) {
      errors.push(`AGENTS.md: documented command target missing -> ${match[1]}`);
    }
  }
  return errors;
}

function checkDocLinksAndCommands() {
  return [...checkDocLinks(), ...checkAgentsCommands()];
}

function checkIterationAgentsSync(strict) {
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  if (status.status !== 0) return { warnings: [], errors: [] };
  const changed = status.stdout
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const touchedCode = changed.some((file) => /^(?:skills|plugin|scripts|preview)\//.test(file));
  const touchedAgents = changed.includes('AGENTS.md');
  if (touchedCode && !touchedAgents) {
    const msg = 'Iteration changed code under skills/plugin/scripts/preview without updating AGENTS.md';
    return strict ? { warnings: [], errors: [msg] } : { warnings: [msg], errors: [] };
  }
  return { warnings: [], errors: [] };
}

function checkGitRemote() {
  const errors = [];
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

function buildCheckTasks(args) {
  const runTests = args.has('--full') || args.has('--fast') || args.has('--changed');
  const reviewArgs = runTests
    ? ['scripts/code-review.mjs', 'check', '--skip-rule', 'state-delivery']
    : ['scripts/code-review.mjs', 'check'];
  const auditArgs = runTests
    ? ['scripts/audit-skill-full.mjs', '--skip-unit-suites']
    : ['scripts/audit-skill-full.mjs'];
  const tasks = [
    runStepAsync('verify:node24', process.execPath, ['scripts/node24-smoke.mjs']),
    ...(existsSync(join(ROOT, '.github/landmines/node_modules/oxlint/bin/oxlint'))
      ? [runStepAsync('lint:landmines', process.execPath, ['.github/landmines/node_modules/oxlint/bin/oxlint', '--quiet', '.'])]
      : [Promise.reject(new Error('Missing .github/landmines/node_modules; run: npm ci --prefix .github/landmines --offline=false --include=dev --ignore-scripts'))]),
    runStepAsync('audit-skill-full', process.execPath, auditArgs),
    runStepAsync('code-review', process.execPath, reviewArgs),
  ];
  if (runTests) {
    const flags = [
      ...(args.has('--fast') || args.has('--changed') ? ['--fast'] : []),
      ...(args.has('--changed') ? ['--changed'] : []),
    ];
    tasks.push(runStepAsync('tests', process.execPath, ['scripts/run-tests.mjs', ...flags]));
  }
  return tasks;
}

function checkedLabels(args) {
  const list = ['version-parity', 'doc-links', 'agents-commands'];
  if (args.has('--git')) list.push('git-remote');
  if (!args.has('--meta-only')) list.push('verify:node24', 'lint:landmines', 'code-review', 'audit-skill-full');
  if (args.has('--full')) list.push('tests');
  else if (args.has('--fast')) list.push('tests:fast');
  else if (args.has('--changed')) list.push('tests:changed');
  return list;
}

async function main() {
  const t0 = performance.now();
  const args = new Set(process.argv.slice(2));
  const iter = checkIterationAgentsSync(args.has('--strict-iteration'));
  const errors = [
    ...checkVersionParity(),
    ...checkDocLinksAndCommands(),
    ...iter.errors,
    ...(args.has('--git') ? checkGitRemote() : []),
  ];
  for (const warn of iter.warnings) process.stderr.write(`[warn] ${warn}\n`);
  if (errors.length > 0) {
    for (const err of errors) process.stderr.write(`[fail] ${err}\n`);
    process.exit(1);
  }
  if (!args.has('--meta-only')) {
    await Promise.all(buildCheckTasks(args));
  }
  const out = { ok: true, duration_ms: Math.round(performance.now() - t0), checked: checkedLabels(args) };
  process.stdout.write(JSON.stringify(out) + '\n');
}

await main();
