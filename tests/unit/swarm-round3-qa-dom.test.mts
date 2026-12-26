import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { isStaleCaseEvidence, evaluateReplayEvidence } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import { generateDecisionTableScenarios } from '../../skills/autoskill/app/autoskill/design/decision-table.mts';
import { generateStateTransitionScenarios } from '../../skills/autoskill/app/autoskill/design/state-transition.mts';
import { classifyActionSafety } from '../../skills/autoskill/app/autoskill/exploration/safety.mts';
import { getPageInventoryProfile } from '../../skills/autoskill/app/autoskill/inventory/batch-scanner.mts';
import { createRevision } from '../../skills/autoskill/app/autoskill/inventory/diff.mts';
import { deriveEpBvaSlots } from '../../skills/autoskill/app/autoskill/inventory/ep-bva-card.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import { wouldCreateParentCycle } from '../../skills/autoskill/app/autoskill/inventory/state-tree.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import { buildRegressionExecutionOrder } from '../../skills/autoskill/app/autoskill/regression/scheduler.mts';
import { diffContractVersions, verifyContract } from '../../skills/autoskill/app/autoskill/services/contract.mts';
import { parseOpenApiSpec } from '../../skills/autoskill/app/autoskill/sources/openapi.mts';
import { reconcileSources } from '../../skills/autoskill/app/autoskill/sources/reconcile.mts';
import { parseRequirementsJson } from '../../skills/autoskill/app/autoskill/sources/requirements.mts';
import { evaluateCompletionGate } from '../../skills/autoskill/app/autoskill/testing/completion-gate.mts';
import { assertFormalRecordingStart } from '../../skills/autoskill/app/autoskill/testing/execution-policy.mts';
import {
  PHASES,
  appendDesignPlan,
  bindDesignFreeze,
  freezeDesignPlan,
  getLifecycle,
  isCaseEvidenceValid,
  recordCaseVerification,
  transitionPhase,
} from '../../skills/autoskill/app/autoskill/testing/lifecycle.mts';
import { assertWorkflowGate } from '../../skills/autoskill/app/autoskill/testing/workflow-gate.mts';

function withTempRoot<T>(prefix: string, fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    database.init(root);
    return paths.withWorkspace(root, () => fn(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

void describe('Swarm Round 3 — QA/DOM Audit Fixes', () => {
  void it('P0 lifecycle: rejects non-passing verification statuses and defaults assertion_verified/cold_replay to false', () => {
    withTempRoot('as-r3-lc-status-', (root) => {
      const proj = projects.create('lc-status', 'https://shop.example.test', 'shop', 'lc-status', root);
      const pid = String(proj.id);
      const frozen = freezeDesignPlan(
        pid,
        {
          features: [{ feature_id: 'F-1', name: 'Checkout' }],
          cases: [{ case_id: 'TC-1', feature_id: 'F-1', title: 'Pay order', expected: ['Paid'] }],
        },
        { taskId: 't1', root },
      );
      transitionPhase(pid, PHASES.EXECUTING, { taskId: 't1', root });
      transitionPhase(pid, PHASES.VERIFYING, { taskId: 't1', root });
      transitionPhase(pid, PHASES.AUDITING, { taskId: 't1', root });

      const failed = recordCaseVerification(pid, 'TC-1', { status: 'Fail' }, { taskId: 't1', root });
      assert.equal(failed.assertion_verified, false);
      assert.equal(failed.cold_replay, false);
      assert.equal(isCaseEvidenceValid(pid, 'TC-1', null, { taskId: 't1', root }), false);
      assert.equal(
        isCaseEvidenceValid(pid, 'TC-1', { designVersion: frozen.design_version }, { taskId: 't1', root }),
        false,
      );
      assert.equal(
        isCaseEvidenceValid(
          pid,
          'TC-1',
          { status: 'Fail', assertion_verified: true, cold_replay: true, designVersion: frozen.design_version },
          { taskId: 't1', root },
        ),
        false,
      );
      assert.throws(
        () => transitionPhase(pid, PHASES.COMPLETED, { taskId: 't1', root }),
        (err: unknown) => (err as { code?: string }).code === 'UNVERIFIED_FROZEN_CASES',
      );

      const passed = recordCaseVerification(pid, 'TC-1', { status: '通过' }, { taskId: 't1', root });
      assert.equal(passed.assertion_verified, true);
      assert.equal(passed.cold_replay, true);
      assert.equal(isCaseEvidenceValid(pid, 'TC-1', null, { taskId: 't1', root }), true);
      const completed = transitionPhase(pid, PHASES.COMPLETED, { taskId: 't1', root });
      assert.equal(completed.phase, PHASES.COMPLETED);
    });
  });

  void it('P1 lifecycle: rejects design mutations in terminal COMPLETED phase', () => {
    withTempRoot('as-r3-lc-term-', (root) => {
      const proj = projects.create('lc-term', 'https://shop.example.test', 'shop', 'lc-term', root);
      const pid = String(proj.id);
      freezeDesignPlan(
        pid,
        {
          features: [{ feature_id: 'F-1', name: 'Orders' }],
          cases: [{ case_id: 'TC-1', feature_id: 'F-1', title: 'Create order', expected: ['Created'] }],
        },
        { taskId: 't1', root },
      );
      transitionPhase(pid, PHASES.EXECUTING, { taskId: 't1', root });
      recordCaseVerification(pid, 'TC-1', { status: 'Pass' }, { taskId: 't1', root });
      transitionPhase(pid, PHASES.VERIFYING, { taskId: 't1', root });
      transitionPhase(pid, PHASES.AUDITING, { taskId: 't1', root });
      transitionPhase(pid, PHASES.COMPLETED, { taskId: 't1', root });

      assert.throws(
        () =>
          appendDesignPlan(
            pid,
            { cases: [{ case_id: 'TC-2', feature_id: 'F-1', title: 'Mutate completed', expected: ['No'] }] },
            { taskId: 't1', root },
          ),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_LIFECYCLE_TRANSITION',
      );
      assert.throws(
        () => freezeDesignPlan(pid, { designHash: 'h-new', designVersion: 2 }, { taskId: 't1', root }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_LIFECYCLE_TRANSITION',
      );
      assert.throws(
        () => bindDesignFreeze(pid, { designHash: 'h-new', designVersion: 2, taskId: 't1', root }),
        (err: unknown) => (err as { code?: string }).code === 'INVALID_LIFECYCLE_TRANSITION',
      );
      const lc = getLifecycle(pid, { taskId: 't1', root });
      assert.equal(lc.phase, PHASES.COMPLETED);
      assert.equal(lc.design.cases.length, 1);
      assert.ok(lc.frozen_at);
    });
  });

  void it('P2 lifecycle: rejects idempotency_key reuse with a different payload', () => {
    withTempRoot('as-r3-lc-idem-', (root) => {
      const proj = projects.create('lc-idem', 'https://shop.example.test', 'shop', 'lc-idem', root);
      const pid = String(proj.id);
      const first = appendDesignPlan(
        pid,
        {
          idempotency_key: 'k-same',
          cases: [{ case_id: 'TC-3', feature_id: 'F-1', title: 'Case 3', expected: ['OK'] }],
        },
        { taskId: 't1', root },
      );
      assert.equal(first.idempotent_replay, false);

      const replay = appendDesignPlan(
        pid,
        {
          idempotency_key: 'k-same',
          cases: [{ case_id: 'TC-3', feature_id: 'F-1', title: 'Case 3', expected: ['OK'] }],
        },
        { taskId: 't1', root },
      );
      assert.equal(replay.idempotent_replay, true);

      assert.throws(
        () =>
          appendDesignPlan(
            pid,
            {
              idempotency_key: 'k-same',
              cases: [{ case_id: 'TC-4', feature_id: 'F-1', title: 'Case 4', expected: ['Different'] }],
            },
            { taskId: 't1', root },
          ),
        (err: unknown) => (err as { code?: string }).code === 'IDEMPOTENCY_KEY_CONFLICT',
      );
    });
  });

  void it('P0 execution-policy: rejects unfrozen DESIGNING draft with design_hash/version', () => {
    withTempRoot('as-r3-exec-pol-', (root) => {
      const proj = projects.create('ep-draft', 'https://shop.example.test', 'shop', 'ep-draft', root);
      const pid = String(proj.id);
      const draft = appendDesignPlan(
        pid,
        {
          freeze: false,
          cases: [{ case_id: 'TC-1', feature_id: 'F-1', title: 'Draft case', expected: ['OK'] }],
        },
        { taskId: 't1', root },
      );
      assert.equal(draft.lifecycle_phase, PHASES.DESIGNING);
      assert.ok(draft.design_hash);

      assert.throws(
        () => assertFormalRecordingStart({ projectId: pid, taskId: 't1', caseId: 'TC-1', root }),
        (err: unknown) => (err as { code?: string }).code === 'DESIGN_NOT_FROZEN',
      );

      freezeDesignPlan(pid, {}, { taskId: 't1', root });
      const started = assertFormalRecordingStart({ projectId: pid, taskId: 't1', caseId: 'TC-1', root });
      assert.equal(started.allowed, true);
      assert.equal(started.mode, 'execute');
    });
  });

  void it('P0 workflow-gate: requires frozen flag or frozen-or-later phase with hash/version', () => {
    const draftWithHash = assertWorkflowGate('click', {
      phase: 'DESIGNING',
      mode: 'execute',
      design_hash: 'draft_hash',
      case_id: 'TC-1',
    });
    assert.equal(draftWithHash.allowed, false);
    assert.equal(draftWithHash.code, 'DESIGN_NOT_FROZEN');

    const readyWithoutHashOrVer = assertWorkflowGate('click', {
      phase: 'READY',
      mode: 'execute',
      case_id: 'TC-1',
    });
    assert.equal(readyWithoutHashOrVer.allowed, false);
    assert.equal(readyWithoutHashOrVer.code, 'DESIGN_NOT_FROZEN');

    const readyWithHash = assertWorkflowGate('click', {
      phase: 'READY',
      mode: 'execute',
      design_hash: 'frozen_hash',
      case_id: 'TC-1',
    });
    assert.equal(readyWithHash.allowed, true);
  });

  void it('P1 completion-gate: treats missing/NaN evidence_design_version as stale and catches failed/失败 recording_result', () => {
    const nonNumeric = evaluateCompletionGate({
      currentDesignVersion: 2,
      caseLineage: { 'TC-1': { design_version: 2, case_hash: 'h2' } },
      executions: [
        {
          case_id: 'TC-1',
          status: 'Pass',
          evidence_design_version: 'v1',
          cold_replay: true,
          expected: 'Saved',
        },
      ],
    });
    assert.equal(nonNumeric.can_complete, false);
    assert.ok(nonNumeric.blocker_codes.includes('STALE_DESIGN_VERSION_EVIDENCE'));

    const missingVer = evaluateCompletionGate({
      currentDesignVersion: 2,
      caseLineage: { 'TC-2': { design_version: 2, case_hash: 'h2' } },
      executions: [
        {
          case_id: 'TC-2',
          status: 'Pass',
          cold_replay: true,
          expected: 'Saved',
        },
      ],
    });
    assert.equal(missingVer.can_complete, false);
    assert.deepEqual(missingVer.summary.stale_version_cases, ['TC-2']);

    const failedRecording = evaluateCompletionGate({
      executions: [
        {
          case_id: 'TC-3',
          status: 'Pass',
          cold_replay: true,
          expected: 'Saved',
          recording_result: { status: '失败' },
        },
      ],
    });
    assert.equal(failedRecording.can_complete, false);
    assert.deepEqual(failedRecording.summary.unmarked_failed_cases, ['TC-3']);
  });

  void it('P1 coverage/evidence: checks execHash, detailHash, and replayHash independently', () => {
    const caseItem = { id: 'TC-1', expected_case_content_hash: 'hash-fresh' };
    const execResult = {
      status: 'Pass',
      case_content_hash: 'hash-fresh',
      assertions_total: 1,
      assertions_passed: 1,
      detail: JSON.stringify({ case_content_hash: 'hash-fresh' }),
    };
    const staleReplay = { cold_replay: true, case_content_hash: 'hash-stale' };
    assert.equal(isStaleCaseEvidence(caseItem, execResult, staleReplay), true);
    const verdict = evaluateReplayEvidence(caseItem, staleReplay, execResult);
    assert.equal(verdict.stale_evidence, true);
    assert.equal(verdict.replay_verified, false);

    const freshReplay = { cold_replay: true, case_content_hash: 'hash-fresh' };
    assert.equal(isStaleCaseEvidence(caseItem, execResult, freshReplay), false);
    assert.equal(evaluateReplayEvidence(caseItem, freshReplay, execResult).replay_verified, true);
  });

  void it('P1 state-tree: dangling/missing parent is not falsely flagged as a cycle', () => {
    const fakeConn = {
      prepare: () => ({
        get: () => undefined,
      }),
    };
    assert.equal(wouldCreateParentCycle(fakeConn as never, 'proj', 'child', 'missing_parent'), false);
    assert.equal(wouldCreateParentCycle(fakeConn as never, 'proj', 'same', 'same'), true);
  });

  void it('P1 exploration/safety: blocks protocol-relative and non-http(s) hrefs', () => {
    const protoRel = classifyActionSafety(
      { name: 'External', href: '//evil.example/delete' },
      { origin: 'https://shop.example.test' },
    );
    assert.equal(protoRel.allowed, false);
    assert.equal(protoRel.category, 'external');

    const dataUri = classifyActionSafety(
      { name: 'Data', href: 'blob:https://evil.example/123' },
      { origin: 'https://shop.example.test' },
    );
    assert.equal(dataUri.allowed, false);
    assert.equal(dataUri.category, 'external');

    const sameOriginRel = classifyActionSafety(
      { name: 'Orders', href: '/orders/list' },
      { origin: 'https://shop.example.test' },
    );
    assert.equal(sameOriginRel.allowed, true);
  });

  void it('P1 design/decision-table: capped Cartesian expansion preserves all conditions', () => {
    const spec = {
      conditions: [
        { name: 'a', values: Array.from({ length: 10 }, (_, i) => i) },
        { name: 'b', values: Array.from({ length: 10 }, (_, i) => i) },
        { name: 'c', values: ['x', 'y'] },
      ],
    };
    const res = generateDecisionTableScenarios(spec, { maxCombinations: 64 });
    assert.equal(res.scenarios.length, 64);
    for (const sc of res.scenarios) {
      const input = sc.input as Record<string, unknown>;
      assert.ok(Object.hasOwn(input, 'a'));
      assert.ok(Object.hasOwn(input, 'b'));
      assert.ok(Object.hasOwn(input, 'c'));
    }
  });

  void it('P1 & P2 design/state-transition: clamps maxInvalid and avoids conserved_equal=true on rejected undefined paths', () => {
    const states = Array.from({ length: 8 }, (_, i) => `S${i}`);
    const transitions = states.slice(0, -1).map((from, i) => ({
      from,
      event: `NEXT_${i}`,
      to: states[i + 1],
    }));

    const neg = generateStateTransitionScenarios({ states, transitions }, { maxInvalid: -1 });
    assert.equal(neg.coverage.invalid_transitions, 0);

    const nan = generateStateTransitionScenarios({ states, transitions }, { maxInvalid: Number.NaN });
    assert.equal(nan.coverage.invalid_transitions, 32);

    const cmp = generateStateTransitionScenarios({
      states: ['pending', 'cancelled'],
      initial_state: 'pending',
      transitions: [{ from: 'pending', event: 'CANCEL', to: 'cancelled' }],
      comparative_paths: [
        { id: 'bad', path_a: ['NON_EXISTENT_A'], path_b: ['NON_EXISTENT_B'], invariant_key: 'stock' },
      ],
    });
    const conserve = cmp.scenarios.find((s) => s.meta?.comparative_conservation === true);
    assert.ok(conserve);
    assert.equal(conserve.meta?.conserved_equal, false);
  });

  void it('P1 regression/scheduler: preserves execution_strategy and ai_calls_required on prerequisite cases', () => {
    const res = buildRegressionExecutionOrder({
      cases: [
        { id: 'LOGIN', title: 'Admin login', is_prerequisite: true, needs_repair: true, priority: 'P0' },
        { id: 'ORDER', title: 'Create order', depends_on: ['LOGIN'], priority: 'P1' },
      ],
      modelFreeOnly: false,
    }) as {
      schedule: { queue: Array<{ case_id: string; execution_strategy: string; ai_calls_required: boolean }> };
      execution_plan: Array<{ case_id: string; execution_strategy: string; ai_calls_required: boolean }>;
    };
    const queuedLogin = res.schedule.queue.find((item) => item.case_id === 'LOGIN');
    const plannedLogin = res.execution_plan.find((item) => item.case_id === 'LOGIN');
    assert.ok(queuedLogin && plannedLogin);
    assert.equal(plannedLogin.execution_strategy, queuedLogin.execution_strategy);
    assert.equal(plannedLogin.ai_calls_required, queuedLogin.ai_calls_required);
  });

  void it('P1 sources: openapi and requirements ignore null, empty, boolean, and non-finite numeric bounds', () => {
    const oa = parseOpenApiSpec({
      openapi: '3.0.0',
      paths: {
        '/items': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      qty: { type: 'integer', minimum: '', maximum: 'oops', minLength: null, maxLength: 10 },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    const qty = oa.endpoints[0]?.constraints[0];
    assert.ok(qty);
    assert.equal(Object.hasOwn(qty, 'min'), false);
    assert.equal(Object.hasOwn(qty, 'max'), false);
    assert.equal(Object.hasOwn(qty, 'minlength'), false);
    assert.equal(qty.maxlength, 10);

    const reqs = parseRequirementsJson([
      {
        id: 'R-1',
        title: 'Item bounds',
        constraints: [{ field: 'qty', min: '', max: 'bad', minlength: null, maxlength: 0 }],
      },
    ]);
    const rc = reqs[0]?.constraints[0] as Record<string, unknown> | undefined;
    assert.ok(rc);
    assert.equal('min' in rc, false);
    assert.equal('max' in rc, false);
    assert.equal('minlength' in rc, false);
    assert.equal(rc.maxlength, 0);
  });

  void it('P2 sources/reconcile: preserves intra-source conflicts without overwriting provenance', () => {
    const res = reconcileSources({
      openapi: {
        constraints: [
          { field: 'title', maxlength: 10, endpoint: 'POST /a' },
          { field: 'title', maxlength: 50, endpoint: 'POST /b' },
        ],
      },
    });
    const field = res.inventory.fields.find((f) => f.field === 'title');
    assert.ok(field);
    assert.equal(field.constraints.maxlength, 10);
    assert.deepEqual(field.provenance.maxlength?.openapi, [10, 50]);
    assert.ok(res.conflicts.some((c) => c.field === 'title' && c.property === 'maxlength' && c.sources.includes('openapi')));
  });

  void it('P1 services/contract: enforces provider.required, event field types, and contravariant output diff', () => {
    const provider = {
      endpoints: [
        {
          method: 'GET',
          path: '/orders',
          status_codes: [200],
          response: { required: [], properties: { id: { type: 'string' } } },
        },
      ],
      events: [
        {
          name: 'order.created',
          payload: { required: [], properties: { amount: { type: 'string' } } },
        },
      ],
    };
    const consumer = {
      endpoints: [
        {
          method: 'GET',
          path: '/orders',
          status_codes: [200],
          response: { required: ['id'], properties: { id: { type: 'string' } } },
        },
      ],
      events: [
        {
          name: 'order.created',
          payload: { required: ['amount'], properties: { amount: { type: 'number' } } },
        },
      ],
    };
    const verified = verifyContract(provider, consumer);
    assert.equal(verified.valid, false);
    const codes = new Set(verified.violations.map((v) => v.code));
    assert.ok(codes.has('OPTIONAL_PROVIDER_RESPONSE_FIELD'));
    assert.ok(codes.has('OPTIONAL_PROVIDER_EVENT_FIELD'));
    assert.ok(codes.has('INCOMPATIBLE_EVENT_TYPE'));

    const widenedOutput = diffContractVersions(
      {
        endpoints: [
          {
            method: 'GET',
            path: '/orders',
            status_codes: [200],
            response: { properties: { count: { type: 'integer' } } },
          },
        ],
      },
      {
        endpoints: [
          {
            method: 'GET',
            path: '/orders',
            status_codes: [200],
            response: { properties: { count: { type: ['integer', 'string'] } } },
          },
        ],
      },
    );
    assert.equal(widenedOutput.compatible, false);
    assert.ok(widenedOutput.breaking_changes.some((c) => c.code === 'INCOMPATIBLE_OUTPUT_TYPE'));
  });

  void it('P1 batch-scanner: getPageInventoryProfile prefers base page kinds over tab/modal sub-pages', () => {
    withTempRoot('as-r3-bs-', (root) => {
      const proj = projects.create('bs-kind', 'https://shop.example.test', 'shop', 'bs-kind', root);
      const pid = String(proj.id);
      inventoryMod.upsertAsset(
        pid,
        'page',
        { page_id: 'base_page', route_pattern: '/goods', node_kind: 'page', title: 'Base Goods' },
        { root },
      );
      inventoryMod.upsertAsset(
        pid,
        'page',
        { page_id: 'tab_sub', route_pattern: '/goods', node_kind: 'tab', title: 'Warehouse Tab', parent_page_id: 'base_page' },
        { root },
      );
      database.withConnection(
        (conn) => {
          conn
            .prepare('UPDATE inventory_pages SET last_seen_at = ? WHERE project_id = ? AND page_id = ?')
            .run('2026-12-26T00:00:00.000Z', pid, 'base_page');
          conn
            .prepare('UPDATE inventory_pages SET last_seen_at = ? WHERE project_id = ? AND page_id = ?')
            .run('2026-12-26T00:01:00.000Z', pid, 'tab_sub');
        },
        { root },
      );
      const profile = getPageInventoryProfile(pid, '/goods', { root });
      assert.ok(profile);
      assert.equal(profile.page_id, 'base_page');
    });
  });

  void it('P2 ep-bva-card: clamps valid numeric sample inside [min, max]', () => {
    const slots = deriveEpBvaSlots({
      control_id: 'ctrl-qty',
      kind: 'number',
      min: 6,
      max: 9,
      step: 10,
    });
    const valid = slots.find((s) => s.slot_kind === 'valid');
    assert.ok(valid);
    assert.equal(typeof valid.sample, 'number');
    assert.ok((valid.sample as number) >= 6 && (valid.sample as number) <= 9);
  });

  void it('P2 inventory/diff: preserves constraint_changes across consecutive createRevision calls', () => {
    withTempRoot('as-r3-diff-', (root) => {
      const proj = projects.create('diff-rev', 'https://shop.example.test', 'shop', 'diff-rev', root);
      const pid = String(proj.id);
      inventoryMod.ingestDiscovery(
        pid,
        {
          visible_controls: [
            { tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: 'Qty', selector: '#qty', constraints: { min: 1, max: 100 } },
          ],
        },
        { url: 'https://shop.example.test/cart', source: 'dom', root },
      );
      createRevision(pid, { root, source: 'dom', timestamp: '2026-12-26T00:00:00.000Z', revisionId: 'rev-1' });

      inventoryMod.ingestDiscovery(
        pid,
        {
          visible_controls: [
            { tag: 'input', role: 'spinbutton', input_type: 'number', field: 'qty', label: 'Qty', selector: '#qty', constraints: { max: 20 } },
          ],
        },
        { url: 'https://shop.example.test/cart', source: 'requirement', root },
      );
      const rev2 = createRevision(pid, { root, source: 'requirement', timestamp: '2026-12-26T00:01:00.000Z', revisionId: 'rev-2' });
      assert.ok(Array.isArray(rev2.diff.constraint_changes));
      assert.equal(rev2.diff.constraint_changes.length, 1);
      assert.equal(rev2.summary.constraint_changes, 1);
    });
  });
});
