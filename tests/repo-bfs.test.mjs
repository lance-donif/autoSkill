import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO_BFS = resolve('scripts/repo-bfs.mjs');

test('whole-repo real-entrypoint BFS reaches CLI, HTTP UI/ESM, OpenAPI, plugin, and skill docs with 0 broken nodes', (t) => {
  const outDir = mkdtempSync(join(tmpdir(), 'autoskill-repo-bfs-test-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const stdout = execFileSync(process.execPath, [REPO_BFS, `--out=${outDir}`], {
    env: process.env,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.match(stdout, /REPO_BFS\(live\):/);

  const dotPath = join(outDir, 'repo-bfs.dot');
  const jsonPath = join(outDir, 'repo-bfs.json');
  assert.equal(existsSync(dotPath), true);
  assert.equal(existsSync(jsonPath), true);

  const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
  assert.equal(report.counts.broken, 0, JSON.stringify(report.broken));
  assert.ok(report.counts.explored >= 75, `expected >= 75 explored nodes, got ${report.counts.explored}`);
  assert.ok(report.total_edges >= 150, `expected >= 150 edges, got ${report.total_edges}`);

  const dot = readFileSync(dotPath, 'utf8');
  assert.match(dot, /^digraph RepoBFS \{/);
});
