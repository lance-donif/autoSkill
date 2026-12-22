import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import type { CaseRecord, JsonRecord } from '../../skills/autoskill/app/autoskill/case-submission-types.mts';
import { applyMetadata } from '../../skills/autoskill/app/autoskill/case-submission-normalize.mts';
import { deriveEpBvaCoveredKeys } from '../../skills/autoskill/app/autoskill/coverage/evidence.mts';
import * as executionInputs from '../../skills/autoskill/app/autoskill/execution-inputs.mts';
import {
  executeCaseSubmitHandler,
  setExecuteCaseSubmitHandler,
} from '../../skills/autoskill/app/autoskill/server/app-common.mts';
import { startTestServer, withTempWorkspace } from '../support/tear-runner.mts';

function buildUiCase(caseId: string, title: string): CaseRecord {
  return builder.ui_case(caseId, title, {
    start_url: 'https://example.test/form',
    actions: [{ action: 'click', locators: [{ by: 'css', value: '#submit' }] }],
    assertions: [{
      assertion: 'contains',
      locators: [{ by: 'css', value: '#result' }],
      expected: 'OK',
      oracle: { source: 'explicit' },
    }],
  }) as CaseRecord;
}

function passingExecution(caseItem: CaseRecord): JsonRecord {
  return {
    case_id: caseItem.id,
    status: 'Pass',
    case_revision: caseItem.revision ?? 1,
    case_content_hash: executionInputs.contentHash(caseItem),
    cold_replay: true,
    assertions_total: 1,
    assertions_passed: 1,
    actions_total: 1,
    actions_verified: 1,
  };
}

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : {};
}

void test('applyMetadata 保留顶层 EP/BVA 字段并让 deriveEpBvaCoveredKeys 核销绑定与 slot_sample', () => {
  const caseItem = buildUiCase('TC-EP-BVA-TOP', 'EP/BVA 顶层绑定透传');
  const bindings = [
    { control_id: 'price', slot_kind: 'min', sample: '0' },
    { control_id: 'price', slot_kind: 'tier', sample: 'VIP' },
    { control_id: 'price', slot_kind: 'tier', sample: 'STANDARD' },
  ];
  const payload: JsonRecord = {
    ep_bva_keys: ['price:min', 'price:tier:VIP'],
    ep_bva_slots: ['price:tier'],
    covered_slots: ['price:min'],
    control_id: 'price',
    slot_kind: 'max',
    slot_sample: '9999',
    ep_bva_bindings: bindings,
    covered_ep_bva: [{ control_id: 'quantity', slot_kind: 'max', sample: '99' }],
  };

  applyMetadata(caseItem, payload, null);

  assert.deepEqual(caseItem.extensions.ep_bva_keys, payload.ep_bva_keys);
  assert.deepEqual(caseItem.extensions.ep_bva_slots, payload.ep_bva_slots);
  assert.deepEqual(caseItem.extensions.covered_slots, payload.covered_slots);
  assert.equal(caseItem.extensions.control_id, 'price');
  assert.equal(caseItem.extensions.slot_kind, 'max');
  assert.equal(caseItem.extensions.slot_sample, '9999');
  assert.deepEqual(caseItem.extensions.ep_bva_bindings, bindings);
  assert.deepEqual(caseItem.extensions.covered_ep_bva, payload.covered_ep_bva);

  const covered = deriveEpBvaCoveredKeys([caseItem], [passingExecution(caseItem)]);
  for (const key of [
    'price:min',
    'price:tier',
    'price:tier:VIP',
    'price:tier:STANDARD',
    'price:min:0',
    'price:max',
    'price:max:9999',
  ]) {
    assert.ok(covered.has(key), `expected covered EP/BVA key ${key}; got ${[...covered].join(', ')}`);
  }
});

void test('applyMetadata 保留 payload.extensions 中的 EP/BVA 字段与 covered_ep_bva', () => {
  const caseItem = buildUiCase('TC-EP-BVA-EXT', 'EP/BVA 扩展字段透传');
  const extensionPayload: JsonRecord = {
    ep_bva_keys: ['stock:zero'],
    ep_bva_slots: ['stock:max'],
    covered_slots: ['stock:min'],
    control_id: 'stock',
    slot_kind: 'max',
    slot_sample: '50',
    covered_ep_bva: [{ control_id: 'stock', slot_kind: 'zero', sample: '0' }],
  };

  applyMetadata(caseItem, { extensions: extensionPayload }, null);

  assert.deepEqual(caseItem.extensions.ep_bva_keys, extensionPayload.ep_bva_keys);
  assert.deepEqual(caseItem.extensions.ep_bva_slots, extensionPayload.ep_bva_slots);
  assert.deepEqual(caseItem.extensions.covered_slots, extensionPayload.covered_slots);
  assert.equal(caseItem.extensions.control_id, 'stock');
  assert.equal(caseItem.extensions.slot_kind, 'max');
  assert.equal(caseItem.extensions.slot_sample, '50');
  assert.deepEqual(caseItem.extensions.covered_ep_bva, extensionPayload.covered_ep_bva);

  const covered = deriveEpBvaCoveredKeys([caseItem], [passingExecution(caseItem)]);
  for (const key of ['stock:zero', 'stock:max', 'stock:max:50', 'stock:zero:0']) {
    assert.ok(covered.has(key), `expected covered EP/BVA key ${key}; got ${[...covered].join(', ')}`);
  }
});

void test('run-cases 经真实 /api/browser/raw 路由把顶层与 spec.extensions 的 EP/BVA 字段透传给提交处理器', async () => {
  await withTempWorkspace(async (root) => {
    const originalHandler = executeCaseSubmitHandler;
    const server = await startTestServer(root);
    try {
      const submitted: JsonRecord[] = [];
      setExecuteCaseSubmitHandler(async (_request: unknown, body: JsonRecord): Promise<JsonRecord> => {
        submitted.push(structuredClone(body));
        const caseId = typeof body.case_id === 'string' ? body.case_id : '';
        return {
          published_ids: caseId ? [caseId] : [],
          verdict: { result: 'passed' },
        };
      });

      const topBindings = [{ control_id: 'amount', slot_kind: 'min', sample: '0' }];
      const extBindings = [{ control_id: 'coupon', slot_kind: 'valid', sample: 'SAVE10' }];
      const specs: JsonRecord[] = [
        {
          case_id: 'TC-BATCH-TOP',
          title: '顶层 EP/BVA 绑定',
          feature_id: 'F-PAY',
          scenario_id: 'S-PAY-MIN',
          expected: ['1. 应付金额显示 0'],
          browser_steps: [['draft', 'show']],
          ep_bva_keys: ['amount:min'],
          ep_bva_slots: ['amount:min:0'],
          covered_slots: ['amount:min'],
          control_id: 'amount',
          slot_kind: 'min',
          slot_sample: '0',
          ep_bva_bindings: topBindings,
          covered_ep_bva: [],
        },
        {
          case_id: 'TC-BATCH-EXT',
          title: 'extensions 内 EP/BVA 绑定',
          feature_id: 'F-PAY',
          scenario_id: 'S-PAY-COUPON',
          browser_steps: [['draft', 'show']],
          extensions: {
            ep_bva_keys: ['coupon:valid'],
            ep_bva_slots: ['coupon:valid:SAVE10'],
            covered_slots: ['coupon:valid'],
            control_id: 'coupon',
            slot_kind: 'valid',
            slot_sample: 'SAVE10',
            ep_bva_bindings: extBindings,
            covered_ep_bva: extBindings,
          },
        },
      ];

      const res = await server.request('/api/browser/raw', {
        method: 'POST',
        headers: { 'x-autoskill-bridge': '1' },
        body: {
          args: ['run-cases'],
          session: 'ep-bva-passthrough',
          project_id: 'ep-bva-passthrough-proj',
          stdin: JSON.stringify(specs),
        },
      });

      assert.equal(res.status, 200, res.text);
      const envelope = asRecord(res.json);
      assert.equal(envelope.ok, true, res.text);
      const data = asRecord(envelope.data);
      assert.equal(data.failed_count, 0, res.text);
      assert.equal(data.published_count, 2, res.text);
      assert.equal(submitted.length, 2);

      const first = submitted[0];
      const second = submitted[1];
      assert.ok(first);
      assert.ok(second);

      assert.equal(first.case_id, 'TC-BATCH-TOP');
      assert.equal(first.title, '顶层 EP/BVA 绑定');
      assert.equal(first.feature_id, 'F-PAY');
      assert.equal(first.scenario_id, 'S-PAY-MIN');
      assert.deepEqual(first.expected, ['1. 应付金额显示 0']);
      assert.equal(first.browser_session, 'ep-bva-passthrough');
      assert.equal(first.from_browser_draft, true);
      assert.deepEqual(first.ep_bva_keys, ['amount:min']);
      assert.deepEqual(first.ep_bva_slots, ['amount:min:0']);
      assert.deepEqual(first.covered_slots, ['amount:min']);
      assert.equal(first.control_id, 'amount');
      assert.equal(first.slot_kind, 'min');
      assert.equal(first.slot_sample, '0');
      assert.deepEqual(first.ep_bva_bindings, topBindings);
      assert.deepEqual(first.covered_ep_bva, []);

      assert.equal(second.case_id, 'TC-BATCH-EXT');
      assert.equal(second.title, 'extensions 内 EP/BVA 绑定');
      assert.equal(second.feature_id, 'F-PAY');
      assert.equal(second.scenario_id, 'S-PAY-COUPON');
      assert.deepEqual(second.ep_bva_keys, ['coupon:valid']);
      assert.deepEqual(second.ep_bva_slots, ['coupon:valid:SAVE10']);
      assert.deepEqual(second.covered_slots, ['coupon:valid']);
      assert.equal(second.control_id, 'coupon');
      assert.equal(second.slot_kind, 'valid');
      assert.equal(second.slot_sample, 'SAVE10');
      assert.deepEqual(second.ep_bva_bindings, extBindings);
      assert.deepEqual(second.covered_ep_bva, extBindings);
    } finally {
      setExecuteCaseSubmitHandler(originalHandler);
      await server.close();
    }
  });
});

void test('更新已有用例时 applyMetadata 保留 current.extensions 中的 EP/BVA 绑定', () => {
  const current = buildUiCase('TC-EP-BVA-UPDATE', '旧标题');
  const bindings = [{ control_id: 'amount', slot_kind: 'min', sample: '0' }];
  const initialPayload: JsonRecord = {
    ep_bva_keys: ['amount:min'],
    ep_bva_slots: ['amount:min:0'],
    covered_slots: ['amount:min'],
    control_id: 'amount',
    slot_kind: 'min',
    slot_sample: '0',
    ep_bva_bindings: bindings,
    covered_ep_bva: bindings,
  };
  applyMetadata(current, initialPayload, null);

  const updated = buildUiCase('TC-EP-BVA-UPDATE', '更新后的标题');
  applyMetadata(updated, {
    title: '更新后的标题',
    preconditions: '更新后的前置条件',
    steps: ['1. 打开表单页', '2. 点击提交'],
    expected: ['1. 显示 OK'],
    priority: 'P0',
  }, current);

  assert.equal(updated.revision, 2);
  assert.equal(updated.preconditions, '更新后的前置条件');
  assert.equal(updated.priority, 'P0');
  assert.deepEqual(updated.extensions.ep_bva_keys, initialPayload.ep_bva_keys);
  assert.deepEqual(updated.extensions.ep_bva_slots, initialPayload.ep_bva_slots);
  assert.deepEqual(updated.extensions.covered_slots, initialPayload.covered_slots);
  assert.equal(updated.extensions.control_id, 'amount');
  assert.equal(updated.extensions.slot_kind, 'min');
  assert.equal(updated.extensions.slot_sample, '0');
  assert.deepEqual(updated.extensions.ep_bva_bindings, bindings);
  assert.deepEqual(updated.extensions.covered_ep_bva, bindings);
  assert.notEqual(updated.extensions.ep_bva_bindings, current.extensions.ep_bva_bindings);

  const covered = deriveEpBvaCoveredKeys([updated], [passingExecution(updated)]);
  assert.ok(covered.has('amount:min'));
  assert.ok(covered.has('amount:min:0'));
});
