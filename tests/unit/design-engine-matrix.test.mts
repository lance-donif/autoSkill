import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deriveObligations } from '../../skills/autoskill/app/autoskill/coverage/obligations.mts';
import * as database from '../../skills/autoskill/app/autoskill/database.mts';
import * as inventoryMod from '../../skills/autoskill/app/autoskill/inventory/index.mts';
import * as paths from '../../skills/autoskill/app/autoskill/paths.mts';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mts';
import {
  CONTROL_PLAYBOOK_MATRIX,
  auditDesignAgainstPlaybooks,
  synthesizePlaybooks,
} from '../../skills/autoskill/app/autoskill/control-playbooks.mts';
import * as designEngine from '../../skills/autoskill/app/autoskill/design/index.mts';

function extractSingleValues(scenarios: Array<{ input?: unknown }>) {
  return scenarios.map((sc) => (
    sc.input && typeof sc.input === 'object' ? Object.values(sc.input as Record<string, unknown>)[0] : sc.input
  ));
}

function buildWrappedInventoryEnvelope(overrides: Record<string, unknown> = {}) {
  const base = {
    required: { value: 'unknown', source: 'dom' },
    min: { value: 'unknown', source: 'dom' },
    max: { value: 'unknown', source: 'dom' },
    step: { value: 'unknown', source: 'dom' },
    minlength: { value: 'unknown', source: 'dom' },
    maxlength: { value: 'unknown', source: 'dom' },
    pattern: { value: 'unknown', source: 'dom' },
    type: { value: 'input', source: 'dom' },
    options: { value: 'unknown', source: 'dom' },
    accept: { value: 'unknown', source: 'dom' },
    multiple: { value: false, source: 'dom' },
    disabled: { value: false, source: 'dom' },
    readonly: { value: false, source: 'dom' },
  };
  return { ...base, ...overrides };
}

void describe('Deterministic Design Engine — Constraint Unwrapping & Wrapped/Raw Isomorphism', () => {
  void it('preserves 0 and false while unwrapping unknown/empty wrapped constraints to undefined', () => {
    assert.equal(designEngine.unwrapConstraint({ value: 0, source: 'dom' }).value, 0);
    assert.equal(designEngine.unwrapConstraint({ value: false, source: 'dom' }).value, false);
    assert.equal(designEngine.unwrapConstraint({ value: 'unknown', source: 'dom' }).value, undefined);
    assert.equal(designEngine.unwrapConstraint({ value: '', source: 'dom' }).value, undefined);
    assert.equal(designEngine.unwrapConstraint({ value: null, source: 'dom' }).value, undefined);

    const wrappedNumber = designEngine.normalizeDesignControl({
      feature_id: 'PRODUCT.STOCK',
      label: '库存数量',
      tag: 'input',
      role: 'spinbutton',
      input_type: 'number',
      constraints: buildWrappedInventoryEnvelope({
        required: { value: true, source: 'dom' },
        min: { value: 0, source: 'dom' },
        max: { value: 999, source: 'dom' },
        step: { value: 1, source: 'dom' },
      }),
    });

    assert.ok(wrappedNumber);
    assert.equal(wrappedNumber.min, 0);
    assert.equal(wrappedNumber.multiple, false);
    assert.equal(wrappedNumber.accept, undefined);
    assert.equal(wrappedNumber.options, undefined);
    assert.equal(designEngine.detectControlDesignKind(wrappedNumber), 'number');
  });

  void it('produces 100% identical scenarios and summary_hash for stock 0..999 across wrapped and raw forms with all 11 exact values', () => {
    const rawStock = {
      feature_id: 'PRODUCT.STOCK',
      label: '库存数量',
      tag: 'input',
      role: 'spinbutton',
      input_type: 'number',
      constraints: {
        required: true,
        min: 0,
        max: 999,
        step: 1,
        source: 'dom',
      },
    };
    const wrappedStock = {
      feature_id: 'PRODUCT.STOCK',
      label: '库存数量',
      tag: 'input',
      role: 'spinbutton',
      input_type: 'number',
      constraints: buildWrappedInventoryEnvelope({
        required: { value: true, source: 'dom' },
        min: { value: 0, source: 'dom' },
        max: { value: 999, source: 'dom' },
        step: { value: 1, source: 'dom' },
        type: { value: 'spinbutton', source: 'dom' },
      }),
    };

    const rawResult = designEngine.generateDeterministicScenarios([rawStock]);
    const wrappedResult = designEngine.generateDeterministicScenarios([wrappedStock]);

    assert.equal(wrappedResult.summary_hash, rawResult.summary_hash);
    assert.deepEqual(wrappedResult.scenarios, rawResult.scenarios);
    assert.deepEqual(wrappedResult.notes, rawResult.notes);
    assert.equal(rawResult.validation.ok, true);
    assert.equal(rawResult.validation.valid, true);

    const values = extractSingleValues(rawResult.scenarios);
    const expectedValues = [-1, 0, 1, 500, 998, 999, 1000, 1.5, 'abc', '', '   '];
    for (const val of expectedValues) {
      assert.ok(values.includes(val), `missing mandatory stock value: ${JSON.stringify(val)}`);
    }
    assert.equal(rawResult.scenarios.some((sc) => sc.partition_key.startsWith('file_')), false);
  });
});

void describe('Deterministic Design Engine — Full 12 Control & Mechanism Matrix', () => {
  void it('1. textbox: covers valid value, required/optional empty, pure whitespace, known length bounds, unknown_bound guard, and format checks', () => {
    const constrainedText = {
      feature_id: 'USER.NICKNAME',
      label: '昵称',
      tag: 'input',
      role: 'textbox',
      input_type: 'text',
      constraints: { required: true, minlength: 2, maxlength: 10, pattern: '^[A-Za-z0-9_]+$' },
    };
    const res = designEngine.generateDeterministicScenarios([constrainedText]);
    const partitions = new Set(res.scenarios.map((s) => s.partition_key));
    for (const key of [
      'valid_text',
      'required_empty',
      'required_whitespace',
      'invalid_pattern',
      'length_min_minus_1',
      'length_min',
      'length_min_plus_1',
      'length_max_minus_1',
      'length_max',
      'length_max_plus_1',
    ]) {
      assert.ok(partitions.has(key), `missing textbox partition: ${key}`);
    }
    assert.equal(res.notes.length, 0);

    const optionalUnboundedText = {
      feature_id: 'USER.BIO',
      label: '个人简介',
      tag: 'textarea',
      role: 'textbox',
      constraints: buildWrappedInventoryEnvelope({ required: { value: false, source: 'dom' } }),
    };
    const unboundedRes = designEngine.generateDeterministicScenarios([optionalUnboundedText]);
    const bioPartitions = new Set(unboundedRes.scenarios.map((s) => s.partition_key));
    assert.ok(bioPartitions.has('optional_empty'));
    assert.ok(bioPartitions.has('whitespace_only'));
    assert.equal(unboundedRes.scenarios.some((s) => s.partition_key.startsWith('length_max')), false);
    assert.ok(unboundedRes.notes.some((n) => n.code === 'unknown_bound' && n.bound === 'maxlength'));

    const formatControls = [
      { feature_id: 'USER.EMAIL', label: '邮箱', input_type: 'email' },
      { feature_id: 'USER.HOMEPAGE', label: '主页', input_type: 'url' },
      { feature_id: 'USER.PHONE', label: '手机号', input_type: 'tel' },
    ];
    const fmtRes = designEngine.generateDeterministicScenarios(formatControls);
    const fmtKeys = new Set(fmtRes.scenarios.map((s) => s.partition_key));
    assert.ok(fmtKeys.has('valid_email') && fmtKeys.has('invalid_email_format'));
    assert.ok(fmtKeys.has('valid_url') && fmtKeys.has('invalid_url_scheme'));
    assert.ok(fmtKeys.has('valid_tel') && fmtKeys.has('invalid_tel_format'));
  });

  void it('2 & 3. number with unknown max and date / datetime-local / date-range order validation', () => {
    const openMaxNum = {
      feature_id: 'ORDER.AMOUNT',
      label: '金额',
      input_type: 'number',
      constraints: { min: 0.01, max: 'unknown', step: 0.01 },
    };
    const numRes = designEngine.generateDeterministicScenarios([openMaxNum]);
    assert.ok(numRes.notes.some((n) => n.code === 'unknown_bound' && n.bound === 'max'));
    assert.equal(numRes.scenarios.some((s) => s.partition_key === 'max_plus_1'), false);

    const dateRangeCtrl = {
      feature_id: 'PROMO.PERIOD',
      label: '活动起止日期范围',
      input_type: 'date',
      control_kind: 'date_range',
      constraints: { min: '2026-05-01', max: '2026-05-10', required: true },
    };
    const dateRes = designEngine.generateDeterministicScenarios([dateRangeCtrl]);
    const dateKeys = new Set(dateRes.scenarios.map((s) => s.partition_key));
    for (const key of [
      'valid_date',
      'invalid_date_format',
      'date_min_minus_1',
      'date_min',
      'date_min_plus_1',
      'date_max_minus_1',
      'date_max',
      'date_max_plus_1',
      'date_order_equal',
      'date_order_valid',
      'date_order_reversed',
    ]) {
      assert.ok(dateKeys.has(key), `missing date partition: ${key}`);
    }
    const reversed = dateRes.scenarios.find((s) => s.partition_key === 'date_order_reversed');
    assert.ok(reversed);
    assert.equal(reversed.expect_outcome, 'reject');

    const dateTimeCtrl = {
      feature_id: 'MEETING.START_TIME',
      label: '会议时间',
      input_type: 'datetime-local',
      constraints: { min: '2026-06-01T09:00', max: '2026-06-05T18:00' },
    };
    const dtRes = designEngine.generateDeterministicScenarios([dateTimeCtrl]);
    assert.ok(extractSingleValues(dtRes.scenarios).includes('2026-05-31T09:00'));
    assert.ok(extractSingleValues(dtRes.scenarios).includes('2026-06-06T18:00'));
  });

  void it('4 & 5. enum (select/radio/combobox) and switch/checkbox (idempotent repeat & persisted reload)', () => {
    const enumCtrl = {
      feature_id: 'PRODUCT.STATUS',
      label: '商品状态',
      tag: 'select',
      role: 'combobox',
      defaultValue: 'draft',
      constraints: {
        options: {
          value: [
            { value: 'draft', label: '草稿' },
            { value: 'online', label: '已上架' },
            { value: 'archived', label: '已归档' },
          ],
          source: 'dom',
        },
        required: { value: false, source: 'dom' },
      },
    };
    const enumRes = designEngine.generateDeterministicScenarios([enumCtrl]);
    const enumKeys = new Set(enumRes.scenarios.map((s) => s.partition_key));
    assert.ok(enumKeys.has('valid_option:draft'));
    assert.ok(enumKeys.has('valid_option:online'));
    assert.ok(enumKeys.has('valid_option:archived'));
    assert.ok(enumKeys.has('enum_clear_reset'));
    assert.ok(enumKeys.has('default_value_check'));
    assert.ok(enumKeys.has('invalid_option'));

    const switchCtrl = {
      feature_id: 'NOTIFY.PUSH_SWITCH',
      label: '消息推送开关',
      role: 'switch',
      constraints: { required: false },
    };
    const swRes = designEngine.generateDeterministicScenarios([switchCtrl]);
    const swKeys = new Set(swRes.scenarios.map((s) => s.partition_key));
    assert.ok(swKeys.has('toggle_on'));
    assert.ok(swKeys.has('toggle_off'));
    assert.ok(swKeys.has('toggle_repeat_idempotent'));
    assert.ok(swKeys.has('toggle_refresh_persisted'));
    const persistedSc = swRes.scenarios.find((s) => s.partition_key === 'toggle_refresh_persisted');
    assert.ok(persistedSc);
    assert.equal(persistedSc.meta?.persisted, true);
    assert.match(persistedSc.expected, /persisted/i);
  });

  void it('6, 7, 8 & 9. search, filter (linked with Pairwise), sort, and pagination mechanisms', () => {
    const listControls = [
      {
        feature_id: 'ORDER.SEARCH',
        label: '搜索订单号',
        role: 'searchbox',
      },
      {
        feature_id: 'ORDER.FILTER_BAR',
        label: '订单筛选',
        control_kind: 'filter',
        filters: [
          { name: 'status', values: ['pending', 'paid'] },
          { name: 'channel', values: ['web', 'app'] },
        ],
      },
      {
        feature_id: 'ORDER.SORT_CREATED',
        label: '创建时间排序',
        control_kind: 'sort',
        sortField: 'created_at',
      },
      {
        feature_id: 'ORDER.PAGINATION',
        label: '订单列表分页',
        control_kind: 'pagination',
        pageSizeOptions: [10, 20, 50],
        totalPages: 5,
      },
    ];

    const res = designEngine.generateDeterministicScenarios(listControls);
    const keys = new Set(res.scenarios.map((s) => s.partition_key));

    assert.ok(keys.has('search_hit') && keys.has('search_miss_empty') && keys.has('search_clear_restore'));
    assert.ok(keys.has('filter_single:status=pending') && keys.has('filter_reset_restore'));
    assert.ok(res.scenarios.some((s) => s.method === 'pairwise' && s.feature_id === 'ORDER.FILTER_BAR'));
    assert.ok(keys.has('sort_asc') && keys.has('sort_desc') && keys.has('sort_tie_stability'));
    assert.ok(keys.has('page_first') && keys.has('page_last') && keys.has('page_size_switch'));
    assert.ok(keys.has('page_out_of_range_low') && keys.has('page_out_of_range_high'));
  });

  void it('10. file upload: respects known accept/maxSize and never fabricates MB limits when unknown', () => {
    const unknownSizeFile = {
      feature_id: 'DOC.ATTACHMENT',
      label: '上传附件',
      tag: 'input',
      input_type: 'file',
      constraints: buildWrappedInventoryEnvelope(),
    };
    const unknownRes = designEngine.generateDeterministicScenarios([unknownSizeFile]);
    const unknownKeys = new Set(unknownRes.scenarios.map((s) => s.partition_key));
    assert.ok(unknownKeys.has('valid_file_type'));
    assert.ok(unknownKeys.has('invalid_file_type'));
    assert.ok(unknownKeys.has('file_size_zero'));
    assert.ok(unknownKeys.has('file_remove_selected'));
    assert.equal(unknownKeys.has('file_size_max'), false);
    assert.equal(unknownKeys.has('file_size_max_plus_1'), false);
    assert.ok(unknownRes.notes.some((n) => n.code === 'unknown_bound' && n.bound === 'maxSize'));
    assert.ok(unknownRes.notes.some((n) => n.code === 'unknown_bound' && n.bound === 'accept'));

    const knownFile = {
      feature_id: 'AVATAR.UPLOAD',
      label: '头像上传',
      input_type: 'file',
      constraints: { accept: '.png,.jpg', maxSize: '2MB' },
    };
    const knownRes = designEngine.generateDeterministicScenarios([knownFile]);
    const maxPlusSc = knownRes.scenarios.find((s) => s.partition_key === 'file_size_max_plus_1');
    assert.ok(maxPlusSc);
    assert.equal((extractSingleValues([maxPlusSc])[0] as { size_bytes?: number }).size_bytes, 2 * 1024 * 1024 + 1);
    assert.equal(maxPlusSc.expect_outcome, 'reject');
  });

  void it('11 & 12. state_transition (valid/forbidden/repeat) and permission (known roles only, zero fabrication when unknown)', () => {
    const orderStateGraph = {
      feature_id: 'ORDER.LIFECYCLE',
      initial_state: 'pending',
      states: ['pending', 'paid', 'shipped', 'cancelled'],
      transitions: [
        { from: 'pending', event: 'pay', to: 'paid' },
        { from: 'pending', event: 'cancel', to: 'cancelled' },
        { from: 'paid', event: 'ship', to: 'shipped' },
      ],
      invalid_transitions: [
        { from: 'shipped', event: 'cancel', reason: 'Cannot cancel an order that has already shipped' },
      ],
    };
    const stRes = designEngine.generateStateTransitionScenarios(orderStateGraph);
    assert.ok(stRes.scenarios.some((s) => s.partition_key === 'valid:pending:pay:paid' && s.expect_outcome === 'accept'));
    assert.ok(stRes.scenarios.some((s) => s.partition_key === 'invalid:shipped:cancel' && s.expect_outcome === 'reject'));
    assert.ok(stRes.scenarios.some((s) => s.partition_key === 'repeat:pending:pay:paid' && s.expect_outcome === 'reject'));

    const unknownPermCtrl = {
      feature_id: 'FINANCE.EXPORT',
      label: '导出财务账单',
      control_kind: 'permission',
    };
    const unknownPermRes = designEngine.generateDeterministicScenarios([unknownPermCtrl]);
    assert.equal(unknownPermRes.scenarios.length, 0);
    assert.ok(unknownPermRes.notes.some((n) => n.code === 'unknown_bound' && n.bound === 'permissions'));

    const knownPermCtrl = {
      feature_id: 'FINANCE.SETTLE',
      label: '结算审批',
      control_kind: 'permission',
      permissions: {
        allowed_roles: ['finance_admin'],
        readonly_roles: ['auditor'],
        denied_roles: ['guest'],
      },
    };
    const permRes = designEngine.generateDeterministicScenarios([knownPermCtrl]);
    const permKeys = new Set(permRes.scenarios.map((s) => s.partition_key));
    assert.ok(permKeys.has('role:finance_admin:write_allow'));
    assert.ok(permKeys.has('role:auditor:visible_readonly'));
    assert.ok(permKeys.has('role:auditor:write_deny_403'));
    assert.ok(permKeys.has('role:guest:forbidden_403'));
  });
});

void describe('Deterministic Design Engine — Validator Contract, Pairwise 100% Verification, Stability & Incremental Dedup', () => {
  void it('aligns validator.ok and validator.valid identically across passing and failing designs', () => {
    const ctrl = { feature_id: 'ITEM.QTY', label: '数量', input_type: 'number', constraints: { min: 1, max: 10, required: true } };
    const good = designEngine.generateDeterministicScenarios([ctrl]);
    assert.equal(good.validation.ok, true);
    assert.equal(good.validation.valid, true);
    assert.equal(good.validation.ok, good.validation.valid);

    const shallowOnly = [
      {
        scenario_id: 'ITEM.QTY.EQUIVALENCE.HAPPY_ONLY',
        feature_id: 'ITEM.QTY',
        method: 'equivalence',
        partition_key: 'valid_mid',
        expected: 'Accept 5',
        expect_outcome: 'accept',
      },
    ];
    const badValidation = designEngine.validateDesign(shallowOnly, { controls: [ctrl] });
    assert.equal(badValidation.ok, false);
    assert.equal(badValidation.valid, false);
    assert.equal(badValidation.ok, badValidation.valid);
  });

  void it('verifies 100% 2-way pair coverage and preserves criticalRules in Pairwise generation', () => {
    const parameters = [
      { name: 'tier', values: ['free', 'pro', 'enterprise'] },
      { name: 'region', values: ['cn', 'eu', 'apac'] },
      { name: 'billing', values: ['monthly', 'annual'] },
      { name: 'channel', values: ['web', 'mobile'] },
    ];
    const criticalRules = [
      {
        id: 'ENT_EU_ANNUAL_MOBILE',
        when: { tier: 'enterprise', region: 'eu', billing: 'annual', channel: 'mobile' },
        expected: 'Trigger enterprise EU annual mobile contract approval',
        priority: 'P0',
      },
    ];

    const pw = designEngine.generatePairwiseScenarios({
      feature_id: 'SUBSCRIPTION.MATRIX',
      parameters,
      criticalRules,
    });
    const check = designEngine.verifyAllPairsCovered(parameters, pw.combinations);
    assert.equal(check.ok, true);
    assert.equal(check.covered_pairs, check.total_pairs);
    assert.equal(pw.verification.ok, true);

    const critScenario = pw.scenarios.find((s) => s.meta?.rule_id === 'ENT_EU_ANNUAL_MOBILE');
    assert.ok(critScenario, 'criticalRule combination must not be compressed away');
    assert.equal(critScenario.priority, 'P0');
  });

  void it('produces identical scenario_id order and summary_hash under field/array permutations and filters existingCases incrementally', () => {
    const ctrlA = {
      feature_id: 'FORM.EMAIL',
      label: '联系邮箱',
      input_type: 'email',
      constraints: { required: true, maxlength: 64 },
    };
    const ctrlB = {
      constraints: { step: 1, max: 50, min: 0, required: true },
      input_type: 'number',
      label: '购买件数',
      feature_id: 'FORM.COUNT',
    };

    const run1 = designEngine.generateDeterministicScenarios([ctrlA, ctrlB]);
    const run2 = designEngine.generateDeterministicScenarios([
      { label: '购买件数', feature_id: 'FORM.COUNT', input_type: 'number', constraints: { required: true, min: 0, max: 50, step: 1 } },
      { constraints: { maxlength: 64, required: true }, input_type: 'email', feature_id: 'FORM.EMAIL', label: '联系邮箱' },
    ]);

    assert.equal(run1.summary_hash, run2.summary_hash);
    assert.deepEqual(run1.scenarios.map((s) => s.scenario_id), run2.scenarios.map((s) => s.scenario_id));

    const coveredSlice = run1.scenarios.slice(0, 4).map((sc, idx) => ({
      id: `TC-UI-00${idx + 1}`,
      extensions: { design_binding: { scenario_id: sc.scenario_id, feature_id: sc.feature_id } },
    }));
    const incremental = designEngine.generateDeterministicScenarios([ctrlA, ctrlB], { existingCases: coveredSlice });
    assert.equal(incremental.matched_existing.length, 4);
    assert.equal(incremental.scenarios.length, run1.scenarios.length - 4);
    assert.equal(incremental.validation.ok, true);
    assert.equal(incremental.validation.valid, true);

    const allCovered = designEngine.generateDeterministicScenarios([ctrlA, ctrlB], { existingCases: run1.scenarios });
    assert.equal(allCovered.scenarios.length, 0);
    assert.equal(allCovered.matched_existing.length, run1.scenarios.length);
  });

  void it('synchronizes control-playbooks with all 12 control types and wrapped inventory envelopes', () => {
    assert.equal(Object.keys(CONTROL_PLAYBOOK_MATRIX).length, 12);
    const playbooks = synthesizePlaybooks({
      controls: [
        {
          feature_id: 'SETTING.AUTO_SAVE',
          label: '自动保存开关',
          role: 'switch',
          constraints: buildWrappedInventoryEnvelope(),
        },
        {
          feature_id: 'LIST.SORT_PRICE',
          label: '价格排序',
          control_kind: 'sort',
          constraints: buildWrappedInventoryEnvelope(),
        },
      ],
    });
    const ids = playbooks.map((pb) => pb.id);
    assert.ok(ids.includes('toggle_switch_persistence'));
    assert.ok(ids.includes('table_sort_and_pagination'));
    assert.equal(ids.includes('file_upload_matrix'), false);

    const audit = auditDesignAgainstPlaybooks({ cases: [], scenarios: [] }, playbooks);
    assert.equal(audit.ok, audit.valid);
  });
});

void describe('Inventory <-> Design Cross-Module Contract (SQLite Roundtrip, StateGraph & Dialog Disambiguation)', () => {
  void it('ingests specialized DOM controls, dialog collisions, paired date ranges, and state_graph transitions into SQLite and generates full scenarios', () => {
    const root = mkdtempSync(join(tmpdir(), 'autoskill-design-inv-bridge-'));
    try {
      database.init(root);
      paths.withWorkspace(root, () => {
        const proj = projects.create('inv-bridge-demo', 'https://console.shop.test', 'erp', null, root);
        const discovery = {
          dialogs: [{ selector: '#edit-dlg', label: '编辑商品弹窗' }],
          visible_controls: [
            { tag: 'input', role: 'textbox', input_type: 'text', field: 'keyword', label: '搜索关键词', selector: '#kw' },
            {
              tag: 'select',
              role: 'combobox',
              input_type: 'select',
              field: 'filter_status',
              label: '状态筛选',
              selector: '#f-status',
              options: [{ value: 'paid', label: '已支付' }, { value: 'pending', label: '待支付' }],
            },
            {
              tag: 'select',
              role: 'combobox',
              input_type: 'select',
              field: 'filter_channel',
              label: '渠道过滤',
              selector: '#f-channel',
              options: [{ value: 'web', label: 'Web' }, { value: 'app', label: 'App' }],
            },
            { tag: 'button', role: 'button', field: 'sort_price', label: '价格排序', selector: '#sort-price' },
            { tag: 'button', role: 'button', field: 'next_page', label: '下一页', selector: '#next-page' },
            {
              tag: 'select',
              role: 'combobox',
              input_type: 'select',
              field: 'page_size',
              label: '每页条数',
              selector: '#page-size',
              options: [{ value: '10', label: '10 条/页' }, { value: '50', label: '50 条/页' }],
            },
            { tag: 'input', role: 'switch', input_type: 'checkbox', field: 'auto_sync', label: '自动同步', selector: '#sync' },
            { tag: 'input', role: 'textbox', input_type: 'date', field: 'validFrom', label: '生效开始日期', selector: '#from' },
            { tag: 'input', role: 'textbox', input_type: 'date', field: 'validTo', label: '生效结束日期', selector: '#to' },
            { tag: 'button', role: 'button', field: 'assign_role', label: '角色分配', selector: '#rbac-btn' },
            { tag: 'input', role: 'textbox', input_type: 'text', field: 'remark', label: '列表备注', selector: '#list-remark', constraints: { maxlength: 20 } },
            {
              tag: 'input',
              role: 'textbox',
              input_type: 'text',
              field: 'remark',
              label: '弹窗备注',
              selector: '#dlg-remark',
              in_dialog: true,
              dialog_label: '编辑商品弹窗',
              constraints: { maxlength: 50, required: true },
            },
          ],
        };

        inventoryMod.ingestDiscovery(proj.id, discovery, { url: 'https://console.shop.test/orders/1024', root });
        const inv = inventoryMod.getInventory(proj.id, { root });
        const stateGraph = inventoryMod.getStateGraph(proj.id, { root });
        const generated = designEngine.generateDeterministicScenarios({ ...inv, state_graph: stateGraph });

        const partitions = new Set(generated.scenarios.map((s) => s.partition_key));
        assert.ok(partitions.has('search_hit') && partitions.has('search_miss_empty') && partitions.has('search_clear_restore'));
        assert.ok(partitions.has('filter_single:filter_status=paid') && partitions.has('filter_reset_restore'));
        assert.ok(generated.scenarios.some((s) => s.method === 'pairwise' && s.feature_id === 'FILTER_MATRIX'));
        assert.ok(partitions.has('sort_asc') && partitions.has('sort_desc') && partitions.has('sort_tie_stability'));
        assert.ok(partitions.has('page_first') && partitions.has('page_last') && partitions.has('page_size_switch'));
        assert.ok(partitions.has('toggle_on') && partitions.has('toggle_refresh_persisted'));
        assert.ok(partitions.has('date_order_equal') && partitions.has('date_order_reversed'));
        assert.ok(generated.scenarios.some((s) => s.method === 'state_transition' && s.feature_id === 'PAGE_FLOW'));
        assert.ok(generated.notes.some((n) => n.bound === 'permissions'));

        // Both base-page remark (maxlength=20) and in_dialog remark (maxlength=50) must be preserved without collision loss
        const dialogRemark = generated.scenarios.find((s) => s.feature_id.endsWith('.DIALOG') && s.partition_key === 'length_max');
        const baseRemark = generated.scenarios.find((s) => !s.feature_id.endsWith('.DIALOG') && s.feature_id.includes('REMARK') && s.partition_key === 'length_max');
        assert.equal(baseRemark?.meta?.length, 20);
        assert.equal(dialogRemark?.meta?.length, 50);
        assert.equal(generated.validation.ok, true);
        assert.equal(generated.validation.valid, true);
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });
});

void it('static content, navigation and actionable controls require different evidence', () => {
  const controls = ['heading', 'text', 'link', 'button', 'textbox'].map(role => ({ feature_id: role, role }));
  const { scenarios } = deriveObligations({ inventory: { controls } });
  const types = (id: string) => scenarios.filter(s => s.feature_id === id).map(s => s.scenario_type);
  assert.deepEqual(types('heading'), ['正常']);
  assert.deepEqual(types('text'), ['正常']);
  assert.deepEqual(types('link'), ['成功']);
  assert.deepEqual(types('button'), ['成功', '失败']);
  assert.deepEqual(types('textbox'), ['正常', '无效']);
});

void it('labels alone cannot turn a navigation link or submit button into a list widget', () => {
  const kind = (role: string, label: string) => designEngine.detectControlDesignKind({ feature_id: 'control', role, label });
  assert.equal(kind('link', 'Click here for next page'), null);
  assert.equal(kind('button', 'Search'), null);
  assert.equal(kind('button', '下一页'), 'pagination');
  assert.equal(kind('link', 'Next page'), 'pagination');
  assert.equal(kind('searchbox', 'Search'), 'search');
});
