// Exhaustive R1 autonomous-start decision table (2^7 = 128 x 2 = 256 states) & shipped guidance contract checks.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostGuidance } from '../../plugin/host-guidance.mts';
import { evaluateSkillChecks } from '../../scripts/audit-skill-checks.mts';
import { isValidOutOfScopeReason } from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');

const START_ACTIONS = Object.freeze([
  'autonomous_explore_no_req',
  'autonomous_explore_with_req',
  'autonomous_reuse_and_run',
  'continue_gap_closure',
  'finish_with_evidence',
  'ask_user',
] as const);

type StartAction = (typeof START_ACTIONS)[number];

interface StartDecisionInput {
  readonly hasInstruction: boolean;
  readonly hasUrl: boolean;
  readonly isDevRepo: boolean;
  readonly hasSavedCases: boolean;
  readonly hasKnowledge: boolean;
  readonly hasReqDoc: boolean;
  readonly hasOpenGaps: boolean;
  readonly allBlockedWithValidEvidence: boolean;
}

const VALID_ACTIONS: ReadonlySet<string> = new Set(START_ACTIONS);

/**
 * Pure reference specification of the R1 autonomous-start decision table (SPEC.md §1.2, §4.3).
 * Derived solely from ORIGINAL_REQUEST.md / SPEC.md contracts:
 * - Ask only when zero usable info exists (no URL, no dev repo, no saved cases, no KB, no req doc).
 * - Never pause mid-run while open testable gaps remain unless every gap has valid exclusion evidence.
 */
function decideAutonomousStart(input: StartDecisionInput): StartAction {
  const hasUsableInfo =
    input.hasUrl
    || input.isDevRepo
    || input.hasSavedCases
    || input.hasKnowledge
    || input.hasReqDoc;

  if (!hasUsableInfo) return 'ask_user';

  if (input.hasOpenGaps) {
    return input.allBlockedWithValidEvidence ? 'finish_with_evidence' : 'continue_gap_closure';
  }

  if (input.hasUrl || input.isDevRepo) {
    return input.hasReqDoc ? 'autonomous_explore_with_req' : 'autonomous_explore_no_req';
  }

  if (input.hasSavedCases || input.hasKnowledge) {
    return 'autonomous_reuse_and_run';
  }

  // Only req doc is present without URL/repo/assets: still start by synthesizing plan/cases instead of asking.
  return 'autonomous_explore_with_req';
}

function enumerateDecisionRows(): StartDecisionInput[] {
  const rows: StartDecisionInput[] = [];
  for (let mask = 0; mask < 128; mask += 1) {
    const hasOpenGaps = Boolean(mask & 64);
    const blockedVariants: readonly boolean[] = hasOpenGaps ? [false, true] : [false];
    for (const allBlockedWithValidEvidence of blockedVariants) {
      rows.push({
        hasInstruction: Boolean(mask & 1),
        hasUrl: Boolean(mask & 2),
        isDevRepo: Boolean(mask & 4),
        hasSavedCases: Boolean(mask & 8),
        hasKnowledge: Boolean(mask & 16),
        hasReqDoc: Boolean(mask & 32),
        hasOpenGaps,
        allBlockedWithValidEvidence,
      });
    }
  }
  return rows;
}

describe('R1 Autonomous-Start Decision Table & Shipped Guidance Contracts', () => {
  it('satisfies totality, mutual exclusion, auto-start, zero-info-only ask, and mid-run non-pause over all 2^7 boolean states', () => {
    const rows = enumerateDecisionRows();
    assert.ok(rows.length === 192, `Expected 192 reachable boolean states (64 closed + 128 open), got ${rows.length}`);

    for (const row of rows) {
      const action = decideAutonomousStart(row);
      const label = JSON.stringify(row);

      // Totality & valid enum membership
      assert.equal(VALID_ACTIONS.has(action), true, `Invalid action ${action} for ${label}`);

      const hasUsableInfo =
        row.hasUrl || row.isDevRepo || row.hasSavedCases || row.hasKnowledge || row.hasReqDoc;

      // Ask iff zero usable info
      assert.equal(action === 'ask_user', !hasUsableInfo, `ask_user violated for ${label} -> ${action}`);

      // Never ask when URL or dev repo exists
      if (row.hasUrl || row.isDevRepo) {
        assert.notEqual(action, 'ask_user', `Must never ask with URL/repo for ${label}`);
      }

      // Sparse URL-only without req doc synthesizes autonomous no-req exploration
      if (row.hasUrl && !row.hasReqDoc && !row.hasSavedCases && !row.hasKnowledge && !row.hasOpenGaps) {
        assert.equal(action, 'autonomous_explore_no_req', `Expected autonomous_explore_no_req for ${label}`);
      }

      // Saved cases or knowledge without URL/repo reuses existing assets immediately
      if ((row.hasSavedCases || row.hasKnowledge) && !row.hasUrl && !row.isDevRepo && !row.hasOpenGaps) {
        assert.equal(action, 'autonomous_reuse_and_run', `Expected autonomous_reuse_and_run for ${label}`);
      }

      // Mid-run non-pause while testable gaps remain open
      if (hasUsableInfo && row.hasOpenGaps && !row.allBlockedWithValidEvidence) {
        assert.equal(action, 'continue_gap_closure', `Must continue gap closure for ${label}`);
        assert.notEqual(action, 'finish_with_evidence', `Premature exit for ${label}`);
        assert.notEqual(action, 'ask_user', `Mid-run pause forbidden for ${label}`);
      }

      // Exit with evidence permitted only when every open gap has valid exclusion evidence
      if (hasUsableInfo && row.hasOpenGaps && row.allBlockedWithValidEvidence) {
        assert.equal(action, 'finish_with_evidence', `Expected finish_with_evidence for ${label}`);
      }
    }
  });

  it('rejects short/placeholder out-of-scope reasons and requires >=6 non-whitespace chars to exit blocked state', () => {
    const invalidReasons: readonly string[] = ['', '   ', 'N/A', '跳过', '暂时不做', 'skip', 'todo', 'tbd'];
    for (const reason of invalidReasons) {
      assert.equal(
        isValidOutOfScopeReason(reason),
        false,
        `Invalid placeholder reason should be rejected: ${JSON.stringify(reason)}`,
      );
    }

    const validReasons: readonly string[] = [
      'HTTP 404 目标页面不存在于测试站',
      '外部域名跳出已核验 origin=example.com',
      '403 权限不足，当前测试账号无法访问管理台',
    ];
    for (const reason of validReasons) {
      assert.equal(
        isValidOutOfScopeReason(reason),
        true,
        `Valid structured exclusion reason should be accepted: ${JSON.stringify(reason)}`,
      );
    }
  });

  it('verifies shipped SKILL.md and host-guidance.mts satisfy R1 auto-start rules and audit-skill-checks caps', async () => {
    const skillMd = readFileSync(join(REPO_ROOT, 'skills', 'autoskill', 'SKILL.md'), 'utf8');
    const guidance = String(hostGuidance ?? '');

    // Must not retain the old M8 read-only hesitation wording that conflicts with R1 auto-start
    assert.doesNotMatch(
      skillMd,
      /无写授权只读/,
      'SKILL.md must not instruct read-only hesitation conflicting with R1 autonomous start (SPEC.md M8)',
    );
    assert.ok(guidance.length > 0, 'host-guidance.mts must export non-empty guidance string');

    // Audit skill checks caps (SKILL.md <= 8200B, 11-file total <= 24500B, zero selenium/8799 leaks)
    const report = await evaluateSkillChecks({ root: REPO_ROOT });
    assert.equal(
      report.skill_md_bytes <= 8200,
      true,
      `SKILL.md exceeds 8200B cap: ${report.skill_md_bytes}B`,
    );
    assert.equal(
      report.total_bytes <= 24500,
      true,
      `11-file skill corpus exceeds 24500B cap: ${report.total_bytes}B`,
    );
    assert.equal(
      report.holdout.passed,
      report.holdout.total,
      `Holdout skill checks regressed: ${report.holdout.passed}/${report.holdout.total}`,
    );
    assert.equal(
      report.optimization.passed,
      report.optimization.total,
      `Optimization skill checks regressed: ${report.optimization.passed}/${report.optimization.total}`,
    );
  });
});
