// Best-effort CI progress over Git, including when the caller cannot read the Actions API.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function git(args, cwd = undefined) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function main(argv = process.argv.slice(2)) {
  let stage = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--stage') stage = argv[++i];
  }
  if (!stage) throw new Error('必须指定 --stage');
  const tempBase = mkdtempSync(join(tmpdir(), 'autoskill-ci-progress-'));
  const folder = join(tempBase, 'checkout');
  try {
    git(['fetch', 'origin', 'main']);
    git(['worktree', 'add', '--detach', folder, 'origin/main']);
    const result = {
      tag: process.env.RELEASE_TAG,
      source_commit: process.env.RELEASE_COMMIT,
      status: 'running',
      stage,
      run_id: process.env.RELEASE_RUN_ID,
      run_url: `https://github.com/${process.env.RELEASE_REPOSITORY}/actions/runs/${process.env.RELEASE_RUN_ID}`,
      recorded_at: new Date().toISOString(),
    };
    const target = join(folder, 'reports/release-status.json');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(result, null, 2) + '\n', 'utf8');
    git(['config', 'user.name', 'github-actions[bot]'], folder);
    git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'], folder);
    git(['add', 'reports/release-status.json'], folder);
    git(['commit', '-m', `docs: ${result.tag} release ${stage}`], folder);
    git(['push', 'origin', 'HEAD:refs/heads/main'], folder);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stdout.write(`Progress write unavailable: ${error?.name || 'Error'}\n`);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', folder], { stdio: 'ignore' });
    } catch {
      // Ignore cleanup failure when worktree was never added.
    }
    rmSync(tempBase, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
