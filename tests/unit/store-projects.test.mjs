import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mjs';
import * as deliverables from '../../skills/autoskill/app/autoskill/deliverables.mjs';
import { sha256, stableJson } from '../../skills/autoskill/app/autoskill/files.mjs';
import * as projects from '../../skills/autoskill/app/autoskill/projects.mjs';
import * as reporting from '../../skills/autoskill/app/autoskill/reporting.mjs';
import * as secrets from '../../skills/autoskill/app/autoskill/secrets.mjs';
import * as taskState from '../../skills/autoskill/app/autoskill/task-state.mjs';
import * as taskWorkbook from '../../skills/autoskill/app/autoskill/task-workbook.mjs';
import { loadWorkbook } from '../../skills/autoskill/app/autoskill/xlsx.mjs';
import { withTempWorkspace } from '../support/tear-runner.mjs';

function makeApiCase(id, {
  title = `接口用例 ${id}`,
  method = 'GET',
  path = '/api/orders',
  assertions = { status: 200 },
  headers = { Authorization: `Bearer ${'$'}{ENV:MOCK_API_TOKEN}` },
  depends_on = [],
  lifecycle = 'active',
  extraExtensions = {},
} = {}) {
  const built = builder.api_case(id, title, method, path, assertions, {
    module: '订单中心',
    requirement_ids: ['REQ-001'],
    headers,
    depends_on,
  });
  return {
    ...built,
    lifecycle,
    extensions: { ...built.extensions, ...extraExtensions },
  };
}

describe('Project SQLite store, postcondition DAG, and workbook delivery contracts', () => {
  it('handles batched listProjects, O(1) findCase, optimistic CaseConflictError, and reserved case IDs', async () => {
    await withTempWorkspace((root) => {
      const created = projects.createProject('商城订单服务', 'https://orders.example.test', '电商', 'shop-orders', root);
      assert.equal(created.id, 'shop-orders');
      assert.equal(projects.exists('shop-orders', root), true);
      assert.equal(projects.exists('non-existent', root), false);

      const saved = projects.saveCases('shop-orders', [
        makeApiCase('TC-API-001'),
        makeApiCase('TC-API-002', { lifecycle: 'archived', headers: {} }),
      ], {
        requirementRecords: [{ id: 'REQ-001', module: '订单中心', title: '订单查询契约', source: 'spec' }],
        root,
      });
      assert.equal(saved.length, 2);

      assert.equal(projects.findCase('shop-orders', 'TC-API-001', root)?.id, 'TC-API-001');
      assert.equal(projects.findCase('shop-orders', 'TC-API-002', root), null);
      assert.equal(projects.findCase('shop-orders', 'TC-API-999', root), null);

      const single = projects.getProject('shop-orders', { root });
      const listed = projects.listProjects(root);
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0].cases, { total: 1, ui: 0, api: 1 });
      assert.deepEqual(listed[0].cases, single.cases);
      assert.deepEqual(listed[0].missing_secrets, ['MOCK_API_TOKEN']);

      secrets.setSecret('MOCK_API_TOKEN', 'mock-token-001', root);
      assert.deepEqual(projects.listProjects(root)[0].missing_secrets, []);

      const activeCase = projects.getCase('shop-orders', 'TC-API-001', root);
      const validHash = sha256(Buffer.from(stableJson(activeCase), 'utf8'));
      assert.throws(
        () => projects.saveCases('shop-orders', [{ ...activeCase, title: '并发改写' }], {
          expectedHashes: { 'TC-API-001': '0'.repeat(64) },
          root,
        }),
        projects.CaseConflictError,
      );
      const updated = projects.saveCases('shop-orders', [{ ...activeCase, title: '合法条件更新' }], {
        expectedHashes: { 'TC-API-001': validHash },
        root,
      });
      assert.equal(updated.find((item) => item.id === 'TC-API-001')?.title, '合法条件更新');

      projects.deleteCase('shop-orders', 'TC-API-002', root);
      assert.equal(projects.nextCaseId('shop-orders', 'api', root), 'TC-API-003');
    });
  });

  it('enforces postcondition closure and rejects dependency cycles or observation-only oracles', async () => {
    await withTempWorkspace((root) => {
      projects.createProject('库存中心', 'https://stock.example.test', '供应链', 'stock-svc', root);
      const reqs = [{ id: 'REQ-001', module: '库存', title: '扣减校验', source: 'spec' }];

      assert.throws(
        () => projects.validateSyncCaseSave('stock-svc', [
          makeApiCase('TC-API-001', {
            headers: {},
            depends_on: ['TC-API-002'],
            extraExtensions: { postconditions: ['TC-API-002'] },
          }),
          makeApiCase('TC-API-002', {
            headers: {},
            depends_on: ['TC-API-001'],
            extraExtensions: { oracle: { source: 'explicit' } },
          }),
        ], { existing: true, requirementRecords: reqs, root }),
        /循环/,
      );

      assert.throws(
        () => projects.validateSyncCaseSave('stock-svc', [
          makeApiCase('TC-API-001', { headers: {}, method: 'POST', extraExtensions: { postconditions: ['TC-API-002'] } }),
          makeApiCase('TC-API-002', { headers: {}, extraExtensions: { oracle: { source: 'observation' } } }),
        ], { existing: true, requirementRecords: reqs, root }),
        /独立接口预期/,
      );

      projects.validateSyncCaseSave('stock-svc', [
        makeApiCase('TC-API-001', { headers: {}, method: 'POST', extraExtensions: { postconditions: ['TC-API-002'] } }),
        makeApiCase('TC-API-002', { headers: {}, extraExtensions: { oracle: { source: 'explicit' } } }),
      ], { existing: true, requirementRecords: reqs, root });
    });
  });

  it('advances state_revision monotonically and delivers verified 14-column Excel workbooks', async () => {
    await withTempWorkspace(async (root) => {
      const rev0 = taskState.databaseRevision(root);
      projects.createProject('交付验收项目', 'https://delivery.example.test', '平台', 'delivery-proj', root);
      const rev1 = taskState.databaseRevision(root);
      assert.ok(rev1 > rev0, `expected state_revision to advance (${rev0} -> ${rev1})`);

      projects.saveCases('delivery-proj', [
        makeApiCase('TC-API-001', { headers: {}, title: '查询订单详情' }),
      ], {
        requirementRecords: [{ id: 'REQ-001', module: '订单中心', title: '订单详情契约', source: 'spec' }],
        root,
      });

      assert.equal(taskWorkbook.HEADERS.length, 14);
      assert.equal(taskWorkbook.FIELDS.length, 14);

      const outFile = join(root, 'plan-source.xlsx');
      const exported = reporting.exportCases('delivery-proj', ['TC-API-001'], { outFile, root });
      assert.equal(exported.template_id, taskWorkbook.TEMPLATE_ID);
      assert.equal(exported.cases, 1);
      assert.equal(exported.validation.workbook_readable, true);

      const wb = loadWorkbook(outFile);
      assert.equal(wb.getSheet('功能测试用例').max_column, 14);

      const deliveryDir = join(root, 'deliveries');
      const planDelivery = await deliverables.planReceipt('delivery-proj', {
        sourcePath: outFile,
        requirement: 'REQ-001-订单',
        force: false,
        root,
        deliveryDir,
      });
      assert.equal(planDelivery.status, 'delivered');
      assert.equal(planDelivery.written, true);
    });
  });
});
