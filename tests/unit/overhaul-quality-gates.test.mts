import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compactionCheckpoint } from '../../plugin/host-compaction.mts';
import { inspectUiCases } from '../../skills/autoskill/app/autoskill/case-submission-normalize.mts';
import { collectEvidence } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { classifyGaps } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import {
  evaluateCompletionCoverageGate,
  evaluateDesignCoverageGate,
} from '../../skills/autoskill/app/autoskill/coverage/gate.mts';
import {
  buildCoverageMatrix,
  summarizeCoverageMatrixCompact,
} from '../../skills/autoskill/app/autoskill/coverage/matrix.mts';
import {
  checkKindConsistency,
  deriveObligations,
  findOutOfScopeMatch,
  isValidOutOfScopeReason,
  normalizeOutOfScopeList,
  type FeatureObligation,
} from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';
import {
  classifyCasePriority,
  classifyScenarioBranches,
  isStyleOnlyCase,
} from '../../skills/autoskill/app/autoskill/design/branch-quota.mts';
import {
  buildScenarioSignature,
  deduplicateScenarios,
} from '../../skills/autoskill/app/autoskill/design/deduplicate.mts';
import {
  detectDisplayAbuse,
  inferExpectedControlKind,
} from '../../skills/autoskill/app/autoskill/inventory/constraints.mts';
import {
  canonicalizeControlId,
  deduplicateControls,
  normalizeRowTemplate,
} from '../../skills/autoskill/app/autoskill/inventory/deduplicate.mts';
import {
  EffectiveTestGateError,
  STYLE_ONLY_ASSERTION,
  UNSCOPED_BODY_CONTAINS,
  checkCountOnlyAssertion,
  checkReloadOnlyProbe,
  checkStyleOnlyAssertion,
  checkUnscopedBodyContains,
  checkWeakPostconditionAfterClick,
  evaluateEffectiveUiCase,
} from '../../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import { classifyCaseSignals } from '../../skills/autoskill/app/autoskill/testing/qa-depth-audit.mts';
import {
  assertWorkflowGate,
  detectCoverageMode,
} from '../../skills/autoskill/app/autoskill/testing/workflow-gate.mts';

// Deterministic Mulberry32 PRNG for reproducible property-based tests (no external packages).
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const idx = Math.floor(rng() * items.length);
  return items[idx] as T;
}

void describe('overhaul-quality-gates: kind downgrade & out_of_scope abuse', () => {
  void it('flags interactive controls declared as display with FEATURE_KIND_DOWNGRADE_CONFLICT', () => {
    const features: FeatureObligation[] = [
      {
        feature_id: 'F-SAVE',
        name: 'Save Button',
        module: 'orders',
        kind: 'display',
        page: '/orders',
        source: 'design',
        sources: ['design'],
        discovered: true,
        designed: true,
        rules: '',
        controls: ['Save'],
        options: [],
        constraints: [],
        boundaries: [],
        equivalence_classes: [],
        constraints_unknown: false,
        out_of_scope: false,
        out_of_scope_reason: '',
        has_valid_out_of_scope_reason: false,
      },
    ];
    const controls = [
      {
        control_id: 'ctrl-save',
        label: 'Save',
        name: 'Save',
        tag: 'button',
        role: 'button',
        control_kind: 'button',
        in_global_nav: false,
      },
    ];

    const conflicts = checkKindConsistency(features, controls);
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]?.code, 'FEATURE_KIND_DOWNGRADE_CONFLICT');
    assert.equal(conflicts[0]?.inventory_kind, 'action');
    assert.equal(conflicts[0]?.declared_kind, 'display');

    const obligations = {
      ...deriveObligations({}),
      features: features.map((f) => ({ ...f, kind_conflicts: conflicts })),
    };
    const evidence = collectEvidence({ obligations, cases: [] });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });
    const gate = evaluateDesignCoverageGate({ obligations, matrixResult, gaps });
    assert.equal(gate.passed, false);
    assert.ok(gate.blockers.some((b) => b.includes('FEATURE_KIND_DOWNGRADE_CONFLICT')));
  });

  void it('rejects fuzzy substring out_of_scope matching and accepts only exact or prefix: rules', () => {
    const outOfScope = normalizeOutOfScopeList([
      { target: 'auth', reason: '第三方单点登录接口不在本期测试范围' },
      { target: 'prefix:legacy_', reason: '历史归档模块已完成下线评审不再测试' },
    ]);

    assert.equal(findOutOfScopeMatch(outOfScope, ['oauth_login']), null);
    assert.equal(findOutOfScopeMatch(outOfScope, ['auth_settings']), null);
    assert.equal(findOutOfScopeMatch(outOfScope, ['auth'])?.target, 'auth');
    assert.equal(findOutOfScopeMatch(outOfScope, ['legacy_report'])?.target, 'prefix:legacy_');
    assert.equal(findOutOfScopeMatch(outOfScope, ['new_legacy_report']), null);
  });

  void it('rejects short (< 6 non-ws chars) out_of_scope reasons and collects case-level invalid exclusions in gate', () => {
    assert.equal(isValidOutOfScopeReason(''), false);
    assert.equal(isValidOutOfScopeReason('a b c'), false);
    assert.equal(isValidOutOfScopeReason('跳过'), false);
    assert.equal(isValidOutOfScopeReason('暂不测试'), false);
    assert.equal(isValidOutOfScopeReason('外部支付沙箱环境暂不可用'), true);

    const obligations = deriveObligations({
      design: {
        features: [{ feature_id: 'F-PAY', name: 'Pay', kind: 'action' }],
        scenarios: [{ scenario_id: 'S-PAY-1', feature_id: 'F-PAY', type: '正常', required: true }],
      },
    });
    const evidence = collectEvidence({
      obligations,
      cases: [
        {
          id: 'TC-PAY-OOS',
          feature_id: 'F-PAY',
          scenario_ids: ['S-PAY-1'],
          out_of_scope: true,
          out_of_scope_reason: '跳过',
        },
      ],
    });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });
    const designGate = evaluateDesignCoverageGate({ obligations, matrixResult, gaps });
    const completionGate = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      designGate,
    });

    assert.ok(completionGate.invalid_out_of_scope.length >= 1);
    assert.equal(completionGate.passed, false);
    assert.ok(completionGate.blockers.some((b) => b.includes('out_of_scope')));
  });
});

void describe('overhaul-quality-gates: zero-denominator replay, design gate failure & decoupled metrics', () => {
  void it('blocks completion with UNKNOWN_DENOMINATOR_REPLAY and DESIGN_GATE_FAILED', () => {
    const obligations = deriveObligations({
      design: {
        features: [{ feature_id: 'F-1', name: 'Create Order', kind: 'action' }],
        scenarios: [{ scenario_id: 'S-1', feature_id: 'F-1', type: '正常', required: true }],
      },
    });
    const evidence = collectEvidence({
      obligations,
      cases: [
        {
          id: 'TC-1',
          feature_id: 'F-1',
          scenario_ids: ['S-1'],
          status: '通过',
          assertions: [{ assertion: 'contains', expected: 'OK' }],
        },
      ],
    });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });
    const failedDesignGate = {
      gate: 'design_coverage' as const,
      passed: false,
      verdict: 'incomplete' as const,
      blockers: ['missing negative scenario'],
      warnings: [],
      invalid_out_of_scope: [],
      metrics_checked: { feature_design_coverage: 1, scenario_design_coverage: 0.5 },
    };

    const zeroReplayMatrix = {
      ...matrixResult,
      metric_details: {
        ...matrixResult.metric_details,
        automated_replay_coverage: {
          rate: null,
          percentage: null,
          numerator: 0,
          denominator: 0,
          unknown: true,
        },
      },
    };
    const result = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult: zeroReplayMatrix,
      gaps,
      designGate: failedDesignGate,
      thresholds: { require_replay: true },
    });

    assert.equal(result.passed, false);
    assert.ok(result.blockers.some((b) => b.includes('DESIGN_GATE_FAILED')));
    assert.ok(result.blockers.some((b) => b.includes('UNKNOWN_DENOMINATOR_REPLAY')));
  });

  void it('exposes decoupled extended metrics in buildCoverageMatrix', () => {
    const obligations = deriveObligations({
      design: {
        features: [{ feature_id: 'F-ORD', name: 'Order Flow', kind: 'input' }],
        scenarios: [
          { scenario_id: 'S-POS', feature_id: 'F-ORD', type: '正常', required: true },
          { scenario_id: 'S-NEG', feature_id: 'F-ORD', type: '无效', required: true },
        ],
      },
    });
    const evidence = collectEvidence({
      obligations,
      cases: [
        {
          id: 'TC-POS',
          feature_id: 'F-ORD',
          scenario_ids: ['S-POS'],
          status: '通过',
          assertions: [{ assertion: 'contains', expected: 'Created' }],
        },
      ],
    });
    const matrix = buildCoverageMatrix({ obligations, evidence });
    const details = matrix.metric_details;

    assert.ok('happy_path_coverage' in matrix.metrics);
    assert.ok('negative_path_coverage' in matrix.metrics);
    assert.equal(details.state_transition_coverage.denominator, 0);
    assert.equal(details.state_transition_coverage.rate, null);
    assert.equal(typeof matrix.metrics.evidence_completeness_rate, 'number');
    assert.equal(matrix.metrics.replay_pass_rate, null);
    assert.equal(details.replay_pass_rate.denominator, 0);
    assert.equal(details.replay_coverage.denominator, 1);
    assert.equal(matrix.metrics.replay_coverage, 0);
  });
});

void describe('overhaul-quality-gates: effective test gates & qa-depth-audit', () => {
  const interactiveProfile = {
    route_pattern: '/orders',
    interaction_profile: 'form_workflow',
    controls: [{ role: 'button', label: 'Save', control_kind: 'button', in_global_nav: false }],
    baseline_headings: ['Order Management'],
    baseline_button_labels: ['Save'],
    forms: [{ submit_selector: 'button[type=submit]' }],
  };

  void it('rejects RELOAD_ONLY_PROBE, COUNT_ONLY_ASSERTION, and WEAK_POSTCONDITION_AFTER_CLICK', () => {
    const reloadErr = checkReloadOnlyProbe(
      'TC-REL',
      { id: 'TC-REL', kind: 'ui', steps: ['1. open', '2. reload', '3. check'], expected: '订单列表正常渲染' },
      interactiveProfile,
      [{ action: 'goto', url: 'http://localhost/orders' }, { action: 'reload' }],
      [],
      [{ assertion: 'contains', expected: 'Ready' }],
      false,
    );
    assert.equal(reloadErr?.code, 'RELOAD_ONLY_PROBE');

    const countErr = checkCountOnlyAssertion(
      'TC-CNT',
      [{ action: 'click', locators: [{ by: 'role', role: 'button', name: 'Add' }] }],
      [{ assertion: 'count', selector: 'tr', expected: '3' }],
    );
    assert.equal(countErr?.code, 'COUNT_ONLY_ASSERTION');

    const weakErr = checkWeakPostconditionAfterClick(
      'TC-WEAK',
      interactiveProfile,
      [{ action: 'click', locators: [{ by: 'role', role: 'button', name: 'Submit' }] }],
      [{ assertion: 'visible', selector: '#app-shell' }],
      false,
    );
    assert.equal(weakErr?.code, 'WEAK_POSTCONDITION_AFTER_CLICK');
  });

  void it('rejects tautologies across equals/text/visible/title and select self-echo after click', () => {
    for (const kind of ['contains', 'equals', 'text', 'visible', 'title']) {
      const verdict = evaluateEffectiveUiCase(
        'p',
        {
          id: `TC-TAUT-${kind}`,
          kind: 'ui',
          steps: ['1. open', '2. click save', '3. check label'],
          expected: '保存成功后状态变更',
          extensions: {
            automation: {
              start_url: 'http://localhost/orders',
              actions: [{ action: 'click', locators: [{ by: 'role', role: 'button', name: 'Save' }] }],
              assertions: [{ assertion: kind, expected: 'Save' }],
            },
          },
        },
        { pageProfile: interactiveProfile },
      );
      assert.equal(verdict.ok, false, `expected tautology failure for ${kind}`);
      assert.equal(verdict.error?.code, 'TAUTOLOGICAL_STATIC_ASSERTION');
    }

    const selectEcho = evaluateEffectiveUiCase(
      'p',
      {
        id: 'TC-ECHO',
        kind: 'ui',
        steps: ['1. open', '2. select status', '3. click save'],
        expected: '订单状态更新成功提示',
        extensions: {
          automation: {
            start_url: 'http://localhost/orders',
            actions: [
              { action: 'select', selector: '#status', value: 'paid' },
              { action: 'click', locators: [{ by: 'role', role: 'button', name: 'Save' }] },
            ],
            assertions: [{ assertion: 'value', selector: '#status', expected: 'paid' }],
          },
        },
      },
      { pageProfile: interactiveProfile },
    );
    assert.equal(selectEcho.ok, false);
    assert.equal(selectEcho.error?.code, 'SELF_ECHO_ASSERTION');

    const titleOnly = classifyCaseSignals({
      id: 'TC-TITLE',
      extensions: {
        automation: {
          start_url: 'http://localhost/orders',
          actions: [],
          assertions: [{ assertion: 'title', expected: 'Orders' }],
        },
      },
    });
    assert.equal(titleOnly.hasLandingContentAssertion, false);
  });
});

void describe('overhaul-quality-gates: structural deduplication', () => {
  void it('collapses renamed-title duplicates while preserving distinct boundary values', () => {
    const base = {
      scenario_id: 'S-A',
      feature_id: 'F-QTY',
      method: 'ui',
      title: 'Minimum quantity accepted',
      extensions: {
        automation: {
          start_url: 'http://localhost/cart',
          actions: [{ action: 'fill', selector: '#qty', value: '1', title: 'Fill min' }],
          assertions: [{ assertion: 'contains', selector: '.total', expected: '$10' }],
        },
      },
    };
    const renamed = {
      ...base,
      scenario_id: 'S-B',
      title: 'Completely different title for same steps',
      extensions: {
        automation: {
          start_url: 'http://localhost/cart',
          actions: [{ action: 'fill', selector: '#qty', value: '1', title: 'Other label' }],
          assertions: [{ assertion: 'contains', selector: '.total', expected: '$10' }],
        },
      },
    };
    const boundary = {
      ...base,
      scenario_id: 'S-C',
      title: 'Minimum quantity accepted',
      extensions: {
        automation: {
          start_url: 'http://localhost/cart',
          actions: [{ action: 'fill', selector: '#qty', value: '999', title: 'Fill max' }],
          assertions: [{ assertion: 'contains', selector: '.total', expected: '$9990' }],
        },
      },
    };

    assert.equal(buildScenarioSignature(base), buildScenarioSignature(renamed));
    assert.notEqual(buildScenarioSignature(base), buildScenarioSignature(boundary));
    const dedup = deduplicateScenarios([base, renamed, boundary]);
    assert.equal(dedup.stats.kept_count, 2);
    assert.equal(dedup.stats.duplicate_count, 1);
  });
});

void describe('overhaul-quality-gates: workflow gate & coverage_mode compaction persistence', () => {
  void it('enforces EXPLORE_MODE_WRITE_FORBIDDEN, DESIGN_NOT_FROZEN, and MISSING_DESIGN_BINDING', () => {
    assert.equal(detectCoverageMode('请对整个站点做完整测试'), 'full_coverage');
    assert.equal(detectCoverageMode('full_coverage audit'), 'full_coverage');
    assert.equal(detectCoverageMode('只验证登录按钮'), 'targeted');

    const exploreWrite = assertWorkflowGate('click', { mode: 'explore', phase: 'DISCOVERING' });
    assert.equal(exploreWrite.allowed, false);
    assert.equal(exploreWrite.code, 'EXPLORE_MODE_WRITE_FORBIDDEN');

    const notFrozen = assertWorkflowGate('fill', { mode: 'execute', phase: 'DESIGNING', case_id: 'TC-1' });
    assert.equal(notFrozen.allowed, false);
    assert.equal(notFrozen.code, 'DESIGN_NOT_FROZEN');

    const missingBinding = assertWorkflowGate('fill', {
      mode: 'execute',
      phase: 'FROZEN',
      frozen: true,
    });
    assert.equal(missingBinding.allowed, false);
    assert.equal(missingBinding.code, 'MISSING_DESIGN_BINDING');

    const allowed = assertWorkflowGate('fill', {
      mode: 'execute',
      phase: 'EXECUTING',
      frozen: true,
      case_id: 'TC-1',
      coverage_mode: 'full_coverage',
    });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.coverage_mode, 'full_coverage');
  });

  void it('never downgrades full_coverage to targeted during compaction checkpoint merge', () => {
    const prior = { project_id: 'proj-1', phase: 'DESIGNING', coverage_mode: 'full_coverage' };
    const merged = compactionCheckpoint(
      { project_id: 'proj-1', phase: 'EXECUTING', coverage_mode: 'targeted' },
      prior,
    );
    assert.equal(merged?.coverage_mode, 'full_coverage');
  });
});

void describe('overhaul-quality-gates: inventory control identity & display abuse', () => {
  void it('infers expected control kind, flags display abuse, and normalizes row templates', () => {
    const fakeDisplay = { tag: 'button', role: 'button', label: 'Delete', control_kind: 'display' };
    assert.equal(inferExpectedControlKind(fakeDisplay), 'action');
    const abuse = detectDisplayAbuse(fakeDisplay);
    assert.equal(abuse.display_abuse, true);
    assert.equal(abuse.expected_kind, 'action');

    assert.equal(
      normalizeRowTemplate('table > tbody > tr:nth-child(3) > td > button.edit'),
      'table > tbody > tr:nth-child(*) > td > button.edit',
    );
    assert.equal(
      normalizeRowTemplate('[role="row"]:nth-of-type(5) button'),
      '[role="row"]:nth-of-type(*) button',
    );
  });

  void it('separates controls across frame_path and shadow_path in canonicalizeControlId and deduplicateControls', () => {
    const c1 = { page_id: 'p1', selector: '#submit', role: 'button', label: 'Submit', frame_path: 'iframe#a' };
    const c2 = { page_id: 'p1', selector: '#submit', role: 'button', label: 'Submit', frame_path: 'iframe#b' };
    const c3 = { page_id: 'p1', selector: '#submit', role: 'button', label: 'Submit', shadow_path: 'app-shell>my-card' };

    assert.notEqual(canonicalizeControlId('p1', c1), canonicalizeControlId('p1', c2));
    assert.notEqual(canonicalizeControlId('p1', c1), canonicalizeControlId('p1', c3));
    assert.notEqual(canonicalizeControlId('p1', c2), canonicalizeControlId('p1', c3));

    const deduped = deduplicateControls([c1, c2, c3]);
    assert.equal(deduped.length, 3);
  });
});

void describe('overhaul-quality-gates: seeded property-based & stateful invariants', () => {
  void it('preserves buildScenarioSignature title-invariance and boundary sensitivity across 100 seeded cases', () => {
    const seed = 20261219;
    const rng = createSeededRng(seed);
    const actions = ['fill', 'select', 'type'] as const;
    const assertions = ['contains', 'equals', 'value'] as const;

    for (let i = 0; i < 100; i += 1) {
      const action = pick(rng, actions);
      const assertion = pick(rng, assertions);
      const valA = String(Math.floor(rng() * 500));
      const valB = String(Number(valA) + 1 + Math.floor(rng() * 100));
      const sBase = {
        scenario_id: `S-${i}`,
        feature_id: `F-${i % 7}`,
        method: 'ui',
        title: `Title ${i} alpha`,
        extensions: {
          automation: {
            start_url: `http://localhost/page-${i % 5}`,
            actions: [{ action, selector: `#field-${i % 4}`, value: valA, title: `step-${i}` }],
            assertions: [{ assertion, selector: '#out', expected: `exp-${valA}` }],
          },
        },
      };
      const sRenamed = {
        ...sBase,
        title: `Completely Renamed ${i} beta`,
        extensions: {
          automation: {
            start_url: sBase.extensions.automation.start_url,
            actions: [{ action, selector: `#field-${i % 4}`, value: valA, title: `renamed-step-${i}` }],
            assertions: [{ assertion, selector: '#out', expected: `exp-${valA}` }],
          },
        },
      };
      const sMutated = {
        ...sBase,
        extensions: {
          automation: {
            start_url: sBase.extensions.automation.start_url,
            actions: [{ action, selector: `#field-${i % 4}`, value: valB, title: `step-${i}` }],
            assertions: [{ assertion, selector: '#out', expected: `exp-${valB}` }],
          },
        },
      };

      assert.equal(
        buildScenarioSignature(sBase),
        buildScenarioSignature(sRenamed),
        `counterexample seed=${seed} iter=${i}: renamed title changed signature`,
      );
      assert.notEqual(
        buildScenarioSignature(sBase),
        buildScenarioSignature(sMutated),
        `counterexample seed=${seed} iter=${i}: distinct values ${valA} vs ${valB} collided`,
      );
    }
  });

  void it('maintains coverage progress consistency: Unverified/Blocked never downgraded & executed >= judged', () => {
    const seed = 42026;
    const rng = createSeededRng(seed);
    const statuses = ['通过', '失败', '阻塞', '未执行', '通过'] as const;

    for (let i = 0; i < 60; i += 1) {
      const featureCount = 1 + Math.floor(rng() * 3);
      const features = Array.from({ length: featureCount }, (_, idx) => ({
        feature_id: `F-${idx + 1}`,
        name: `Feature ${idx + 1}`,
        kind: 'action',
      }));
      const scenarios = features.map((f, idx) => ({
        scenario_id: `S-${idx + 1}`,
        feature_id: f.feature_id,
        type: idx % 2 === 0 ? '正常' : '无效',
        required: true,
      }));
      const obligations = deriveObligations({ design: { features, scenarios } });
      const caseCount = 1 + Math.floor(rng() * 5);
      const cases = Array.from({ length: caseCount }, (_, idx) => {
        const status = pick(rng, statuses);
        const hasAssertion = rng() > 0.3;
        return {
          id: `TC-${idx + 1}`,
          feature_id: features[idx % features.length]?.feature_id,
          scenario_ids: [scenarios[idx % scenarios.length]?.scenario_id],
          status,
          assertions: hasAssertion ? [{ assertion: 'contains', expected: `ok-${idx}` }] : [],
        };
      });
      const evidence = collectEvidence({ obligations, cases });
      const matrix = buildCoverageMatrix({ obligations, evidence });

      const unverifiedIds = new Set(evidence.buckets.unverified.map((c) => c.case_id));
      const blockedIds = new Set(evidence.buckets.blocked.map((c) => c.case_id));
      const notRunIds = new Set(evidence.buckets.not_run.map((c) => c.case_id));
      for (const id of unverifiedIds) {
        assert.equal(notRunIds.has(id), false, `seed=${seed} iter=${i}: unverified ${id} downgraded to not_run`);
      }
      for (const id of blockedIds) {
        assert.equal(notRunIds.has(id), false, `seed=${seed} iter=${i}: blocked ${id} downgraded to not_run`);
      }
      if (matrix.pass_rate.judged > 0) {
        assert.ok(
          matrix.metric_details.execution_coverage.numerator >= matrix.pass_rate.judged,
          `seed=${seed} iter=${i}: executed ${matrix.metric_details.execution_coverage.numerator} < judged ${matrix.pass_rate.judged}`,
        );
      }
    }
  });
});

void describe('overhaul-quality-gates: control attribution, error contract & cancel-prose regression', () => {
  void it('blocks completion on ZERO_CONTROLS_OBSERVED and UNATTRIBUTED_CONTROLS and allows verified_non_interactive', () => {
    const obligations = deriveObligations({
      design: {
        features: [{ feature_id: 'F-ATTR', name: 'Attr', kind: 'action' }],
        scenarios: [{ scenario_id: 'S-ATTR-1', feature_id: 'F-ATTR', type: '正常', required: true }],
      },
    });
    const evidence = collectEvidence({
      obligations,
      cases: [
        {
          id: 'TC-ATTR-1',
          feature_id: 'F-ATTR',
          scenario_ids: ['S-ATTR-1'],
          status: '通过',
          assertions: [{ assertion: 'contains', expected: 'OK' }],
        },
      ],
    });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });

    const zeroControls = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      controlAttribution: { observed_count: 0, attributed_count: 0, verified_non_interactive: false },
    });
    assert.equal(zeroControls.passed, false);
    assert.equal(zeroControls.can_claim_full_coverage, false);
    assert.equal(zeroControls.can_claim_all_passed, false);
    assert.ok(zeroControls.blockers.some((b) => b.startsWith('ZERO_CONTROLS_OBSERVED:')));

    const verifiedNonInteractive = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      controlAttribution: { observed_count: 0, attributed_count: 0, verified_non_interactive: true },
    });
    assert.equal(
      verifiedNonInteractive.blockers.some((b) => b.startsWith('ZERO_CONTROLS_OBSERVED:')),
      false,
    );

    const unattributed = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      controlAttribution: {
        observed_count: 5,
        attributed_count: 3,
        unattributed: [
          { route: '/orders', role: 'button', name: 'Export CSV' },
          { route: '/orders', role: 'button', name: 'Delete Draft' },
        ],
      },
    });
    assert.equal(unattributed.passed, false);
    assert.equal(unattributed.can_claim_full_coverage, false);
    assert.equal(unattributed.can_claim_all_passed, false);
    assert.ok(unattributed.blockers.some((b) => b.startsWith('UNATTRIBUTED_CONTROLS:')));
  });

  void it('enforces EffectiveTestGateError contract (status=400, isUserError=true)', () => {
    const err = new EffectiveTestGateError('RELOAD_ONLY_PROBE', 'reload only', { case_id: 'TC-1' });
    assert.equal(err.name, 'EffectiveTestGateError');
    assert.equal(err.code, 'RELOAD_ONLY_PROBE');
    assert.equal(err.status, 400);
    assert.equal(err.isUserError, true);
  });

  void it('does not misclassify happy-path cases mentioning bare 取消/关闭 as dialog dismiss or negative branches', () => {
    const happyCancelLabel = classifyCaseSignals({
      id: 'TC-HAPPY-1',
      title: '验证页面包含取消按钮并成功保存订单',
      steps: ['1. 打开订单编辑页', '2. 填写备注并点击保存'],
      expected: '保存成功并显示提示关闭按钮',
      extensions: {
        automation: {
          start_url: 'http://localhost/orders/edit',
          actions: [{ action: 'click', selector: '#save' }],
          assertions: [{ assertion: 'contains', expected: '已保存' }],
        },
      },
    });
    assert.equal(happyCancelLabel.hasDialogDismiss, false);
    assert.equal(happyCancelLabel.isNegative, false);

    const explicitDialogDismiss = classifyCaseSignals({
      id: 'TC-DIALOG-DISMISS',
      title: '验证确认弹窗点击取消后停留原页',
      steps: ['1. 点击删除', '2. 在 confirm 弹窗取消'],
      expected: '记录未被删除',
      extensions: {
        automation: {
          start_url: 'http://localhost/orders',
          actions: [{ action: 'dialog', response: 'dismiss' }],
          assertions: [{ assertion: 'contains', expected: '未删除' }],
        },
      },
    });
    assert.equal(explicitDialogDismiss.hasDialogDismiss, true);
    assert.equal(explicitDialogDismiss.isNegative, true);
  });

  void it('enforces controlAttribution blocker monotonicity across 80 seeded cases', () => {
    const seed = 202612192;
    const rng = createSeededRng(seed);
    const obligations = deriveObligations({
      design: {
        features: [{ feature_id: 'F-PBT', name: 'PBT', kind: 'action' }],
        scenarios: [{ scenario_id: 'S-PBT-1', feature_id: 'F-PBT', type: '正常', required: true }],
      },
    });
    const evidence = collectEvidence({ obligations, cases: [] });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    const gaps = classifyGaps({ obligations, evidence, matrixResult });

    for (let i = 0; i < 80; i += 1) {
      const observed = Math.floor(rng() * 12);
      const attributed = observed === 0 ? 0 : Math.floor(rng() * (observed + 1));
      const verifiedNonInteractive = rng() > 0.5;
      const result = evaluateCompletionCoverageGate({
        obligations,
        evidence,
        matrixResult,
        gaps,
        controlAttribution: {
          observed_count: observed,
          attributed_count: attributed,
          verified_non_interactive: verifiedNonInteractive,
        },
      });

      if (observed === 0 && !verifiedNonInteractive) {
        assert.equal(
          result.can_claim_full_coverage,
          false,
          `counterexample seed=${seed} iter=${i}: zero controls allowed full coverage`,
        );
        assert.ok(
          result.blockers.some((b) => b.startsWith('ZERO_CONTROLS_OBSERVED:')),
          `counterexample seed=${seed} iter=${i}: missing ZERO_CONTROLS_OBSERVED`,
        );
      }
      if (observed > 0 && attributed < observed) {
        assert.equal(
          result.can_claim_full_coverage,
          false,
          `counterexample seed=${seed} iter=${i}: unattributed ${attributed}/${observed} allowed full coverage`,
        );
        assert.ok(
          result.blockers.some((b) => b.startsWith('UNATTRIBUTED_CONTROLS:')),
          `counterexample seed=${seed} iter=${i}: missing UNATTRIBUTED_CONTROLS`,
        );
      }
    }
  });
});

void describe('overhaul-quality-gates: relay round 7 regression lock-in', () => {
  void it('954f134 P1-01: does not misclassify "核对第一项取消" with checked=false as negative', () => {
    const signals = classifyCaseSignals({
      id: 'TC-UI-P101',
      title: '核对第一项取消',
      expected: '核对第一项取消后状态为未选中',
      steps: [
        { action: 'click', target: 'css=input[type="checkbox"]:first-of-type' },
        { action: 'assert', kind: 'checked', target: 'css=input[type="checkbox"]:first-of-type', value: false },
      ],
    });
    assert.equal(signals.isNegative, false);
    assert.equal(signals.isHighValueNegativeOrEdge, false);
    assert.equal(signals.hasNegativeAssertion, false);
  });

  void it('does not misclassify "检查表单底部存在关闭文案且无异常" as negative', () => {
    const signals = classifyCaseSignals({
      id: 'TC-UI-CLOSE-TEXT',
      title: '检查表单底部存在关闭文案且无异常',
      expected: '页面正常展示关闭提示文案且无异常',
      steps: [
        { action: 'assert', kind: 'contains', target: 'css=form footer', value: '关闭' },
      ],
    });
    assert.equal(signals.isNegative, false);
  });

  void it('detects STYLE_ONLY_ASSERTION and UNSCOPED_BODY_CONTAINS on AJAX mutation', () => {
    const styleOnlyErr = checkStyleOnlyAssertion(
      'TC-UI-STYLE',
      [{ action: 'click', target: 'css=#save-btn' }],
      [
        {
          assertion: 'style',
          target: 'css=#status-badge',
          attribute: 'color',
          value: 'green',
        },
      ],
    );
    assert.ok(styleOnlyErr instanceof EffectiveTestGateError);
    assert.equal(styleOnlyErr.code, STYLE_ONLY_ASSERTION);

    const bodyWarn = checkUnscopedBodyContains(
      'TC-UI-AJAX',
      [{ action: 'click', target: 'css=#load-more' }],
      [{ assertion: 'contains', target: 'css=body', expected: 'Loaded' }],
    );
    assert.ok(bodyWarn !== null);
    assert.equal(bodyWarn.code, UNSCOPED_BODY_CONTAINS);

    const verdict = evaluateEffectiveUiCase(
      'proj-r7',
      {
        id: 'TC-UI-004',
        kind: 'ui',
        title: 'AJAX 加载列表并断言页面正文文本',
        scenario: 'AJAX 动态更新验证',
        expected: '列表区域成功刷新并展示 Updated 记录',
        extensions: {
          automation: {
            start_url: 'https://example.com/list',
            actions: [
              { action: 'click', target: 'css=#refresh-list' },
            ],
            assertions: [
              { assertion: 'contains', target: 'css=body', expected: 'Updated' },
            ],
          },
        },
      },
      { pageProfile: null },
    );
    assert.equal(verdict.ok, true);
    assert.ok(
      verdict.warnings?.some((w) => w.code === UNSCOPED_BODY_CONTAINS),
      `expected ${UNSCOPED_BODY_CONTAINS} warning on css=body contains after click`,
    );
  });

  void it('enforces classifyCasePriority ordering, isStyleOnlyCase, and branch-quota cancel/negation filtering', () => {
    const mutation = classifyCasePriority({
      id: 'TC-MUT',
      title: '提交创建表单后列表中出现新记录',
      steps: [
        { action: 'fill', target: 'css=#name', value: 'Alpha' },
        { action: 'click', target: 'css=button[type="submit"]' },
        { action: 'assert', kind: 'contains', target: 'css=#result-list', value: 'Alpha' },
      ],
    });
    const negativeBoundary = classifyCasePriority({
      id: 'TC-NEG',
      title: '空值拦截并显示必填错误提示',
      expected: '表单阻止继续并提示不能为空',
      assertions: [{ kind: 'contains', target: 'css=.error-msg', value: '不能为空' }],
    });
    const readOnly = classifyCasePriority({
      id: 'TC-READ',
      title: '核对页面标题文本',
      assertions: [{ kind: 'text', target: 'css=h1', value: 'Dashboard' }],
    });
    const styleOnly = classifyCasePriority({
      id: 'TC-STY',
      title: '检查按钮颜色样式',
      assertions: [
        {
          kind: 'style',
          target: 'css=.btn-primary',
          attribute: 'color',
          value: 'rgb(0, 0, 255)',
        },
      ],
    });

    assert.equal(mutation.tier, 'functional_mutation');
    assert.equal(negativeBoundary.tier, 'functional_negative_boundary');
    assert.equal(readOnly.tier, 'functional_read');
    assert.equal(styleOnly.tier, 'style_only');

    assert.ok(mutation.score > negativeBoundary.score);
    assert.ok(negativeBoundary.score > readOnly.score);
    assert.ok(readOnly.score > styleOnly.score);

    assert.equal(isStyleOnlyCase({
      id: 'TC-STY',
      title: '检查按钮颜色样式',
      assertions: [
        {
          kind: 'style',
          target: 'css=.btn-primary',
          attribute: 'color',
          value: 'rgb(0, 0, 255)',
        },
      ],
    }), true);
    assert.equal(isStyleOnlyCase({
      id: 'TC-MUT',
      title: '提交创建表单',
      steps: [
        { action: 'click', target: 'css=button[type="submit"]' },
        { action: 'assert', kind: 'contains', target: 'css=#result-list', value: 'Alpha' },
      ],
    }), false);

    const radioToggle = classifyScenarioBranches({
      title: '切换单选框取消选中状态',
      expected: '核对第一项取消后第二项选中',
      steps: [{ action: 'click', target: 'css=input[type="radio"]:nth-of-type(2)' }],
    });
    assert.equal(radioToggle.isNegative, false);

    const negatedNoError = classifyScenarioBranches({
      title: '检查表单底部存在关闭文案且无异常',
      expected: '页面正常展示关闭文案且无异常',
      steps: [{ action: 'assert', kind: 'contains', target: 'css=form footer', value: '关闭' }],
    });
    assert.equal(negatedNoError.isNegative, false);
  });
});

void describe('overhaul-quality-gates: relay leg 7 lock-in (80e7472)', () => {
  void it('stripNegatedProse: excludes negated happy-path phrases while preserving real negatives', () => {
    const nonNegativeTitles = [
      '正常输入后没有错误',
      '提交成功且未出现错误提示',
      '没有异常',
      '无异常报错',
      '无错误提示',
    ];
    for (const title of nonNegativeTitles) {
      const signals = classifyCaseSignals({
        id: `TC-NEGATED-OK-${title}`,
        title,
        expected: title,
        steps: [{ action: 'assert', kind: 'contains', target: 'css=.status', value: '完成' }],
      });
      assert.equal(signals.isNegative, false, `expected isNegative=false for "${title}"`);
    }

    const negativeTitles = ['确认框取消', '输入非法值提示错误'];
    for (const title of negativeTitles) {
      const signals = classifyCaseSignals({
        id: `TC-REAL-NEG-${title}`,
        title,
        expected: title,
        steps: [{ action: 'assert', kind: 'contains', target: 'css=.status', value: '提示' }],
      });
      assert.equal(signals.isNegative, true, `expected isNegative=true for "${title}"`);
    }
  });

  void it('inspectUiCases: forwards UNSCOPED_BODY_CONTAINS warning in PreflightWarning[]', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'autoskill-leg7-inspect-'));
    try {
      const warnings = inspectUiCases(
        'proj-leg7',
        [
          {
            id: 'TC-UI-LEG7-BODY',
            kind: 'ui',
            title: 'AJAX 点击刷新后断言 body 文本',
            scenario: '动态更新验证',
            expected: '列表区域成功更新',
            extensions: {
              automation: {
                start_url: 'https://example.com/list',
                actions: [{ action: 'click', target: 'css=#refresh-list' }],
                assertions: [{ assertion: 'contains', target: 'css=body', expected: 'Updated' }],
              },
            },
          },
        ],
        { root: tempRoot },
      );
      assert.ok(
        warnings.some((w) => w.case_id === 'TC-UI-LEG7-BODY' && w.code === UNSCOPED_BODY_CONTAINS),
        `expected ${UNSCOPED_BODY_CONTAINS} in PreflightWarning[], got: ${JSON.stringify(warnings)}`,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it('coverage/matrix: exposes decoupled execution_pass_rate and assertion_pass_rate and forwards them in summarizeCoverageMatrixCompact', () => {
    const obligations = deriveObligations({
      design: {
        features: [
          { feature_id: 'F-M1', name: 'Feature 1', kind: 'action' },
          { feature_id: 'F-M2', name: 'Feature 2', kind: 'action' },
        ],
        scenarios: [
          { scenario_id: 'S-M1', feature_id: 'F-M1', type: '正常', required: true },
          { scenario_id: 'S-M2', feature_id: 'F-M2', type: '正常', required: true },
        ],
      },
    });
    const evidence = collectEvidence({
      obligations,
      cases: [
        {
          id: 'TC-M1',
          feature_id: 'F-M1',
          scenario_id: 'S-M1',
          status: 'Pass',
          executed: true,
          assertions: [{ kind: 'equals', target: 'css=#status', expected: 'ok' }],
        },
        {
          id: 'TC-M2',
          feature_id: 'F-M2',
          scenario_id: 'S-M2',
          status: 'Fail',
          executed: true,
          assertions: [{ kind: 'equals', target: 'css=#status', expected: 'ok' }],
        },
      ],
    });
    const matrixResult = buildCoverageMatrix({ obligations, evidence });
    assert.ok('execution_pass_rate' in matrixResult.metrics);
    assert.ok('assertion_pass_rate' in matrixResult.metrics);
    assert.equal(matrixResult.metrics.execution_pass_rate, matrixResult.metric_details.execution_pass_rate.rate);
    assert.equal(matrixResult.metrics.assertion_pass_rate, matrixResult.metric_details.assertion_pass_rate.rate);

    const compact = summarizeCoverageMatrixCompact(matrixResult);
    assert.equal(compact.metrics.execution_pass_rate, matrixResult.metrics.execution_pass_rate);
    assert.equal(compact.metrics.assertion_pass_rate, matrixResult.metrics.assertion_pass_rate);
  });

  void it('Relay Leg 32 P0 (mouse 001/002): blocks drag/hover followed only by unscoped body/html contains even with visible assertion', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'leg32-gesture-body-'));
    try {
      const dragCase = {
        id: 'TC-UI-001',
        kind: 'ui',
        title: '拖拽目标后应显示拖放结果',
        expected: '拖放完成后目标区域文本更新',
        extensions: {
          automation: {
            start_url: 'http://example.test/mouse',
            actions: [
              { action: 'drag', locator: 'css=#draggable', target: 'css=#droppable' },
              { assertion: 'visible', locator: 'css=#droppable' },
              { assertion: 'contains', locator: 'css=body', expected: 'drop' },
            ],
          },
        },
      };
      const dragVerdict = evaluateEffectiveUiCase('mouse', dragCase, { pageProfile: null, root: tempRoot });
      assert.equal(dragVerdict.ok, false);
      assert.equal(dragVerdict.error?.code, UNSCOPED_BODY_CONTAINS);

      const hoverCommaCase = {
        id: 'TC-UI-002',
        kind: 'ui',
        title: '悬停后应更新坐标读数',
        expected: '悬停后显示有效坐标',
        extensions: {
          automation: {
            start_url: 'http://example.test/mouse',
            actions: [
              { action: 'hover', locator: 'css=#area' },
              { assertion: 'contains', locator: 'xpath=//body', expected: ',' },
            ],
          },
        },
      };
      const hoverVerdict = evaluateEffectiveUiCase('mouse', hoverCommaCase, { pageProfile: null, root: tempRoot });
      assert.equal(hoverVerdict.ok, false);
      assert.equal(hoverVerdict.error?.code, UNSCOPED_BODY_CONTAINS);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it('Relay Leg 32 P1 (reg 003/004): allows select switch with cross-control isolation assertion on form page', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'leg32-select-isolation-'));
    try {
      const profile = {
        route_pattern: '/javascriptPage.html',
        page_title: 'JavaScript Page',
        forms: [{ submit_selector: 'button[type=submit]', fields: ['#selector', '#selector2'] }],
        headings: ['JavaScript Page'],
        button_labels: ['Submit'],
        interactive_count: 3,
      };
      const reg003 = {
        id: 'TC-UI-003',
        kind: 'ui',
        title: '切换下拉框1不应影响下拉框2',
        expected: '下拉框1变为Bar且下拉框2保持Foo',
        extensions: {
          automation: {
            start_url: 'http://example.test/javascriptPage.html',
            actions: [
              { assertion: 'contains', locator: 'css=#selector option:checked', expected: 'Foo' },
              { action: 'select', locator: 'css=#selector', value: 'Bar' },
              { assertion: 'contains', locator: 'css=#selector option:checked', expected: 'Bar' },
              { assertion: 'contains', locator: 'css=#selector2 option:checked', expected: 'Foo' },
            ],
          },
        },
      };
      const reg004 = {
        id: 'TC-UI-004',
        kind: 'ui',
        title: '切换下拉框2不应影响下拉框1',
        expected: '下拉框2变为Bar且下拉框1保持Foo',
        extensions: {
          automation: {
            start_url: 'http://example.test/javascriptPage.html',
            actions: [
              { assertion: 'contains', locator: 'css=#selector2 option:checked', expected: 'Foo' },
              { action: 'select', locator: 'css=#selector2', value: 'Bar' },
              { assertion: 'contains', locator: 'css=#selector2 option:checked', expected: 'Bar' },
              { assertion: 'contains', locator: 'css=#selector option:checked', expected: 'Foo' },
            ],
          },
        },
      };
      const v3 = evaluateEffectiveUiCase('reg', reg003, { pageProfile: profile, root: tempRoot });
      const v4 = evaluateEffectiveUiCase('reg', reg004, { pageProfile: profile, root: tempRoot });
      assert.equal(v3.ok, true, v3.error?.message);
      assert.equal(v4.ok, true, v4.error?.message);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it('Relay Leg 32 P1 (reg 005): allows click Change the page title! with assert title Changed and visible updatediv', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'leg32-title-change-'));
    try {
      const profile = {
        route_pattern: '/javascriptPage.html',
        page_title: 'Testing Javascript',
        forms: [{ submit_selector: 'button[type=submit]', fields: ['#selector', '#selector2'] }],
        headings: ['Testing Javascript'],
        button_labels: ['Change the page title!'],
        interactive_count: 3,
      };
      const reg005 = {
        id: 'TC-UI-005',
        kind: 'ui',
        title: '点击按钮修改页面标题后标题应更新',
        expected: '页面标题变为Changed且更新区域可见',
        extensions: {
          automation: {
            start_url: 'http://example.test/javascriptPage.html',
            actions: [
              { action: 'click', locator: 'text=Change the page title!' },
              { assertion: 'title', expected: 'Changed' },
              { assertion: 'visible', locator: 'css=#updatediv' },
            ],
          },
        },
      };
      const verdict = evaluateEffectiveUiCase('reg', reg005, { pageProfile: profile, root: tempRoot });
      assert.equal(verdict.ok, true, verdict.error?.message);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  void it('Relay Leg 32 P1 (diagnostic ID): prefers design_case_id/plan over unallocated slot caseObj.id in error messages', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'leg32-diag-id-'));
    try {
      const badCase = {
        id: 'TC-UI-003',
        design_case_id: 'TC-UI-004',
        kind: 'ui',
        title: '悬停后弱断言应报错并显示真实用例ID',
        expected: '报错信息应包含TC-UI-004而非TC-UI-003',
        extensions: {
          automation: {
            start_url: 'http://example.test/mouse',
            actions: [
              { action: 'hover', locator: 'css=#area' },
              { assertion: 'contains', locator: 'css=body', expected: ',' },
            ],
          },
        },
      };
      const verdict = evaluateEffectiveUiCase('mouse', badCase, { pageProfile: null, root: tempRoot });
      assert.equal(verdict.ok, false);
      assert.equal(verdict.error?.details?.case_id, 'TC-UI-004');
      assert.match(String(verdict.error?.message ?? ''), /TC-UI-004/);
      assert.doesNotMatch(String(verdict.error?.message ?? ''), /TC-UI-003/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});


