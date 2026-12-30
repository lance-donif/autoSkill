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
  const bucketKeys = ['passed_2xx', 'expected_reject', 'unexpected_error', 'broken', 'blocked', 'skipped', 'unexplored'];
  for (const k of bucketKeys) {
    assert.equal(typeof report.buckets?.[k], 'number', `missing bucket ${k}`);
  }
  const bucketSum = bucketKeys.reduce((acc, k) => acc + report.buckets[k], 0);
  assert.equal(bucketSum, report.total_nodes, `bucket sum ${bucketSum} !== total_nodes ${report.total_nodes}`);
  assert.equal(report.buckets.broken, 0, JSON.stringify(report.broken));
  assert.equal(report.buckets.unexpected_error, 0, JSON.stringify(report.unexpected_error));
  assert.equal(report.buckets.blocked, 0, `expected 0 blocked nodes, got ${report.buckets.blocked}`);
  assert.equal(report.buckets.skipped, 0, `expected 0 skipped nodes, got ${report.buckets.skipped}`);
  assert.equal(report.buckets.unexplored, 0, `expected 0 unexplored nodes, got ${report.buckets.unexplored}`);
  assert.equal(report.counts.broken, 0, JSON.stringify(report.broken));
  assert.ok(report.buckets.passed_2xx >= 100, `expected >= 100 passed_2xx nodes, got ${report.buckets.passed_2xx}`);
  assert.ok(report.buckets.expected_reject >= 10, `expected >= 10 expected_reject nodes, got ${report.buckets.expected_reject}`);
  assert.ok(Array.isArray(report.edges) && report.edges.length === report.total_edges && report.total_edges >= 150);
  assert.ok(Array.isArray(report.roles) && ['owner_loopback', 'bearer_admin', 'unauth_client', 'cross_site'].every((r) => report.roles.includes(r)));
  assert.ok(report.status_codes && typeof report.status_codes === 'object');
  assert.ok(report.nodes.every((n) => typeof n.key === 'string' && Array.isArray(n.shortest_path) && bucketKeys.includes(n.bucket)));

  const dot = readFileSync(dotPath, 'utf8');
  assert.match(dot, /^digraph RepoBFS \{/);
});
