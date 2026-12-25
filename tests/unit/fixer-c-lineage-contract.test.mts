// Regression and property-based tests for data lineage & contract integrity:
// 1. coverage/index.mts evaluateCoverageEngine (live coverage engine): joins inventory.pages
//    (page_id -> sample_url/route_pattern) so EP/BVA gap items carry page_url across multi-page inventories
//    and never leak across pages.
// 2. Plan B: case.schema.json, builder.mts, recorder/compile.mts, and projects.mts never inject synthetic REQ-RECORDED.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import * as builder from '../../skills/autoskill/app/autoskill/builder.mts';
import { evaluateCoverageEngine } from '../../skills/autoskill/app/autoskill/coverage/index.mts';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const SKILL = resolve(dirname(fileURLToPath(import.meta.url)), '../../skills/autoskill');

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

void describe('lineage-contract: coverage engine page_url join & multi-page isolation', () => {
  void it('joins inventory.pages sample_url/route_pattern by page_id with zero cross-page leakage (PBT seed=202612201)', () => {
    const rng = createSeededRng(202612201);
    for (let iter = 0; iter < 50; iter += 1) {
      const pageCount = 2 + Math.floor(rng() * 5);
      const pages: Array<Record<string, unknown>> = [];
      const expectedByPageId = new Map<string, string>();
      for (let p = 0; p < pageCount; p += 1) {
        const pageId = `PAGE.M${iter}.P${p}`;
        const hasSample = rng() > 0.3;
        const route = `/selenium/web/page_${p}.html`;
        const sample = `https://example.test${route}`;
        pages.push({
          page_id: pageId,
          route_pattern: route,
          sample_url: hasSample ? sample : '',
        });
        expectedByPageId.set(pageId, hasSample ? sample : route);
      }

      const controls: Array<Record<string, unknown>> = [];
      const expectedByCtrl = new Map<string, string>();
      for (let p = 0; p < pageCount; p += 1) {
        const pageId = `PAGE.M${iter}.P${p}`;
        const ctrlId = `ctrl-${iter}-${p}`;
        controls.push({
          control_id: ctrlId,
          page_id: pageId,
          feature_id: `FEAT_${p}`,
          label: `Input ${p}`,
          control_kind: 'textbox',
          constraints: { required: rng() > 0.5 },
        });
        expectedByCtrl.set(ctrlId, expectedByPageId.get(pageId) ?? '');
      }
      // Orphan control with unknown page_id must remain blank (never guessed from sibling pages).
      const orphanId = `ctrl-orphan-${iter}`;
      controls.push({
        control_id: orphanId,
        page_id: 'PAGE.UNKNOWN',
        label: 'Orphan',
        control_kind: 'textbox',
        constraints: {},
      });
      expectedByCtrl.set(orphanId, '');

      const res = evaluateCoverageEngine({ inventory: { pages, controls }, cases: [] });
      const epBvaItems = res.gaps.items.filter((item) => item.source === 'ep_bva_manifest');
      const urlsByCtrl = new Map<string, Set<string>>();
      for (const item of epBvaItems) {
        const cid = String(item.control_id ?? '');
        if (!urlsByCtrl.has(cid)) urlsByCtrl.set(cid, new Set());
        urlsByCtrl.get(cid)?.add(String(item.page_url ?? ''));
      }
      for (const [cid, expectedUrl] of expectedByCtrl) {
        const urls = urlsByCtrl.get(cid);
        assert.ok(urls && urls.size > 0, `missing EP/BVA items for ${cid} at iter=${iter}`);
        assert.deepEqual(
          urls,
          new Set([expectedUrl]),
          `mismatch at iter=${iter} control_id=${cid}`,
        );
      }
    }
  });
});

void describe('lineage-contract: REQ-RECORDED Plan B eradication', () => {
  void it('allows requirement_ids: [] in case.schema.json and emits [] from builder with no REQ-RECORDED injection', () => {
    const schema = JSON.parse(readFileSync(join(SKILL, 'references', 'case.schema.json'), 'utf8')) as {
      required?: string[];
      properties?: { requirement_ids?: { minItems?: number; uniqueItems?: boolean; items?: { minLength?: number } } };
    };
    assert.ok(schema.required?.includes('requirement_ids'));
    assert.equal(schema.properties?.requirement_ids?.minItems, 0);
    assert.equal(schema.properties?.requirement_ids?.uniqueItems, true);
    assert.equal(schema.properties?.requirement_ids?.items?.minLength, 1);

    const ui = builder.ui_case(
      'TC-UI-001',
      '打开首页校验标题',
      {
        start_url: '/index.html',
        actions: [{ action: 'click', locators: [{ by: 'css', value: '#go' }] }],
        assertions: [{ assertion: 'visible', locators: [{ by: 'css', value: '#ok' }] }],
      },
      { module: '首页' },
    );
    const api = builder.api_case(
      'TC-API-001',
      '读取订单列表',
      'GET',
      '/api/orders',
      { status: 200, body_contains: ['ok'] },
      { module: '订单' },
    );
    assert.deepEqual(ui.requirement_ids, []);
    assert.deepEqual(api.requirement_ids, []);

    const compileSrc = readFileSync(
      new URL('../../skills/autoskill/app/autoskill/recorder/compile.mts', import.meta.url),
      'utf8',
    );
    const projectsSrc = readFileSync(
      new URL('../../skills/autoskill/app/autoskill/projects.mts', import.meta.url),
      'utf8',
    );
    assert.equal(compileSrc.includes('REQ-RECORDED'), false);
    assert.equal(projectsSrc.includes('REQ-RECORDED'), false);
  });
});
