#!/usr/bin/env node
// Standalone deterministic property-based, stateful, differential, and async-interleaving
// invariant checker for autoSkill core quality gates.
// Usage: node scripts/dynamic-invariant-check.mts [--seed=<int>] [--runs=<int>]

import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { HostJournal } from '../plugin/host-journal.mts';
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
import { maintenancePath, namedLockPath } from '../skills/autoskill/app/autoskill/locking.mts';
import { tryLock } from '../skills/autoskill/app/autoskill/native-locks.mts';
import {
  applyPatchZip,
  V333_BASELINE_DEPS_LOCK_SHA256,
} from '../skills/autoskill/app/autoskill/patch-update.mts';
import { projectProgress } from '../skills/autoskill/app/autoskill/plan-coverage.mts';
import { fire as fireScheduledTask } from '../skills/autoskill/app/autoskill/server/scheduler.mts';
import { mountUi } from '../skills/autoskill/app/autoskill/server/ui-assets.mts';
import {
  STYLE_ONLY_ASSERTION,
  UNSCOPED_BODY_CONTAINS,
  checkStyleOnlyAssertion,
  checkUnscopedBodyContains,
} from '../skills/autoskill/app/autoskill/testing/effective-test-gate.mts';
import { classifyCaseSignals } from '../skills/autoskill/app/autoskill/testing/qa-depth-audit.mts';
import { openZip, packZip } from '../skills/autoskill/app/autoskill/zip.mts';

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

function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function snapshotDirectoryTree(root: string): { digest: string; entries: Record<string, string> } {
  const entries: Record<string, string> = {};
  const walk = (dir: string): void => {
    const names = readdirSync(dir).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const full = join(dir, name);
      const rel = relative(root, full).replaceAll('\\', '/');
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        entries[rel] = `symlink:${readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        entries[rel] = 'dir';
        walk(full);
      } else if (st.isFile()) {
        entries[rel] = `file:${sha256Hex(readFileSync(full))}`;
      } else {
        entries[rel] = 'other';
      }
    }
  };
  walk(root);
  const canonical = Object.keys(entries)
    .sort((a, b) => a.localeCompare(b))
    .map((key) => `${key}=${entries[key]}`)
    .join('\n');
  return { digest: sha256Hex(canonical), entries };
}

async function runHostJournalConcurrencyFuzz(seed: number, runs: number): Promise<SuiteResult> {
  const rng = createSeededRng(seed ^ 0x9999);
  const tmpRoot = mkdtempSync(join(tmpdir(), 'as-dyn-journal-'));
  const journal = new HostJournal(tmpRoot);
  const iterations = Math.min(runs, 60);
  const fields = ['phase', 'active_case_id', 'design_version'] as const;

  try {
    for (let i = 0; i < iterations; i += 1) {
      const scopeKey = `fuzz-scope-${i}`;
      const opCount = 3 + Math.floor(rng() * 7);
      const ops: Array<Record<string, unknown>> = [
        { phase: `phase-${i}-init` },
        { active_case_id: `TC-${i}-init` },
        { design_version: 1 },
      ];
      for (let step = 3; step < opCount; step += 1) {
        const field = pick(rng, fields);
        if (field === 'phase') ops.push({ phase: `phase-${i}-${step}` });
        else if (field === 'active_case_id') ops.push({ active_case_id: `TC-${i}-${step}` });
        else {
          ops.push({ design_version: step + 1 });
        }
      }

      // Track the last valid write emitted for each field.
      const expected: Record<string, unknown> = {};
      for (const op of ops) {
        for (const field of fields) {
          if (op[field] !== undefined) expected[field] = op[field];
        }
      }

      // Fire all updates concurrently on the same scopeKey to force async RMW interleaving.
      await Promise.all(ops.map((op) => journal.saveLifecycle(scopeKey, op)));

      const filePath = journal.lifecyclePath(scopeKey);
      let actual: Record<string, unknown>;
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return {
            name: 'host_journal_concurrency_fuzz',
            runs: i + 1,
            passed: false,
            failure: {
              iter: i,
              message: 'Lifecycle JSON is not a plain object after concurrent saveLifecycle writes',
              shrunk: { seed, scopeKey, ops, expected, raw: parsed },
            },
          };
        }
        actual = parsed as Record<string, unknown>;
      } catch (error) {
        return {
          name: 'host_journal_concurrency_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: `Corrupt lifecycle JSON after concurrent saveLifecycle writes: ${error instanceof Error ? error.message : String(error)}`,
            shrunk: { seed, scopeKey, ops, expected },
          },
        };
      }

      const missingOrStale: Record<string, { expected: unknown; actual: unknown }> = {};
      for (const field of fields) {
        if (actual[field] !== expected[field]) {
          missingOrStale[field] = { expected: expected[field], actual: actual[field] ?? null };
        }
      }

      if (Object.keys(missingOrStale).length > 0) {
        return {
          name: 'host_journal_concurrency_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: `Lost/stale lifecycle fields under concurrent saveLifecycle: ${Object.keys(missingOrStale).join(', ')}`,
            shrunk: {
              seed,
              scopeKey,
              ops,
              expected,
              actual: Object.fromEntries(fields.map((f) => [f, actual[f] ?? null])),
              diff: missingOrStale,
            },
          },
        };
      }
    }

    return { name: 'host_journal_concurrency_fuzz', runs: iterations, passed: true };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runPatchRollbackAtomicityFuzz(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0xaaaa);
  const tmpRoot = mkdtempSync(join(tmpdir(), 'as-dyn-patch-'));
  const iterations = Math.min(runs, 50);

  try {
    for (let i = 0; i < iterations; i += 1) {
      const bundleRoot = join(tmpRoot, `bundle-${i}`);
      const skillDir = join(bundleRoot, 'autoskill');
      mkdirSync(join(skillDir, 'app'), { recursive: true });
      mkdirSync(join(bundleRoot, 'plugin'), { recursive: true });
      mkdirSync(join(bundleRoot, 'docs'), { recursive: true });

      const pkgJson = JSON.stringify({ name: 'autoskill-bundle', version: '1.0.0', dependencies: { foo: '1.0.0' } }, null, 2);
      const skillMd = '# autoSkill test\n';
      const offlineManifest = JSON.stringify({ autoskill: '1.0.0', deps_lock_sha256: V333_BASELINE_DEPS_LOCK_SHA256 }, null, 2);
      writeFileSync(join(bundleRoot, 'package.json'), pkgJson);
      writeFileSync(join(skillDir, 'SKILL.md'), skillMd);
      writeFileSync(join(skillDir, 'offline-manifest.json'), offlineManifest);

      const patchFileCount = 2 + Math.floor(rng() * 4);
      const deletedCount = 1 + Math.floor(rng() * 2);
      const patchMembers: string[] = [];
      const manifestFiles: Record<string, string> = {};
      const zipEntries: Array<{ name: string; data: Buffer }> = [];
      const baselinePkgFiles: Record<string, string> = {
        'package.json': sha256Hex(pkgJson),
        'autoskill/SKILL.md': sha256Hex(skillMd),
        'autoskill/offline-manifest.json': sha256Hex(offlineManifest),
      };

      for (let j = 0; j < patchFileCount; j += 1) {
        const prefix = j % 2 === 0 ? 'plugin' : 'autoskill/app';
        const member = `${prefix}/mod-${i}-${j}.mts`;
        patchMembers.push(member);
        const origBytes = Buffer.from(`export const v = "old-${i}-${j}";\n`, 'utf8');
        const nextBytes = Buffer.from(`export const v = "new-${i}-${j}";\n`, 'utf8');
        const diskPath = join(bundleRoot, member);
        mkdirSync(dirname(diskPath), { recursive: true });
        writeFileSync(diskPath, origBytes);
        baselinePkgFiles[member] = sha256Hex(origBytes);
        manifestFiles[member] = sha256Hex(nextBytes);
        zipEntries.push({ name: member, data: nextBytes });
      }

      const deletedFiles: string[] = [];
      for (let d = 0; d < deletedCount; d += 1) {
        const member = `docs/old-${i}-${d}.md`;
        deletedFiles.push(member);
        const oldBytes = Buffer.from(`deprecated doc ${i}-${d}\n`, 'utf8');
        writeFileSync(join(bundleRoot, member), oldBytes);
        baselinePkgFiles[member] = sha256Hex(oldBytes);
      }

      writeFileSync(
        join(bundleRoot, 'package-manifest.json'),
        JSON.stringify({ version: '1.0.0', files: baselinePkgFiles }, null, 2),
      );

      // Pick random step k to inject a guaranteed write failure (replace target file with a directory
      // so renameSync(tmp, targetPath) throws EISDIR/ENOTEMPTY/EPERM even regardless of uid/permissions).
      const failStep = Math.floor(rng() * patchFileCount);
      const failMember = patchMembers[failStep] as string;
      const failPath = join(bundleRoot, failMember);
      rmSync(failPath, { force: true });
      mkdirSync(failPath, { recursive: true });

      const patchManifest = {
        format: 1,
        kind: 'autoskill-incremental',
        version: '1.0.1',
        deps_lock_sha256: V333_BASELINE_DEPS_LOCK_SHA256,
        files: manifestFiles,
        deleted_files: deletedFiles,
      };
      zipEntries.unshift({ name: 'patch-manifest.json', data: Buffer.from(JSON.stringify(patchManifest), 'utf8') });
      const zipPath = join(tmpRoot, `patch-${i}.zip`);
      writeFileSync(zipPath, packZip(zipEntries, { deterministic: true }));

      const before = snapshotDirectoryTree(bundleRoot);
      let threw: unknown = null;
      try {
        applyPatchZip(zipPath, { skillDir });
      } catch (error) {
        threw = error;
      }

      if (!threw) {
        return {
          name: 'patch_rollback_atomicity_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: 'applyPatchZip unexpectedly succeeded despite injected write failure',
            shrunk: { seed, failStep, failMember, patchFileCount, deletedCount },
          },
        };
      }

      const after = snapshotDirectoryTree(bundleRoot);
      if (after.digest !== before.digest) {
        const allKeys = new Set([...Object.keys(before.entries), ...Object.keys(after.entries)]);
        const mutatedMembers = [...allKeys]
          .filter((key) => before.entries[key] !== after.entries[key])
          .sort((a, b) => a.localeCompare(b));
        return {
          name: 'patch_rollback_atomicity_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: 'Target directory tree SHA-256 changed after mid-patch failure (missing atomic rollback)',
            shrunk: {
              seed,
              fail_step: failStep,
              fail_member: failMember,
              total_patch_files: patchFileCount,
              deleted_files: deletedFiles,
              before_sha256: before.digest,
              after_sha256: after.digest,
              mutated_members: mutatedMembers,
              error: threw instanceof Error ? threw.message : String(threw),
            },
          },
        };
      }
    }

    return { name: 'patch_rollback_atomicity_fuzz', runs: iterations, passed: true };
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

function runZipBombAndSymlinkBoundaryFuzz(seed: number, runs: number): SuiteResult {
  const rng = createSeededRng(seed ^ 0xbbbb);
  const tmpBase = mkdtempSync(join(tmpdir(), 'as-dyn-boundary-'));

  try {
    // Part A: High-compression deflate ZIP bomb check against zip.mts (maxOutputLength limit).
    const uncompressedBytes = 65 * 1024 * 1024; // 65 MiB of zeros (compresses > 1000:1, safe for Node heap)
    const zeroPayload = Buffer.alloc(uncompressedBytes, 0);
    const bombName = `bomb-${seed}.bin`;
    const bombZip = packZip([{ name: bombName, data: zeroPayload, compress: true }], {
      deterministic: true,
      compressLevel: 9,
    });
    const compressedBytes = deflateRawSync(zeroPayload, { level: 9 }).length;
    const ratio = Number((uncompressedBytes / Math.max(1, compressedBytes)).toFixed(1));
    const reader = openZip(bombZip, { maxEntryBytes: 16 * 1024 * 1024 });
    let bombBlocked = false;
    let bombError: string | null = null;
    try {
      const info = reader.getInfo(bombName);
      reader.readEntry(info);
    } catch (error) {
      bombBlocked = true;
      bombError = error instanceof Error ? error.message : String(error);
    } finally {
      reader.close();
    }

    if (!bombBlocked) {
      return {
        name: 'zip_bomb_and_symlink_boundary_fuzz',
        runs: 1,
        passed: false,
        failure: {
          iter: 0,
          message: `ZIP reader decompressed ${uncompressedBytes} bytes (ratio ${ratio}:1) without enforcing maxOutputLength`,
          shrunk: {
            seed,
            vector: 'zip_bomb',
            entry: bombName,
            compressed_bytes: compressedBytes,
            uncompressed_bytes: uncompressedBytes,
            compression_ratio: ratio,
            blocked: false,
          },
        },
      };
    }

    // Part B: Symlink escape check against server/ui-assets.mts.
    const iterations = Math.min(runs, 40);
    for (let i = 0; i < iterations; i += 1) {
      const iterDir = join(tmpBase, `case-${i}`);
      const outsideDir = join(iterDir, 'outside');
      const uiDir = join(iterDir, 'ui');
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(join(uiDir, 'sub'), { recursive: true });

      const secret = `OUTSIDE-SECRET-${seed}-${i}-${Math.floor(rng() * 1e6)}`;
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, secret, 'utf8');
      writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><head></head><body>ok</body></html>', 'utf8');

      const useNested = rng() > 0.5;
      const linkRel = useNested ? 'sub/leak.txt' : 'leak.txt';
      const linkPath = join(uiDir, linkRel);
      symlinkSync(secretFile, linkPath);

      const mounts = new Map<string, (subPath: string, request: {
        method: string;
        headers: { get(name: string, fallback?: string): string | undefined };
        query_params: { getlist(name: string): string[] };
      }) => unknown>();

      const fakeApp = {
        state: {},
        apiRoute: () => undefined,
        mount: (prefix: string, handler: (subPath: string, request: {
          method: string;
          headers: { get(name: string, fallback?: string): string | undefined };
          query_params: { getlist(name: string): string[] };
        }) => unknown) => {
          mounts.set(prefix, handler);
        },
      };

      mountUi(fakeApp, uiDir);
      const fakeReq = {
        method: 'GET',
        headers: { get: (_name: string, fallback?: string) => fallback },
        query_params: { getlist: () => [] },
      };

      for (const [prefix, handler] of mounts.entries()) {
        const res = handler(`/${linkRel}`, fakeReq) as { status_code?: number; body?: Buffer | string; content?: Buffer | string } | null;
        const status = res?.status_code ?? null;
        const rawBody = res?.body ?? res?.content ?? '';
        const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
        if (status === 200 || text.includes(secret)) {
          return {
            name: 'zip_bomb_and_symlink_boundary_fuzz',
            runs: i + 1,
            passed: false,
            failure: {
              iter: i,
              message: `ui-assets leaked outside symlink target via mount "${prefix}" with status ${String(status)}`,
              shrunk: {
                seed,
                vector: 'symlink_escape',
                mount_prefix: prefix,
                requested_path: `/${linkRel}`,
                status_code: status,
                leaked_secret: text.includes(secret),
                zip_bomb_blocked: bombBlocked,
                zip_bomb_error: bombError,
              },
            },
          };
        }
      }
    }

    return {
      name: 'zip_bomb_and_symlink_boundary_fuzz',
      runs: iterations,
      passed: true,
      diagnostics: { zip_bomb_blocked: bombBlocked, zip_bomb_ratio: ratio },
    };
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

async function runAsyncScheduleLockBoundedWaitFuzz(seed: number, runs: number): Promise<SuiteResult> {
  const rng = createSeededRng(seed ^ 0xcccc);
  const tmpRoot = mkdtempSync(join(tmpdir(), 'as-dyn-schedlock-'));
  const prevWorkspace = process.env.AUTOSKILL_WORKSPACE;
  const prevTimeout = process.env.AUTOSKILL_LOCK_TIMEOUT_MS;
  const lockTimeoutMs = 150;
  const breakerMs = 1500;
  const iterations = Math.min(runs, 3);

  process.env.AUTOSKILL_WORKSPACE = tmpRoot;
  process.env.AUTOSKILL_LOCK_TIMEOUT_MS = String(lockTimeoutMs);

  try {
    for (let i = 0; i < iterations; i += 1) {
      const taskId = `fuzz-task-${seed}-${i}-${Math.floor(rng() * 1000)}`;
      const occLockFile = namedLockPath('schedule-occurrence', taskId, tmpRoot);
      const maintFile = maintenancePath(tmpRoot);
      mkdirSync(dirname(occLockFile), { recursive: true });
      mkdirSync(dirname(maintFile), { recursive: true });

      const preHeldOcc = tryLock(occLockFile, true);
      if (!preHeldOcc) {
        return {
          name: 'async_schedule_lock_bounded_wait_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: 'Failed to pre-acquire schedule-occurrence lock for contention fuzz',
            shrunk: { seed, taskId, occLockFile },
          },
        };
      }

      let breakerTimer: ReturnType<typeof setTimeout> | null = null;
      const startedAt = Date.now();
      let outcome: 'resolved' | 'rejected' | 'breaker_timeout' = 'resolved';
      let errorMessage = '';

      try {
        const breaker = new Promise<'__BREAKER__'>((resolve) => {
          breakerTimer = setTimeout(() => resolve('__BREAKER__'), breakerMs);
          breakerTimer.unref?.();
        });
        const task = {
          id: taskId,
          kind: 'replay',
          project_id: 'p-fuzz',
          case_ids: [],
          rule: { kind: 'interval', minutes: 10 },
          enabled: true,
          revision: 1,
          next_due: '2026-12-20T00:00:00.000Z',
          environment_id: 'env-fuzz',
          account_id: 'acc-fuzz',
        };
        const callPromise = fireScheduledTask(task, { trigger: 'schedule' }).then(
          () => ({ kind: 'resolved' as const, msg: '' }),
          (error: unknown) => ({ kind: 'rejected' as const, msg: error instanceof Error ? error.message : String(error) }),
        );
        const raced = await Promise.race([callPromise, breaker]);
        if (raced === '__BREAKER__') {
          outcome = 'breaker_timeout';
          errorMessage = `withAsyncScheduleLock hung past ${breakerMs}ms circuit breaker despite AUTOSKILL_LOCK_TIMEOUT_MS=${lockTimeoutMs}`;
        } else {
          outcome = raced.kind;
          errorMessage = raced.msg;
        }
      } finally {
        if (breakerTimer) clearTimeout(breakerTimer);
        preHeldOcc();
      }

      const elapsedMs = Date.now() - startedAt;
      // Verify the shared maintenance lock is not leaked after timeout/error.
      const maintCheck = tryLock(maintFile, true);
      const sharedLockReleased = Boolean(maintCheck);
      maintCheck?.();

      if (outcome !== 'rejected' || !sharedLockReleased) {
        return {
          name: 'async_schedule_lock_bounded_wait_fuzz',
          runs: i + 1,
          passed: false,
          failure: {
            iter: i,
            message: outcome === 'breaker_timeout'
              ? errorMessage
              : !sharedLockReleased
                ? 'Shared maintenance lock was not released after withAsyncScheduleLock contention'
                : `Expected timeout rejection, got outcome=${outcome}`,
            shrunk: {
              seed,
              task_id: taskId,
              lock_timeout_ms: lockTimeoutMs,
              breaker_ms: breakerMs,
              elapsed_ms: elapsedMs,
              outcome,
              shared_lock_released: sharedLockReleased,
              error: errorMessage,
            },
          },
        };
      }
    }

    return {
      name: 'async_schedule_lock_bounded_wait_fuzz',
      runs: iterations,
      passed: true,
      diagnostics: { lock_timeout_ms: lockTimeoutMs, breaker_ms: breakerMs },
    };
  } finally {
    if (prevWorkspace === undefined) delete process.env.AUTOSKILL_WORKSPACE;
    else {
      process.env.AUTOSKILL_WORKSPACE = prevWorkspace;
    }
    if (prevTimeout === undefined) delete process.env.AUTOSKILL_LOCK_TIMEOUT_MS;
    else {
      process.env.AUTOSKILL_LOCK_TIMEOUT_MS = prevTimeout;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }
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
    await runHostJournalConcurrencyFuzz(seed, runs),
    runPatchRollbackAtomicityFuzz(seed, runs),
    runZipBombAndSymlinkBoundaryFuzz(seed, runs),
    await runAsyncScheduleLockBoundedWaitFuzz(seed, runs),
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
