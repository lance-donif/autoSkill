import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compareHillClimb, evaluateSkillChecks } from '../../scripts/audit-skill-checks.mts';
import * as mockOnly from '../../scripts/review_rules/mock-only.mts';
import * as noFakeWiring from '../../scripts/review_rules/no-fake-wiring.mts';
import * as repositoryRule from '../../scripts/review_rules/repository.mts';
import * as userFlow from '../../scripts/review_rules/user-flow.mts';
import { discoverTests, LAYERS } from '../../scripts/run-tests.mts';
import { syncGithubCi, WORKFLOW_REL_PATH } from '../../scripts/sync-github-ci.mts';
import { findPackageJsonLockMismatches } from '../../skills/autoskill/app/autoskill/pnpm-lock.mts';
import { REPO_ROOT, withTempWorkspace } from '../support/tear-runner.mts';

void describe('Repository conventions & Tear layered architecture', () => {
  void it('maintains exact version parity across package manifests and runtime', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      version: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    assert.equal(existsSync(join(REPO_ROOT, 'package-lock.json')), false, 'package-lock.json must be removed in favor of pnpm-lock.yaml');
    const rawLock = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
    const appSource = readFileSync(join(REPO_ROOT, 'skills/autoskill/app/autoskill/server/app.mts'), 'utf8');

    assert.deepEqual(findPackageJsonLockMismatches(pkg, rawLock), []);
    assert.ok(appSource.includes(`'${pkg.version}'`), 'server/app.mjs fallback version must match package.json');

    for (const [dep, ver] of Object.entries(pkg.dependencies)) {
      assert.match(ver, /^\d+\.\d+\.\d+$/, `dependency ${dep} must pin an exact semver version`);
    }
    assert.equal(pkg.devDependencies?.['@anomaly/tear'], '0.3.1');
  });

  void it('exposes valid package exports and zero root legacy test files', () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { exports: Record<string, string> };
    for (const target of Object.values(pkg.exports)) {
      let present = existsSync(join(REPO_ROOT, target));
      if (!present && target.includes('*')) {
        const slash = target.lastIndexOf('/');
        const dir = join(REPO_ROOT, target.slice(0, slash));
        const filePattern = target.slice(slash + 1).split('*').map((part: string) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('.*');
        present = existsSync(dir) && readdirSync(dir).some((name) => new RegExp(`^${filePattern}$`).test(name));
      }
      assert.ok(present, `missing exported file: ${target}`);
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
    assert.ok(agentsDoc.includes('scripts/sync-github-ci.mts'));
  });

  void it('keeps GitHub CI workflow restricted to fast Node + Tear and auto-synced on changes', async () => {
    const currentSync = syncGithubCi(REPO_ROOT, { write: false });
    assert.equal(currentSync.inSync, true, `${WORKFLOW_REL_PATH} must stay synced with code and Tear suites`);
    const workflow = readFileSync(join(REPO_ROOT, WORKFLOW_REL_PATH), 'utf8');
    assert.ok(workflow.includes('node scripts/run-tests.mts --fast --layer ${{ matrix.layer }}'));
    assert.ok(!workflow.includes('release_smoke'));
    assert.ok(!workflow.includes('oxlint'));

    await withTempWorkspace((root: string) => {
      mkdirSync(join(root, 'tests/unit'), { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.0.0', engines: { node: '>=24' } }));
      writeFileSync(join(root, 'tests/unit/sample.test.mjs'), 'export const x = 1;\n');
      const first = syncGithubCi(root, { write: true });
      assert.equal(first.updated, true);
      assert.equal(syncGithubCi(root, { write: false }).inSync, true);

      writeFileSync(join(root, 'tests/unit/sample.test.mjs'), 'export const x = 2;\n');
      assert.equal(syncGithubCi(root, { write: false }).inSync, false);
      const second = syncGithubCi(root, { write: true });
      assert.equal(second.updated, true);
      assert.equal(syncGithubCi(root, { write: false }).inSync, true);
    });
  });

  void it('passes static repository, wiring, read-only user-flow, and mock-only guardrails', () => {
    assert.deepEqual(repositoryRule.run(REPO_ROOT), []);
    assert.deepEqual(noFakeWiring.run(REPO_ROOT), []);
    assert.deepEqual(userFlow.run(REPO_ROOT), []);
    assert.deepEqual(mockOnly.run(REPO_ROOT), []);
  });

  void it('enforces Skill Checks + Hill-climbing binary checks, holdouts, and monotonic comparator', async () => {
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
    assert.equal(compareHillClimb(report, equalLeaner).accepted, false);
    assert.equal(compareHillClimb(report, report).accepted, false);
  });

  void it('rejects shorter Skill examples that break real execution and delivery contracts', async () => {
    await withTempWorkspace(async (root: string) => {
      const dir = join(root, 'skills/autoskill');
      for (const file of ['SKILL.md', 'app/autoskill/cli-options.json', 'references']) {
        cpSync(join(REPO_ROOT, 'skills/autoskill', file), join(dir, file), { recursive: true });
      }
      const baseline = await evaluateSkillChecks({ root });
      assert.equal(baseline.ok, true);
      function change(file: string, pattern: string | RegExp, replacement: string) {
        const path = join(dir, file);
        const original = readFileSync(path, 'utf8');
        const edited = original.replace(pattern, replacement);
        assert.notEqual(edited, original, file);
        writeFileSync(path, edited);
      }
      change('SKILL.md', /request_id:\s*"[^"]+"/g, 'request_id:"x"');
      change('SKILL.md', '未登记入口计缺口', '');
      change('SKILL.md', '可观察预期', '预期');
      change('SKILL.md', '"url_contains","/done"', '"url_contains"');
      change('SKILL.md', '分页去重', '分页');
      change('SKILL.md', '代表值', '值');
      change('SKILL.md', '1. 查初态', '1. css=#d');
      change('references/troubleshooting.md', '先验暂存', '直接重试');
      change('SKILL.md', '只验正文不算', '正文即可');
      change('SKILL.md', '勿重复翻页', '重复翻页');
      change('SKILL.md', '导航单列', '导航');
      change('SKILL.md', '清零且`can_stop:true`后', '随后');
      change('SKILL.md', '禁共用', '共用');
      change('SKILL.md', '枚举逐项', '枚举抽测');
      change('SKILL.md', '逐例核断言', '核断言');
      change('SKILL.md', 'data.report.task_id', 'data.task_id');
      change('references/commands.md', /"kind":\s*"[^"]+"/, '"kind":"query"');
      change('references/commands.md', /--plan TC-\d+/, '--plan X');
      change('references/test-cases/SKILL.md', /"covers":\s*\["[^"]+"\]/, '"covers":["?"]');
      change('references/test-cases/references/workbook-rules.md', '用例标识|用例名称', '用例名称|用例标识');
      change('references/browser-recording.md', /"check":\s*"[^"]+"/, '"check":"delta"');
      change('references/browser-recording.md', /("actions":\s*\[[\s\S]*?"target":\s*)"[^"]+"/, '$1"@e1"');
      change('references/replay-and-assets.md', /"module":\s*"[^"]+",/, '');
      change('references/flow.md', /(--parallel \d+) --async/, '$1');
      change('references/flow.md', /(\s*\["wait","ai","arm".*],)(\s*\["fill".*],)/, '$2$1');
      const candidate = await evaluateSkillChecks({ root });
      const verdict = compareHillClimb(baseline, candidate);
      assert.ok(verdict.bytes_delta < 0);
      assert.equal(verdict.accepted, false);
      assert.deepEqual(new Set(verdict.regressions), new Set([
        'opt:freeze_concrete_oracles', 'opt:noninteractive_page_oracles', 'opt:dynamic_entry_inventory', 'opt:entry_feature_identity', 'opt:pending_retry_order', 'opt:dsh_workbook_steps', 'opt:known_target_snapshot', 'opt:interaction_requires_effect', 'opt:navigation_separate_from_functions', 'opt:dsh_discrete_controls', 'opt:partition_oracles', 'opt:exhaust_executable_gaps', 'opt:case_evidence_reconciliation',
        'opt:dsh_assertion_shapes', 'opt:dsh_task_keys_and_tools', 'opt:dsh_report_bound_to_task',
        'opt:cli_plan_example_coverage', 'opt:cli_recording_plan_binding', 'opt:cli_and_replay_assertion_kinds',
        'opt:api_submission_and_workbook', 'opt:workbook_design_example_coverage', 'opt:workbook_header_order',
        'hold:holdout_ui_submission_ir', 'hold:holdout_flow_routes_and_commands', 'hold:holdout_fresh_ai_turn',
      ]));
    });
  });
});
