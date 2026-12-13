import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compareHillClimb, evaluateSkillChecks } from '../../scripts/audit-skill-checks.mjs';
import * as mockOnly from '../../scripts/review_rules/mock-only.mjs';
import * as noFakeWiring from '../../scripts/review_rules/no-fake-wiring.mjs';
import * as repositoryRule from '../../scripts/review_rules/repository.mjs';
import * as userFlow from '../../scripts/review_rules/user-flow.mjs';
import { discoverTests, LAYERS } from '../../scripts/run-tests.mjs';
import { REPO_ROOT } from '../support/tear-runner.mjs';

describe('Repository conventions & Tear layered architecture', () => {
  it('maintains exact version parity across package manifests and runtime', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8'));
    const appSource = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/server/app.mjs'), 'utf8');

    assert.equal(pkg.version, lock.version);
    assert.equal(pkg.version, lock.packages?.['']?.version);
    assert.ok(appSource.includes(`'${pkg.version}'`), 'server/app.mjs fallback version must match package.json');

    for (const [dep, ver] of Object.entries(pkg.dependencies)) {
      assert.match(ver, /^\d+\.\d+\.\d+$/, `dependency ${dep} must pin an exact semver version`);
    }
    assert.equal(pkg.devDependencies?.['@anomaly/tear'], '0.3.1');
  });

  it('exposes valid package exports and zero root legacy test files', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    for (const target of Object.values(pkg.exports)) {
      assert.ok(existsSync(join(REPO_ROOT, target)), `missing exported file: ${target}`);
    }

    const rootTestEntries = readdirSync(join(REPO_ROOT, 'tests'), { withFileTypes: true });
    for (const entry of rootTestEntries) {
      assert.ok(entry.isDirectory(), `tests/ root must contain only layer directories, found file ${entry.name}`);
      assert.ok(
        ['support', ...LAYERS].includes(entry.name),
        `unexpected directory under tests/: ${entry.name}`,
      );
    }

    for (const layer of LAYERS) {
      const files = discoverTests([layer]);
      assert.ok(files.length > 0, `Tear layer "${layer}" must contain at least one test suite`);
    }

    const agentsDoc = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    assert.ok(agentsDoc.includes('不要保留向后兼容性'));
    assert.ok(agentsDoc.includes('node --test'));
    assert.ok(agentsDoc.includes('Checks + Hill-climbing'));
  });

  it('passes static repository, wiring, read-only user-flow, and mock-only guardrails', () => {
    assert.deepEqual(repositoryRule.run(REPO_ROOT), []);
    assert.deepEqual(noFakeWiring.run(REPO_ROOT), []);
    assert.deepEqual(userFlow.run(REPO_ROOT), []);
    assert.deepEqual(mockOnly.run(REPO_ROOT), []);
  });

  it('enforces Skill Checks + Hill-climbing binary checks, holdouts, and monotonic comparator', async () => {
    const report = await evaluateSkillChecks({ root: REPO_ROOT });
    assert.equal(report.ok, true);
    assert.equal(report.optimization.passed, report.optimization.total);
    assert.equal(report.holdout.passed, report.holdout.total);

    const worseBase = {
      ...report,
      optimization: {
        passed: report.optimization.passed - 1,
        total: report.optimization.total,
        results: report.optimization.results.map((r, i) => (i === 0 ? { ...r, ok: false } : r)),
      },
      total_bytes: report.total_bytes + 500,
    };
    assert.equal(compareHillClimb(worseBase, report).accepted, true);
    assert.equal(compareHillClimb(report, worseBase).accepted, false);

    const equalLeaner = { ...report, total_bytes: report.total_bytes - 120 };
    assert.equal(compareHillClimb(report, equalLeaner).accepted, true);
    assert.equal(compareHillClimb(report, report).accepted, false);
  });
});
