#!/usr/bin/env node
// Standalone deterministic property-based, stateful, differential, and async-interleaving
// invariant checker for autoSkill core quality gates.
// Usage: node scripts/dynamic-invariant-check.mts [--seed=<int>] [--runs=<int>]

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPlanProgressSafe } from '../skills/autoskill/app/autoskill/case-submission-design-gate.mts';
import { collectEvidence } from '../skills/autoskill/app/autoskill/coverage/evidence.mts';
import { classifyGaps } from '../skills/autoskill/app/autoskill/coverage/gaps.mts';
import {
  applyControlAttributionToCompletionGate,
  evaluateCompletionCoverageGate,
  type ControlAttributionInput,
} from '../skills/autoskill/app/autoskill/coverage/gate.mts';
import { buildCoverageMatrix } from '../skills/autoskill/app/autoskill/coverage/matrix.mts';
import { deriveObligations } from '../skills/autoskill/app/autoskill/coverage/obligations.mts';
import {
  classifyCasePriority,
  classifyScenarioBranches,
  isStyleOnlyCase,
} from '../skills/autoskill/app/autoskill/design/branch-quota.mts';
import { buildScenarioSignature } from '../skills/autoskill/app/autoskill/design/deduplicate.mts';
import {
  canonicalizeControlId,
  normalizeRowTemplate,
} from '../skills/autoskill/app/autoskill/inventory/deduplicate.mts';
import { tryLock } from '../skills/autoskill/app/autoskill/native-locks.mts';
import { projectProgress } from '../skills/autoskill/app/autoskill/plan-coverage.mts';
import {
  STYLE_ONLY_ASSERTION,
  UNSCOPED_BODY_CONTAINS,
  checkStyleOnlyAssertion,
  checkUnscopedBodyContains,
} from '../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import { classifyCaseSignals } from '../skills/autoskill/app/autoskill/testing/qa-depth-audit.mts';

interface CliOptions {
  seed: number;
  runs: number;
}

interface SuiteResult {
  name: string;
  runs: number;
  passed: boolean;
  failure?: {
    iter: number;
    message: string;
    shrunk?: unknown;
  };
  diagnostics?: Record<string, unknown>;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let seed = 20261219;
  let runs = 300;
  for (const arg of argv) {
    if (arg.startsWith('--seed=')) {
      const parsed = Number.parseInt(arg.slice('--seed='.length), 10);
      if (Number.isFinite(parsed)) seed = parsed;
    } else if (arg.startsWith('--runs=')) {
      const parsed = Number.parseInt(arg.slice('--runs='.length), 10);
      if (Number.isFinite(parsed) && parsed > 0) runs = parsed;
    }
  }
  return { seed, runs };
}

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

async function runStatefulProgressSuite(seed: number, runs: number): Promise<SuiteResult> {
  const rng = createSeededRng(seed ^ 0x1111);
  const statuses = ['通过', '失败', '阻塞', '未执行', '通过'] as const;

  const tmpRoot = mkdtempSync(join(tmpdir(), 'as-dyn-progress-'));
  try {
    // Smoke-check real plan-coverage.mts / case-submission-design-gate.mts contracts.
    const projResult = projectProgress('nonexistent-dyn-project', { root: tmpRoot });
    if (projResult !== null) {
      return {
        name: 'stateful_progress_invariants',
        runs: 1,
        passed: false,
        failure: { iter: 0, message: 'Expected projectProgress to return null on empty workspace' },
      };
    }
    const safeResult = await readPlanProgressSafe('nonexistent-dyn-project', { root: tmpRoot });
    if (safeResult !== null) {
      return {
        name: 'stateful_progress_invariants',
        runs: 1,
        passed: false,
        failure: { iter: 0, message: 'Expected readPlanProgressSafe to return null on empty workspace' },
      };
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  for (let i = 0; i < runs; i += 1) {
    const featureCount = 1 + Math.floor(rng() * 4);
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
    const caseCount = 1 + Math.floor(rng() * 6);
    const cases = Array.from({ length: caseCount }, (_, idx) => ({
      id: `TC-${idx + 1}`,
      feature_id: features[idx % features.length]?.feature_id,
      scenario_ids: [scenarios[idx % scenarios.length]?.scenario_id],
      status: pick(rng, statuses),
      assertions: rng() > 0.35 ? [{ assertion: 'contains', expected: `ok-${idx}` }] : [],
    }));
    const evidence = collectEvidence({ obligations, cases });
    const matrix = buildCoverageMatrix({ obligations, evidence });

    const notRunIds = new Set(evidence.buckets.not_run.map((c) => c.case_id));
    for (const c of evidence.buckets.unverified) {
      if (notRunIds.has(c.case_id)) {
        return {
          name: 'stateful_progress_invariants',
          runs: i + 1,
          passed: false,
          failure: { iter: i, message: `Unverified case ${c.case_id} downgraded to not_run`, shrunk: { case_id: c.case_id } },
        };
      }
    }
    for (const c of evidence.buckets.blocked) {
      if (notRunIds.has(c.case_id)) {
        return {
          name: 'stateful_progress_invariants',
          runs: i + 1,
          passed: false,
          failure: { iter: i, message: `Blocked case ${c.case_id} downgraded to not_run`, shrunk: { case_id: c.case_id } },
        };
      }
    }
    if (matrix.pass_rate.judged > 0 && matrix.metric_details.execution_coverage.numerator < matrix.pass_rate.judged) {
      return {
        name: 'stateful_progress_invariants',
        runs: i + 1,
        passed: false,
        failure: {
          iter: i,
          message: `executed (${matrix.metric_details.execution_coverage.numerator}) < judged (${matrix.pass_rate.judged})`,
          shrunk: { executed: matrix.metric_details.execution_coverage.numerator, judged: matrix.pass_rate.judged },
        },
      };
    }
  }

  return { name: 'stateful_progress_invariants', runs, passed: true };
}

function runControlAttributionPbt(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x2222);
  const obligations = deriveObligations({
    design: {
      features: [{ feature_id: 'F-PBT', name: 'PBT', kind: 'action' }],
      scenarios: [{ scenario_id: 'S-PBT-1', feature_id: 'F-PBT', type: '正常', required: true }],
    },
  });
  const evidence = collectEvidence({
    obligations,
    cases: [
      {
        id: 'TC-1',
        feature_id: 'F-PBT',
        scenario_ids: ['S-PBT-1'],
        status: '通过',
        assertions: [{ assertion: 'contains', expected: 'OK' }],
      },
    ],
  });
  const matrixResult = buildCoverageMatrix({ obligations, evidence });
  const gaps = classifyGaps({ obligations, evidence, matrixResult });
  const baseGate = evaluateCompletionCoverageGate({ obligations, evidence, matrixResult, gaps });

  const violates = (input: ControlAttributionInput): string | null => {
    const applied = applyControlAttributionToCompletionGate(baseGate, input);
    const full = evaluateCompletionCoverageGate({
      obligations,
      evidence,
      matrixResult,
      gaps,
      controlAttribution: input,
    });
    if (input.observed_count === 0 && !input.verified_non_interactive) {
      if (applied.can_claim_full_coverage || full.can_claim_full_coverage) {
        return 'ZERO_CONTROLS_OBSERVED failed to block can_claim_full_coverage';
      }
    }
    if (input.observed_count > 0 && input.attributed_count < input.observed_count) {
      if (applied.can_claim_full_coverage || full.can_claim_full_coverage) {
        return 'UNATTRIBUTED_CONTROLS failed to block can_claim_full_coverage';
      }
      if (applied.verdict === 'complete_pass' || full.verdict === 'complete_pass') {
        return 'UNATTRIBUTED_CONTROLS allowed complete_pass verdict';
      }
    }
    return null;
  };

  for (let i = 0; i < runs; i += 1) {
    const observed = Math.floor(rng() * 16);
    const attributed = observed === 0 ? 0 : Math.floor(rng() * (observed + 1));
    const verifiedNonInteractive = rng() > 0.5;
    const unattributedCount = Math.max(0, observed - attributed);
    const input: ControlAttributionInput = {
      observed_count: observed,
      attributed_count: attributed,
      verified_non_interactive: verifiedNonInteractive,
      unattributed: Array.from({ length: Math.min(unattributedCount, 4) }, (_, idx) => ({
        route: `/r-${idx}`,
        role: 'button',
        name: `btn-${idx}`,
      })),
    };
    const msg = violates(input);
    if (msg) {
      // Automatic shrinking toward smallest failing (observed, attributed).
      let shrunk: ControlAttributionInput = input;
      for (let obs = 0; obs <= input.observed_count; obs += 1) {
        const attr = Math.min(input.attributed_count, obs);
        const candidate: ControlAttributionInput = {
          observed_count: obs,
          attributed_count: attr,
          verified_non_interactive: input.verified_non_interactive,
        };
        if (violates(candidate)) {
          shrunk = candidate;
          break;
        }
      }
      return {
        name: 'control_attribution_pbt',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: msg, shrunk },
      };
    }
  }

  return { name: 'control_attribution_pbt', runs, passed: true };
}

function runStructuralInvariancePbt(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x3333);
  const actions = ['fill', 'select', 'type'] as const;
  const assertions = ['contains', 'equals', 'value'] as const;

  for (let i = 0; i < runs; i += 1) {
    const action = pick(rng, actions);
    const assertion = pick(rng, assertions);
    const valA = String(Math.floor(rng() * 1000));
    const valB = String(Number(valA) + 1 + Math.floor(rng() * 100));
    const base = {
      scenario_id: `S-${i}`,
      feature_id: `F-${i % 9}`,
      method: 'ui',
      title: `Title ${i} alpha`,
      extensions: {
        automation: {
          start_url: `http://localhost/p-${i % 5}`,
          actions: [{ action, selector: `#el-${i % 4}`, value: valA, title: `step-${i}` }],
          assertions: [{ assertion, selector: '#out', expected: `exp-${valA}` }],
        },
      },
    };
    const renamed = {
      ...base,
      title: `Renamed ${i} omega`,
      extensions: {
        automation: {
          start_url: base.extensions.automation.start_url,
          actions: [{ action, selector: `#el-${i % 4}`, value: valA, title: `other-${i}` }],
          assertions: [{ assertion, selector: '#out', expected: `exp-${valA}` }],
        },
      },
    };
    const boundary = {
      ...base,
      extensions: {
        automation: {
          start_url: base.extensions.automation.start_url,
          actions: [{ action, selector: `#el-${i % 4}`, value: valB, title: `step-${i}` }],
          assertions: [{ assertion, selector: '#out', expected: `exp-${valB}` }],
        },
      },
    };
    if (buildScenarioSignature(base) !== buildScenarioSignature(renamed)) {
      return {
        name: 'structural_invariance_pbt',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: 'buildScenarioSignature changed on title rename', shrunk: { base, renamed } },
      };
    }
    if (buildScenarioSignature(base) === buildScenarioSignature(boundary)) {
      return {
        name: 'structural_invariance_pbt',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: 'buildScenarioSignature collided on distinct boundary values', shrunk: { valA, valB } },
      };
    }

    const rowIdx = 1 + Math.floor(rng() * 50);
    const rawRow = i % 2 === 0
      ? `table > tbody > tr:nth-child(${rowIdx}) > td > button`
      : `[role="row"]:nth-of-type(${rowIdx}) a.edit`;
    const once = normalizeRowTemplate(rawRow);
    const twice = normalizeRowTemplate(once);
    if (once !== twice) {
      return {
        name: 'structural_invariance_pbt',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: 'normalizeRowTemplate is not idempotent', shrunk: { rawRow, once, twice } },
      };
    }

    const frameA = canonicalizeControlId('p1', {
      selector: '#save',
      role: 'button',
      label: 'Save',
      frame_path: `iframe#f${i}`,
    });
    const frameB = canonicalizeControlId('p1', {
      selector: '#save',
      role: 'button',
      label: 'Save',
      frame_path: `iframe#f${i + 1}`,
    });
    const shadowA = canonicalizeControlId('p1', {
      selector: '#save',
      role: 'button',
      label: 'Save',
      shadow_path: `host-${i}>inner`,
    });
    if (frameA === frameB || frameA === shadowA || frameB === shadowA) {
      return {
        name: 'structural_invariance_pbt',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: 'canonicalizeControlId collided across frame_path/shadow_path', shrunk: { frameA, frameB, shadowA } },
      };
    }
  }

  return { name: 'structural_invariance_pbt', runs, passed: true };
}

function runDialogCancelDifferentialFuzz(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x4444);
  const happyPrefixes = ['验证订单列表页包含', '确认商品详情展示', '正常保存后提示信息显示', '检查表单底部存在'] as const;
  const bareTokens = ['取消', '关闭', 'cancel'] as const;
  const happySuffixes = ['按钮且页面正常渲染', '图标并可正常提交', '文案且正常展示', '入口并保持登录状态'] as const;

  let branchQuotaFalsePositives = 0;

  for (let i = 0; i < runs; i += 1) {
    const token = pick(rng, bareTokens);
    const title = `${pick(rng, happyPrefixes)}${token}${pick(rng, happySuffixes)}`;
    const sample = {
      id: `TC-FUZZ-${i}`,
      title,
      steps: ['1. 打开目标页面', '2. 核对主流程正常保存'],
      expected: '保存成功且列表刷新',
      extensions: {
        automation: {
          start_url: 'http://localhost/orders',
          actions: [{ action: 'click', selector: '#save' }],
          assertions: [{ assertion: 'contains', expected: '已保存' }],
        },
      },
    };
    const qaSig = classifyCaseSignals(sample);
    if (qaSig.hasDialogDismiss || qaSig.isNegative) {
      return {
        name: 'dialog_cancel_differential_fuzz',
        runs: i + 1,
        passed: false,
        failure: { iter: i, message: 'qa-depth-audit false positive on bare cancel/close prose', shrunk: { title } },
      };
    }

    const bq = classifyScenarioBranches(sample);
    if (bq.branches.has('dialog_cancel_or_negative')) {
      branchQuotaFalsePositives += 1;
    }
  }

  return {
    name: 'dialog_cancel_differential_fuzz',
    runs,
    passed: true,
    diagnostics: {
      qa_depth_audit_false_positives: 0,
      branch_quota_bare_prose_false_positives: branchQuotaFalsePositives,
      note: branchQuotaFalsePositives > 0
        ? 'design/branch-quota.mts:14 still matches bare 取消/cancel without dialog context (known out-of-scope finding)'
        : 'aligned',
    },
  };
}

async function runLockInterleavingFuzz(seed: number, runs: number): Promise<SuiteResult> {
  const rng = createSeededRng(seed ^ 0x5555);
  const lockDir = mkdtempSync(join(tmpdir(), 'as-dyn-lock-'));
  const lockFile = join(lockDir, 'session.lock');
  const workers = 4;
  const iterations = Math.min(runs, 40);

  try {
    let completed = 0;
    let activeOwners = 0;
    let maxConcurrentOwners = 0;
    let contentionRetries = 0;

    const runWorker = async (workerId: number): Promise<void> => {
      for (let step = 0; step < Math.ceil(iterations / workers); step += 1) {
        let release: (() => void) | null = null;
        while (!release) {
          release = tryLock(lockFile, true);
          if (!release) {
            contentionRetries += 1;
            const delayMs = 1 + Math.floor(rng() * 5);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }
        }
        try {
          activeOwners += 1;
          if (activeOwners > maxConcurrentOwners) maxConcurrentOwners = activeOwners;
          const workDelayMs = Math.floor(rng() * 3);
          if (workDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, workDelayMs));
          }
          completed += 1;
        } finally {
          activeOwners -= 1;
          release();
        }
        void workerId;
      }
    };

    await Promise.all(Array.from({ length: workers }, (_, id) => runWorker(id)));
    const expectedCompleted = workers * Math.ceil(iterations / workers);

    if (maxConcurrentOwners > 1) {
      return {
        name: 'async_lock_interleaving_fuzz',
        runs: expectedCompleted,
        passed: false,
        failure: {
          iter: 0,
          message: `Mutual exclusion violated: maxConcurrentOwners=${maxConcurrentOwners}`,
          shrunk: { maxConcurrentOwners },
        },
      };
    }
    if (completed !== expectedCompleted) {
      return {
        name: 'async_lock_interleaving_fuzz',
        runs: expectedCompleted,
        passed: false,
        failure: {
          iter: 0,
          message: `Lost completion: completed=${completed}, expected=${expectedCompleted}`,
          shrunk: { completed, expectedCompleted },
        },
      };
    }
    return {
      name: 'async_lock_interleaving_fuzz',
      runs: expectedCompleted,
      passed: true,
      diagnostics: { max_concurrent_owners: maxConcurrentOwners, contention_retries: contentionRetries },
    };
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function runNegatedProseAndRadioToggleFuzz(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x6666);
  const templates = [
    '核对第一项取消',
    '核对第一项取消选中',
    '检查表单底部存在关闭文案且无异常',
    '提交后页面渲染成功且无错误',
    '列表刷新完成无报错',
    '详情页展示完整无故障',
    '切换单选后确认首项未报错且无异常',
    '正常输入后没有错误',
    '提交成功且未出现错误提示',
    '没有异常',
    '无异常报错',
    'save form with no error',
    'reload list without error',
  ] as const;

  let branchQuotaFalsePositives = 0;

  for (let i = 0; i < runs; i += 1) {
    const title = pick(rng, templates);
    const sample = {
      id: `TC-NEG-FUZZ-${i}`,
      title,
      steps: ['1. 打开目标页面', '2. 切换单选或点击保存'],
      expected: '状态更新且无异常无错误',
      extensions: {
        automation: {
          start_url: 'http://localhost/form',
          actions: [{ action: 'click', selector: '#opt-2' }],
          assertions: [{ assertion: 'checked', selector: '#opt-1', expected: false }],
        },
      },
    };
    const sig = classifyCaseSignals(sample);
    if (sig.isNegative || sig.hasDialogDismiss || sig.hasNegativeAssertion) {
      return {
        name: 'negated_prose_and_radio_toggle_fuzz',
        runs: i + 1,
        passed: false,
        failure: {
          iter: i,
          message: 'qa-depth-audit false positive on negated prose or radio toggle',
          shrunk: { title, isNegative: sig.isNegative, hasDialogDismiss: sig.hasDialogDismiss, hasNegativeAssertion: sig.hasNegativeAssertion },
        },
      };
    }
    const bq = classifyScenarioBranches(sample);
    if (bq.isNegative || bq.branches.has('dialog_cancel_or_negative')) {
      branchQuotaFalsePositives += 1;
    }
  }

  return {
    name: 'negated_prose_and_radio_toggle_fuzz',
    runs,
    passed: true,
    diagnostics: {
      qa_depth_audit_false_positives: 0,
      branch_quota_false_positives: branchQuotaFalsePositives,
    },
  };
}

function runFunctionalFirstGatePbt(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x7777);
  const mutatingOps = ['fill', 'type', 'select', 'check', 'click'] as const;
  const styleKinds = ['style', 'css', 'color', 'class', 'visible', 'font', 'width', 'height', 'opacity'] as const;
  const bodyTargets = ['css=body', 'body', 'html>body'] as const;

  for (let i = 0; i < runs; i += 1) {
    const op = pick(rng, mutatingOps);
    const styleKind = pick(rng, styleKinds);
    const bodyTarget = pick(rng, bodyTargets);
    const actions = [{ action: op, selector: `#ctrl-${i % 7}`, value: `v-${i}` }];

    const styleErr = checkStyleOnlyAssertion(`TC-STYLE-${i}`, actions, [
      { assertion: styleKind, selector: '#target', expected: '16px' },
    ]);
    if (!styleErr || styleErr.code !== STYLE_ONLY_ASSERTION) {
      return {
        name: 'functional_first_gate_pbt',
        runs: i + 1,
        passed: false,
        failure: {
          iter: i,
          message: 'Expected STYLE_ONLY_ASSERTION for style-only postcondition after mutation',
          shrunk: { op, styleKind, got: styleErr?.code ?? null },
        },
      };
    }

    const bodyWarn = checkUnscopedBodyContains(`TC-BODY-${i}`, actions, [
      { assertion: 'contains', selector: bodyTarget, expected: `ok-${i}` },
    ]);
    if (!bodyWarn || bodyWarn.code !== UNSCOPED_BODY_CONTAINS) {
      return {
        name: 'functional_first_gate_pbt',
        runs: i + 1,
        passed: false,
        failure: {
          iter: i,
          message: 'Expected UNSCOPED_BODY_CONTAINS for css=body contains after mutation',
          shrunk: { op, bodyTarget, got: bodyWarn?.code ?? null },
        },
      };
    }
  }

  return { name: 'functional_first_gate_pbt', runs, passed: true };
}

function runPriorityRankingPbt(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0x8888);
  const mutOps = ['fill', 'select', 'click', 'submit'] as const;
  const styleAsserts = ['css', 'style', 'color', 'font_size'] as const;

  for (let i = 0; i < runs; i += 1) {
    const mutationCase = {
      id: `TC-MUT-${i}`,
      title: `提交订单 ${i}`,
      extensions: {
        automation: {
          actions: [{ action: pick(rng, mutOps), selector: '#save' }],
          assertions: [{ assertion: 'contains', selector: '.result', expected: 'Saved' }],
        },
      },
    };
    const negBoundaryCase = {
      id: `TC-NEG-${i}`,
      title: `核对非法输入拒绝边界 ${i}`,
      type: '边界',
      extensions: {
        automation: {
          actions: [],
          assertions: [{ assertion: 'contains', selector: '.err', expected: 'invalid' }],
        },
      },
    };
    const readCase = {
      id: `TC-READ-${i}`,
      title: `查看详情页内容 ${i}`,
      extensions: {
        automation: {
          actions: [],
          assertions: [{ assertion: 'contains', selector: '.detail', expected: 'Alice' }],
        },
      },
    };
    const styleCase = {
      id: `TC-STYLE-${i}`,
      title: `核对按钮字体颜色 ${i}`,
      extensions: {
        automation: {
          actions: [],
          assertions: [{ assertion: pick(rng, styleAsserts), selector: '#btn', expected: 'red' }],
        },
      },
    };

    const pMut = classifyCasePriority(mutationCase);
    const pNeg = classifyCasePriority(negBoundaryCase);
    const pRead = classifyCasePriority(readCase);
    const pStyle = classifyCasePriority(styleCase);

    const ok =
      pMut.score === 100
      && pNeg.score === 80
      && pRead.score === 50
      && pStyle.score === 10
      && pMut.score > pNeg.score
      && pNeg.score > pRead.score
      && pRead.score > pStyle.score
      && isStyleOnlyCase(styleCase) === true
      && isStyleOnlyCase(mutationCase) === false;

    if (!ok) {
      return {
        name: 'priority_ranking_pbt',
        runs: i + 1,
        passed: false,
        failure: {
          iter: i,
          message: 'Priority ranking invariant violated',
          shrunk: {
            mutation: { tier: pMut.tier, score: pMut.score },
            negative_boundary: { tier: pNeg.tier, score: pNeg.score },
            read: { tier: pRead.tier, score: pRead.score },
            style: { tier: pStyle.tier, score: pStyle.score, is_style_only: isStyleOnlyCase(styleCase) },
          },
        },
      };
    }
  }

  return { name: 'priority_ranking_pbt', runs, passed: true };
}

async function main(): Promise<void> {
  const { seed, runs } = parseCliArgs(process.argv.slice(2));
  const suites: SuiteResult[] = [
    await runStatefulProgressSuite(seed, runs),
    runControlAttributionPbt(seed, runs),
    runStructuralInvariancePbt(seed, runs),
    runDialogCancelDifferentialFuzz(seed, runs),
    await runLockInterleavingFuzz(seed, runs),
    runNegatedProseAndRadioToggleFuzz(seed, runs),
    runFunctionalFirstGatePbt(seed, runs),
    runPriorityRankingPbt(seed, runs),
  ];

  const passed = suites.filter((s) => s.passed).length;
  const failed = suites.length - passed;
  const report = {
    seed,
    runs,
    passed,
    failed,
    ...(failed > 0 ? { replay_command: `node scripts/dynamic-invariant-check.mts --seed=${seed} --runs=${runs}` } : {}),
    suites,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (failed > 0) process.exitCode = 1;
}

await main();
