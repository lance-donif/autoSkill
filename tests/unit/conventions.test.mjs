import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compareHillClimb, evaluateSkillChecks } from '../../scripts/audit-skill-checks.mjs';
import * as mockOnly from '../../scripts/review_rules/mock-only.mjs';
import * as noFakeWiring from '../../scripts/review_rules/no-fake-wiring.mjs';
import * as repositoryRule from '../../scripts/review_rules/repository.mjs';
import * as userFlow from '../../scripts/review_rules/user-flow.mjs';
import { discoverTests, LAYERS } from '../../scripts/run-tests.mjs';
import { REPO_ROOT, withTempWorkspace } from '../support/tear-runner.mjs';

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

  it('rejects shorter Skill examples that break real execution and delivery contracts', async () => {
    await withTempWorkspace(async (root) => {
      const dir = join(root, 'skills/autoskill');
      for (const file of ['SKILL.md', 'app/autoskill/cli-options.json', 'references']) {
        cpSync(join(REPO_ROOT, 'skills/autoskill', file), join(dir, file), { recursive: true });
      }
      const baseline = await evaluateSkillChecks({ root });
      assert.equal(baseline.ok, true);
      function change(file, pattern, replacement) {
        const path = join(dir, file);
        const original = readFileSync(path, 'utf8');
        const edited = original.replace(pattern, replacement);
        assert.notEqual(edited, original, file);
        writeFileSync(path, edited);
      }
      change('SKILL.md', /request_id:\s*"[^"]+"/g, 'request_id:"x"');
      change('SKILL.md', '未登记入口计缺口', '');
      change('SKILL.md', '可观察的具体预期', '预期');
      change('SKILL.md', '"url_contains","/done"', '"url_contains"');
      change('SKILL.md', '分页去重', '分页');
      change('SKILL.md', '代表值', '值');
      change('SKILL.md', '1. 重开详情', '1. css=#d');
      change('references/troubleshooting.md', '先验暂存', '直接重试');
      change('SKILL.md', '只验正文不算', '正文即可');
      change('SKILL.md', '勿重复翻页', '重复翻页');
      change('SKILL.md', '导航单列', '导航');
      change('SKILL.md', '清零后', '随后');
      change('SKILL.md', '禁共用', '共用');
      change('SKILL.md', '枚举逐项测', '枚举抽测');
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
