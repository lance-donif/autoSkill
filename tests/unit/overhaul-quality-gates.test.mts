import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { compactionCheckpoint } from '../../plugin/host-compaction.mts';
import { collectEvidence } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { classifyGaps } from '../../skills/autoskill/app/autoskill/coverage/gaps.mts';
import {
  evaluateCompletionCoverageGate,
  evaluateDesignCoverageGate,
} from '../../skills/autoskill/app/autoskill/coverage/gate.mts';
import { buildCoverageMatrix } from '../../skills/autoskill/app/autoskill/coverage/matrix.mts';
import {
  checkKindConsistency,
  deriveObligations,
  findOutOfScopeMatch,
  isValidOutOfScopeReason,
  normalizeOutOfScopeList,
  type FeatureObligation,
} from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';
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
  checkCountOnlyAssertion,
  checkReloadOnlyProbe,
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

describe('overhaul-quality-gates: kind downgrade & out_of_scope abuse', () => {
  it('flags interactive controls declared as display with FEATURE_KIND_DOWNGRADE_CONFLICT', () => {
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

  it('rejects fuzzy substring out_of_scope matching and accepts only exact or prefix: rules', () => {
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

  it('rejects short (< 6 non-ws chars) out_of_scope reasons and collects case-level invalid exclusions in gate', () => {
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

describe('overhaul-quality-gates: zero-denominator replay, design gate failure & decoupled metrics', () => {
  it('blocks completion with UNKNOWN_DENOMINATOR_REPLAY and DESIGN_GATE_FAILED', () => {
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

  it('exposes decoupled extended metrics in buildCoverageMatrix', () => {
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

describe('overhaul-quality-gates: effective test gates & qa-depth-audit', () => {
  const interactiveProfile = {
    route_pattern: '/orders',
    interaction_profile: 'form_workflow',
    controls: [{ role: 'button', label: 'Save', control_kind: 'button', in_global_nav: false }],
    baseline_headings: ['Order Management'],
    baseline_button_labels: ['Save'],
    forms: [{ submit_selector: 'button[type=submit]' }],
  };

  it('rejects RELOAD_ONLY_PROBE, COUNT_ONLY_ASSERTION, and WEAK_POSTCONDITION_AFTER_CLICK', () => {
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

  it('rejects tautologies across equals/text/visible/title and select self-echo after click', () => {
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

describe('overhaul-quality-gates: structural deduplication', () => {
  it('collapses renamed-title duplicates while preserving distinct boundary values', () => {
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

describe('overhaul-quality-gates: workflow gate & coverage_mode compaction persistence', () => {
  it('enforces EXPLORE_MODE_WRITE_FORBIDDEN, DESIGN_NOT_FROZEN, and MISSING_DESIGN_BINDING', () => {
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

  it('never downgrades full_coverage to targeted during compaction checkpoint merge', () => {
    const prior = { project_id: 'proj-1', phase: 'DESIGNING', coverage_mode: 'full_coverage' };
    const merged = compactionCheckpoint(
      { project_id: 'proj-1', phase: 'EXECUTING', coverage_mode: 'targeted' },
      prior,
    );
    assert.equal(merged?.coverage_mode, 'full_coverage');
  });
});

describe('overhaul-quality-gates: inventory control identity & display abuse', () => {
  it('infers expected control kind, flags display abuse, and normalizes row templates', () => {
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

  it('separates controls across frame_path and shadow_path in canonicalizeControlId and deduplicateControls', () => {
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

describe('overhaul-quality-gates: seeded property-based & stateful invariants', () => {
  it('preserves buildScenarioSignature title-invariance and boundary sensitivity across 100 seeded cases', () => {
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

  it('maintains coverage progress consistency: Unverified/Blocked never downgraded & executed >= judged', () => {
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

describe('overhaul-quality-gates: control attribution, error contract & cancel-prose regression', () => {
  it('blocks completion on ZERO_CONTROLS_OBSERVED and UNATTRIBUTED_CONTROLS and allows verified_non_interactive', () => {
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

  it('enforces EffectiveTestGateError contract (status=400, isUserError=true)', () => {
    const err = new EffectiveTestGateError('RELOAD_ONLY_PROBE', 'reload only', { case_id: 'TC-1' });
    assert.equal(err.name, 'EffectiveTestGateError');
    assert.equal(err.code, 'RELOAD_ONLY_PROBE');
    assert.equal(err.status, 400);
    assert.equal(err.isUserError, true);
  });

  it('does not misclassify happy-path cases mentioning bare 取消/关闭 as dialog dismiss or negative branches', () => {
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

  it('enforces controlAttribution blocker monotonicity across 80 seeded cases', () => {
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
